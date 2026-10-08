/**
 * Keeps the authorized action catalog discoverable while a turn loads only the
 * schemas it needs. Discovery has no domain effects: it adds complete authorized
 * operations or explicitly requested families to this turn's native tools.
 * The normal executor still checks their permissions before dispatch.
 */

import type {
  Action,
  AgentContext,
  ContextObject,
  Memory,
  RoleGateRole,
  ToolDefinition,
} from "@elizaos/core";
import {
  actionGateRejection,
  DISCOVER_ACTIONS_NAME,
  DISCOVER_TOOLS_NAME,
  ElizaError,
  getUserMessageText,
  isDiscoveryActionName,
  isObjectRecord,
  normalizeActionJsonSchema,
  normalizeContextId,
} from "@elizaos/core";
import { buildActionCatalog } from "../../runtime/action-catalog";
import { isRoutingTierContext } from "../../runtime/message-handler";
import { isPlannerProtocolToolName } from "../../runtime/planner-loop";
import {
  actionDiscoveryContexts,
  DEFAULT_PLANNER_QUERY_TOOL_LIMIT,
  inferActionSearchContexts,
  retrieveContextualPlannerActions,
} from "./action-surface.js";
import {
  collectBudgetedStageOneCandidateActions,
  collectPlannerTools,
} from "./planned-tool.js";

/**
 * The families DISCOVER_ACTIONS may list and load: every registered action the
 * actor is authorized for under the action's OWN declared contexts — the same
 * rule the executor applies at dispatch (planned-tool.ts merges
 * `action.contexts` into the active set). The planner's exposed surface is
 * the Stage-1 context slice, and building the catalog from that slice meant a
 * misrouted turn could never load the family it needed: "read the last 3
 * messages in the #general discord channel" was routed to `general`, the
 * planner asked for MESSAGE, and the catalog (42 families, no MESSAGE)
 * rejected it, so the reply came from the wrong room (live 2026-09-14,
 * tj-ab82a95eb85149). Private, disclosure and role gates run unchanged with
 * the real message and roles; only the context term is per-action.
 */
export function collectDiscoveryCatalogActions(args: {
  actions: readonly Action[];
  message: Memory;
  selectedContexts: readonly AgentContext[];
  userRoles: readonly RoleGateRole[];
}): Action[] {
  return args.actions.filter(
    (action) =>
      // Non-PLANNER modes belong to fixed lifecycle hooks, not model tools.
      (action.mode ?? "PLANNER") === "PLANNER" &&
      actionGateRejection(action, {
        message: args.message,
        userRoles: args.userRoles,
        activeContexts: actionDiscoveryContexts(action, args.selectedContexts),
      }) === undefined,
  );
}

/** Encode shared name prefixes reversibly; keep literal indexes when smaller. */
function renderDiscoveryNameIndex(
  parents: readonly { name: string; childNames: readonly string[] }[],
): string {
  const literal =
    "Index maps each exact family name to its exact child names (an empty list means no children):\n" +
    JSON.stringify(
      Object.fromEntries(
        parents.map((parent) => [parent.name, parent.childNames]),
      ),
    );
  const factored =
    'Index maps each exact family name to its children. Arrays contain exact names; an object {"_":[suffixes]} means each child is the family name + "_" + suffix. Empty arrays mean no children:\n' +
    JSON.stringify(
      Object.fromEntries(
        parents.map(({ name, childNames }) => {
          const prefix = `${name}_`;
          const children =
            childNames.length > 0 &&
            childNames.every((child) => child.startsWith(prefix))
              ? { _: childNames.map((child) => child.slice(prefix.length)) }
              : childNames;
          return [name, children];
        }),
      ),
    );
  return factored.length < literal.length ? factored : literal;
}

/** Routing summaries for every family in an authorized catalog. */
function routingIndex(catalog: ReturnType<typeof buildActionCatalog>) {
  return catalog.parents.map((parent) => ({
    name: parent.name,
    routingHint:
      parent.routingHint ||
      parent.source.descriptionCompressed ||
      parent.source.description,
    children: parent.childNames,
  }));
}

/** True when loading left the planner's native tool names unchanged. */
function sameToolSurface(
  before: readonly string[],
  after: readonly string[],
): boolean {
  return (
    after.length === before.length &&
    after.every((name) => before.includes(name))
  );
}

export function createPlannerToolDiscoveryAction(
  authorizedActions: readonly Action[],
  onDiscover: (actions: Action[], requestedNames: readonly string[]) => void,
  /** Resolve named operations; [] requests fresh admission of the full catalog. */
  resolveAdditionalActions?: (names: string[]) => Promise<Action[]>,
  /** Keep legacy callers inline; reference mode uses the existing catalog read. */
  options?: {
    deferNameIndex?: boolean;
    catalogIndex?: boolean;
    /** Current Stage-1 outcomes rank context-only loads, never explicit reads. */
    taskIntents?: readonly string[];
    /** Names of the native tools currently exposed to the planner. */
    exposedToolNames?: () => readonly string[];
  },
): Action {
  const catalogIndex = options?.catalogIndex === true;
  if (authorizedActions.some((action) => isDiscoveryActionName(action.name))) {
    throw new ElizaError(
      "Planner discovery name conflicts with a registered action",
      {
        code: "PLANNER_DISCOVERY_NAME_CONFLICT",
      },
    );
  }
  const catalogFor = (actions: readonly Action[]) => {
    const names = new Set(actions.map((action) => action.name));
    return buildActionCatalog(
      actions.map((action) => ({
        ...action,
        subActions: action.subActions?.filter((child) =>
          names.has(typeof child === "string" ? child : child.name),
        ),
      })),
      { includeSearchMetadata: false },
    );
  };
  const catalog = catalogFor(authorizedActions);
  const discoveryDescription =
    "Find authorized operations by query and/or contexts, or load exact names (parents load their families). " +
    "mode=load enables complete schemas in the next tool surface; use loaded tools to perform work. " +
    "Tools already in this request's tool list are loaded with complete schemas: call them directly instead of loading them again. " +
    "Empty load selectors search the current task. mode=describe reads complete descriptions and selected parameter schemas without enabling tools; mode=describe,names=[] reads the complete authorized catalog. " +
    (catalogIndex
      ? "Without task context, names=[] returns a routing index. "
      : "") +
    "Discovery refreshes permissions and never executes domain work. A search miss does not prove a capability is unavailable.";
  const inlineDescription = `${discoveryDescription}\n${renderDiscoveryNameIndex(catalog.parents)}`;
  const referenceDescription = `${discoveryDescription} No name index is preloaded here.`;
  return {
    name: DISCOVER_ACTIONS_NAME,
    similes: [DISCOVER_TOOLS_NAME],
    description: options?.deferNameIndex
      ? referenceDescription
      : inlineDescription,
    parameters: [
      {
        name: "mode",
        description:
          "load (default) enables matching tools; describe only reads their complete definitions.",
        required: false,
        schema: { type: "string", enum: ["load", "describe"] },
      },
      {
        name: "names",
        description: catalogIndex
          ? "Exact authorized names; [] searches the current task (routing index only when task context is absent). Use mode=describe,names=[] for the full catalog."
          : "Exact authorized parent or child names. Empty load selectors search the current task; mode=describe,names=[] reads all catalog descriptions without loading tools.",
        required: false,
        schema: { type: "array", items: { type: "string" } },
      },
      {
        name: "query",
        description: `Find operations by intent without knowing names. Registered domain names in the query scope the search when contexts is omitted. Cannot combine with names. Selects up to ${DEFAULT_PLANNER_QUERY_TOOL_LIMIT} ranked complete operations; remaining matches stay available through exact names or a narrower search.`,
        required: false,
        schema: { type: "string", minLength: 1 },
      },
      {
        name: "contexts",
        description: `Optional exact domain IDs to scope search. Without a query, load ranks the current task; describe lists domain members. Selects up to ${DEFAULT_PLANNER_QUERY_TOOL_LIMIT} operations. Cannot combine with names.`,
        required: false,
        schema: { type: "array", items: { type: "string" } },
      },
    ],
    validate: async () => true,
    handler: async (runtime, message, _state, callOptions) => {
      const mode = isObjectRecord(callOptions?.parameters)
        ? callOptions.parameters.mode
        : undefined;
      let names = isObjectRecord(callOptions?.parameters)
        ? callOptions.parameters.names
        : undefined;
      let query = isObjectRecord(callOptions?.parameters)
        ? callOptions.parameters.query
        : undefined;
      let contexts = isObjectRecord(callOptions?.parameters)
        ? callOptions.parameters.contexts
        : undefined;
      // An empty array selects nothing: `contexts: []` scopes no domain, and
      // `names: []` beside a query or contexts names no tool. Both were
      // refused as "query and/or contexts, or exact names, not both" although
      // the planner had sent one selector (live 2026-10-08,
      // step-1791429033817-826yz3: {contexts: []} once and {names: [], query}
      // twice while it looked for the tool that builds a web page).
      if (Array.isArray(contexts) && contexts.length === 0)
        contexts = undefined;
      if (
        Array.isArray(names) &&
        names.length === 0 &&
        (query !== undefined || contexts !== undefined)
      )
        names = undefined;
      // Exact names are the stronger request: when a planner also sends a
      // query or contexts, load the named tools instead of rejecting the call.
      // Live 2026-10-07: qwen sent {names: ["NOTES_CREATE"], query} three
      // times, each rejected, and the note was never saved.
      if (
        Array.isArray(names) &&
        names.length > 0 &&
        names.every(
          (name) => typeof name === "string" && name.trim().length > 0,
        ) &&
        (query !== undefined || contexts !== undefined)
      ) {
        query = undefined;
        contexts = undefined;
      }
      // A load without a planner query searches the current task.
      const searchesCurrentTask =
        (mode === undefined || mode === "load") && query === undefined;
      const emptyLoad =
        mode !== "describe" &&
        query === undefined &&
        contexts === undefined &&
        (names === undefined || (Array.isArray(names) && names.length === 0));
      if (emptyLoad && (mode === undefined || mode === "load")) {
        const currentTask =
          getUserMessageText(message) || options?.taskIntents?.join("\n") || "";
        if (currentTask.trim()) {
          query = currentTask;
          names = undefined;
        } else if (!(catalogIndex && Array.isArray(names))) {
          // Argument coaching is deterministic: the identical call fails the
          // same way, so the loop skips a repeat instead of re-running it
          // into the repeated-failure limit (live 2026-10-07, 2lciqv).
          return {
            success: false,
            error:
              "Supply an intent query or exact names to load tools; use mode=describe,names=[] only to read the complete authorized catalog. No tools were loaded.",
            data: {
              readOnlyOperation: true,
              coachingFailure: true,
              retryable: false,
            },
          };
        }
      }
      const searching = query !== undefined || contexts !== undefined;
      if (searching) {
        if (
          names !== undefined ||
          (mode !== undefined && mode !== "load" && mode !== "describe") ||
          (query !== undefined &&
            (typeof query !== "string" || !query.trim())) ||
          (contexts !== undefined &&
            (!Array.isArray(contexts) ||
              !contexts.every(
                (context): context is string =>
                  typeof context === "string" && context.trim().length > 0,
              )))
        ) {
          // Reached only by malformed selectors: valid names beside a query
          // load the names, and empty arrays count as omitted.
          return {
            success: false,
            error:
              "Malformed selectors. Retry with either query (a non-empty string, optionally with contexts as an array of domain IDs) or names (an array of exact tool names), and mode load or describe. No tools were loaded.",
            data: {
              readOnlyOperation: true,
              coachingFailure: true,
              retryable: false,
            },
          };
        }
        const freshActions = resolveAdditionalActions
          ? await resolveAdditionalActions([])
          : [...authorizedActions];
        const availableContexts = [
          ...new Set(
            freshActions
              .flatMap((action) => actionDiscoveryContexts(action))
              .map(normalizeContextId),
          ),
        ].sort();
        // Resolve only declared aliases of freshly authorized domains. An
        // unknown explicit context stays restrictive rather than widening to a
        // global search; canonical domain names take precedence over aliases.
        const explicitContexts = contexts?.flatMap((context) => {
          const normalized = normalizeContextId(context);
          if (availableContexts.includes(normalized)) return [normalized];
          const matching = availableContexts.filter((candidate) =>
            runtime.contexts
              ?.get(candidate)
              ?.aliases?.some(
                (alias) => normalizeContextId(alias) === normalized,
              ),
          );
          return matching.length > 0 ? matching : [normalized];
        });
        // Context-only loading serves this turn's work. Explicit describe/catalog
        // reads retain membership semantics; an explicit query remains authoritative.
        const taskQuery =
          query === undefined && mode !== "describe"
            ? getUserMessageText(message) ||
              options?.taskIntents?.join("\n") ||
              ""
            : "";
        // `general`/`simple` are routing tiers, not domains: initial retrieval
        // and query inference never scope by them. As an explicit scope they
        // hid every domain-owned operation: "remember my favorite tea" searched
        // contexts=['general'], loaded six reminder/goal/note create tools and
        // no MEMORY_CREATE, and paid a second discovery round (live 2026-10-07,
        // step-1791342489824-0iu4xo). A ranked search drops them; with no
        // domain left it searches as if contexts were omitted. A query-less
        // describe still lists the members of the contexts it names.
        const domainContexts =
          mode === "describe" && query === undefined
            ? explicitContexts
            : explicitContexts?.filter(
                (context) => !isRoutingTierContext(context),
              );
        const scopedContexts =
          domainContexts && domainContexts.length > 0
            ? domainContexts
            : undefined;
        // A discovery query can name its domain without repeating `contexts`.
        // Match whole registered domain phrases, not arbitrary description words;
        // unknown domains keep global search and exact catalog loads stay available.
        // The planner did not author a current-task search's text: a domain
        // word in the request ("build a web app ... and deploy it") must not
        // scope out the owner of the requested outcome; intent domains only
        // add members.
        const inferredContexts =
          scopedContexts === undefined && !searchesCurrentTask
            ? inferActionSearchContexts(
                freshActions,
                query ?? taskQuery,
                (context) => runtime.contexts?.get(context)?.aliases,
              )
            : [];
        const searchContexts =
          scopedContexts ??
          (inferredContexts.length > 0 ? inferredContexts : undefined);
        const scopedActions =
          searchContexts === undefined
            ? freshActions
            : freshActions.filter((action) =>
                actionDiscoveryContexts(action).some((context) =>
                  searchContexts
                    .map(normalizeContextId)
                    .includes(normalizeContextId(context)),
                ),
              );
        const search = {
          query: query ?? taskQuery,
          intents:
            (query === undefined || emptyLoad) && mode !== "describe"
              ? options?.taskIntents
              : undefined,
          explicitDiscovery: true,
        };
        let selection = retrieveContextualPlannerActions({
          ...search,
          actions: scopedActions,
          contexts: searchContexts,
        });
        // A domain the query names scopes the search, as an explicit `contexts`
        // argument does. The planner searches for tools it lacks, so a scope
        // inferred from a word that yields only tools it already holds answered
        // nothing: "build deploy publish static web app page to nubilio.org
        // apps path" returned ATTACHMENT, WEB_FETCH and WEB_SEARCH, all held,
        // while TASKS was authorized, and the page was never built (live
        // 2026-10-08, step-1791429033817-826yz3). Only then search the whole
        // catalog, with the domain's members added to the ranking. An explicit
        // `contexts` argument is never widened.
        const heldTools = options?.exposedToolNames?.();
        if (
          scopedContexts === undefined &&
          inferredContexts.length > 0 &&
          heldTools !== undefined &&
          selection.actions.every((action) => heldTools.includes(action.name))
        )
          selection = retrieveContextualPlannerActions({
            ...search,
            actions: freshActions,
            queryContexts: inferredContexts,
          });
        const selected = selection.actions;
        const exposedBefore = options?.exposedToolNames?.();
        if (mode !== "describe" && selected.length > 0)
          onDiscover(
            selected,
            selected.map((action) => action.name),
          );
        const exposedAfter = options?.exposedToolNames?.();
        // The planner runs a task search for tools it lacks. When every match
        // is already exposed the call adds nothing, yet "Selected matching
        // tools enabled" with completeMatches read as "nothing else exists":
        // after a web-app build request, "yeah do it" reloaded WEB_FETCH,
        // WEB_SEARCH and ATTACHMENT (the intent's "web" scoped the search) and
        // the reply said no deploy action existed while TASKS was authorized
        // (live 2026-10-07, step-1791393701819-vx66yx). Report that nothing
        // was added and return the authorized index to pick a family by name.
        if (
          searchesCurrentTask &&
          selected.length > 0 &&
          exposedBefore !== undefined &&
          exposedAfter !== undefined &&
          sameToolSurface(exposedBefore, exposedAfter)
        ) {
          const alreadyLoadedTools = selected.map((action) => action.name);
          return {
            success: true,
            transcriptVisibility: "internal",
            modelReplyRequired: true,
            text: `Nothing new loaded: the current-task search matched only ${alreadyLoadedTools.join(", ")}, already in this request's tool list. This does not prove another capability is unavailable. ${catalogIndex ? "Choose the family for the requested outcome from the authorized index below" : "Read mode=describe,names=[] and choose the family for the requested outcome"}, then load it with exact names. No domain work ran.`,
            data: {
              readOnlyOperation: true,
              alreadyLoadedTools,
              loadedOperationCount: 0,
              loadedTools: [],
              ...(catalogIndex
                ? { catalog: routingIndex(catalogFor(freshActions)) }
                : {}),
            },
          };
        }
        return {
          success: true,
          transcriptVisibility: "internal",
          modelReplyRequired: true,
          text:
            selected.length === 0
              ? "No matching operations. Rephrase the query or select from availableContexts to retry a scoped search. Explicit mode=describe,names=[] remains available for a complete catalog read. No tools were loaded or executed."
              : mode === "describe"
                ? "Complete descriptions and schemas for the selected matching operations. Deferred matches remain discoverable. No tools were enabled or executed."
                : "Selected matching tools enabled. Deferred matches remain available through exact names, a narrower search or mode=describe,names=[] for the complete catalog; no domain work was executed.",
          data: {
            readOnlyOperation: true,
            ...(inferredContexts.length > 0 ? { inferredContexts } : {}),
            ...(selected.length === 0 ? { availableContexts } : {}),
            matchCount: selection.matchCount,
            selectedCount: selection.selectedCount,
            deferredCount: selection.deferredCount,
            completeMatches: selection.deferredCount === 0,
            ...(mode === "describe"
              ? {
                  catalog: selected.map((action) => ({
                    name: action.name,
                    description: action.description,
                    parameters: normalizeActionJsonSchema(action),
                  })),
                }
              : {
                  loadedOperationCount: selected.length,
                  loadedTools: selected.map((action) => action.name),
                }),
          },
        };
      }
      if (
        (mode !== undefined && mode !== "load" && mode !== "describe") ||
        !Array.isArray(names) ||
        !names.every(
          (name): name is string => typeof name === "string" && name.length > 0,
        )
      ) {
        // A miss loads nothing and changes nothing: it steers the model
        // (coachingFailure) and never owns the turn's final message, which
        // otherwise shipped "the available runtime step failed" over a
        // later successful answer (live 2026-09-14, tj-8ce2f7a7e5384b).
        return {
          success: false,
          error:
            "Select exact names from the authorized discovery catalog. No tools were loaded.",
          data: {
            readOnlyOperation: true,
            coachingFailure: true,
            retryable: false,
          },
        };
      }
      if (names.length === 0 || mode === "describe") {
        // A mistaken Stage-1 domain must not make another authorized
        // domain undiscoverable. This explicit read refreshes admission;
        // it neither loads schemas nor changes execution permission.
        const freshActions = resolveAdditionalActions
          ? await resolveAdditionalActions(names)
          : [...authorizedActions];
        const admittedNames = new Set(
          freshActions.map((action) => action.name),
        );
        if (!names.every((name) => admittedNames.has(name))) {
          return {
            success: false,
            error:
              "Requested descriptions were not admitted by current capability and permission checks. No tools were loaded. Use mode=describe,names=[] to inspect the current authorized catalog.",
            data: { readOnlyOperation: true, coachingFailure: true },
          };
        }
        const describedActions =
          names.length === 0
            ? freshActions
            : collectBudgetedStageOneCandidateActions({
                actions: freshActions,
                candidateActions: names,
                contexts: [],
                deferUnselectedContexts: true,
              });
        const completeCatalog = catalogFor(describedActions);
        const parameterSchemas = new Map(
          names.length === 0
            ? []
            : describedActions.map((action) => [
                action.name,
                normalizeActionJsonSchema(action),
              ]),
        );
        if (catalogIndex && names.length === 0 && mode !== "describe") {
          return {
            success: true,
            transcriptVisibility: "internal",
            modelReplyRequired: true,
            text: "Complete authorized name index. Summaries are for routing; use mode=describe with exact names for full descriptions, or mode=describe,names=[] for all descriptions. No tools were loaded or executed.",
            data: {
              readOnlyOperation: true,
              catalog: routingIndex(completeCatalog),
            },
          };
        }
        return {
          success: true,
          transcriptVisibility: "internal",
          modelReplyRequired: true,
          text:
            names.length === 0
              ? "Complete authorized catalog descriptions. Select exact names to load schemas; no domain work was performed."
              : "Complete descriptions and parameter schemas for the requested authorized tools. Other families remain discoverable with mode=describe,names=[]. No tools were enabled or domain work performed.",
          data: {
            readOnlyOperation: true,
            catalog: completeCatalog.parents.map((parent) => ({
              name: parent.name,
              description: parent.source.description,
              ...(names.length > 0
                ? { parameters: parameterSchemas.get(parent.name) }
                : {}),
              children: parent.childNames,
              childDefinitions: parent.children.map((child) => ({
                name: child.name,
                description: child.source.description,
                ...(names.length > 0
                  ? { parameters: parameterSchemas.get(child.name) }
                  : {}),
              })),
            })),
          },
        };
      }
      // Stage 1 can omit a domain even when the planner explicitly requests
      // its family. Reuse canonical candidate admission with that exact name;
      // never turn routing context into a permanent capability denial.
      const admitted = new Map(
        (resolveAdditionalActions
          ? await resolveAdditionalActions(names)
          : authorizedActions
        ).map((action) => [action.name, action]),
      );
      // Load the names that pass admission and report the rest. Refusing the
      // whole call for one unknown name kept valid tools from loading: the
      // planner asked for TASKS_CREATE and TASKS_SPAWN_AGENT together with
      // invented names (WEBSITE_PUBLISH, STATIC_DEPLOY) and protocol names
      // (REPLY, STOP, RESTORE_CONTEXT), was told six times that the "family
      // was not admitted by the current capability and permission checks",
      // and never built the page (live 2026-10-08,
      // step-1791429033817-826yz3). Everything loaded still comes from the
      // fresh admission above, and a refused name reads the same whether it
      // is unknown or unavailable to this caller.
      const requested = [...new Set(names)];
      const loadable = requested.filter((name) => admitted.has(name));
      const unadmitted = requested.filter((name) => !admitted.has(name));
      // The loop offers its own protocol tools; they are not catalog entries.
      const protocolTools = unadmitted.filter(isPlannerProtocolToolName);
      const notAdmitted = unadmitted.filter(
        (name) => !isPlannerProtocolToolName(name),
      );
      const refusal =
        notAdmitted.length > 0
          ? `Names not admitted: ${notAdmitted.join(", ")} (not in this request's authorized catalog; a wrong name and an unavailable tool read the same)`
          : "";
      const protocolNote =
        protocolTools.length > 0
          ? ` ${protocolTools.join(", ")} ${protocolTools.length === 1 ? "is a planner protocol tool" : "are planner protocol tools"}, offered directly whenever applicable and never loaded here.`
          : "";
      const reported = {
        ...(notAdmitted.length > 0 ? { notAdmitted } : {}),
        ...(protocolTools.length > 0 ? { protocolTools } : {}),
      };
      if (loadable.length === 0) {
        if (notAdmitted.length === 0)
          return {
            success: true,
            transcriptVisibility: "internal",
            modelReplyRequired: true,
            text: `Nothing to load.${protocolNote} No tools changed and no domain work ran.`,
            data: {
              readOnlyOperation: true,
              ...reported,
              loadedOperationCount: 0,
              loadedTools: [],
            },
          };
        return {
          success: false,
          error: `${refusal}. No tools were loaded.${protocolNote} Search by query/context, or use mode=describe,names=[] for the complete catalog. Do not substitute an unrelated family for the requested operation.`,
          data: {
            readOnlyOperation: true,
            coachingFailure: true,
            ...reported,
          },
        };
      }
      const refusalNote = refusal
        ? ` ${refusal}; the loaded tools are unaffected. Do not substitute an unrelated family for an operation that did not load.`
        : "";
      const selected = collectBudgetedStageOneCandidateActions({
        actions: [...admitted.values()],
        candidateActions: loadable,
        contexts: [],
        deferUnselectedContexts: true,
      });
      const exposedBefore = options?.exposedToolNames?.();
      onDiscover(selected, loadable);
      const exposedAfter = options?.exposedToolNames?.();
      // Loading tools the planner already holds leaves its surface unchanged,
      // yet the result read "Named tools enabled" as if something new had
      // arrived (live 2026-10-07: OWNER_REMINDERS, NOTES_LIST and
      // OWNER_REMINDERS_UPDATE each cost a planner round with identical tool
      // arrays before and after). Admission still ran above; say plainly that
      // the requested tools were already callable.
      if (
        exposedBefore !== undefined &&
        exposedAfter !== undefined &&
        loadable.every((name) => exposedBefore.includes(name)) &&
        sameToolSurface(exposedBefore, exposedAfter)
      ) {
        return {
          success: true,
          transcriptVisibility: "internal",
          modelReplyRequired: true,
          text: `Already loaded: ${loadable.join(", ")} ${loadable.length === 1 ? "is" : "are"} in this request's tool list with complete schemas. Call ${loadable.length === 1 ? "it" : "them"} directly; loading again changes nothing.${refusalNote}${protocolNote} No tools changed and no domain work ran.`,
          data: {
            readOnlyOperation: true,
            alreadyLoadedTools: loadable,
            ...reported,
            loadedOperationCount: 0,
            loadedTools: [],
          },
        };
      }
      return {
        success: true,
        transcriptVisibility: "internal",
        modelReplyRequired: true,
        text:
          refusalNote || protocolNote
            ? `Loaded with complete schemas and ready to call: ${loadable.join(", ")}.${refusalNote}${protocolNote} No domain work or data mutation ran. Use the loaded tools to continue the requested work.`
            : "Named tools enabled for execution with complete schemas in the current tool surface. No domain work or data mutation ran. Use those tools to continue the requested work.",
        data: {
          readOnlyOperation: true,
          ...reported,
          // Operations may share a canonical parent on the native tool wire.
          loadedOperationCount: selected.length,
          loadedTools: selected.map((action) => action.name),
        },
      };
    },
    examples: [],
  };
}

/** Keep explicitly requested operations direct. Represent generated siblings
 * through their complete parent contract, as in initial planner assembly.
 * Callers without requested names retain the legacy expanded surface. Existing
 * definitions and backing execution actions remain unchanged. */
export function appendDiscoveredPlannerTools(
  context: ContextObject,
  current: ToolDefinition[],
  discovered: readonly Action[],
  requestedNames?: readonly string[],
): void {
  const names = new Set(current.map((tool) => tool.name));
  // Explicit child selections retain their native constraints. Named families
  // still consolidate unselected siblings through the complete umbrella;
  // legacy callers without names retain the flat expansion.
  for (const tool of collectPlannerTools(context, discovered, {
    canonicalFamilies: requestedNames !== undefined,
    directActionNames: new Set(requestedNames),
  })) {
    if (!names.has(tool.name)) {
      current.push(tool);
      names.add(tool.name);
    }
  }
}
