/** Source-bound history retention. A review classifies complete originals;
 * foreground callers keep all originals when the saved prefix no longer matches.
 * Persistence belongs to the existing incremental evaluator journal. */

import type { ContextObject } from "@elizaos/core";
import {
  collectCompletionContextSources,
  ElizaError,
  hashStableJson,
  logger,
} from "@elizaos/core";

/** Complete recent sources always supplied to the foreground. */
export const HISTORY_CONTINUITY_SOURCE_COUNT = 10;

export type HistoryRetentionScope = {
  agentId: string;
  roomId: string;
  entityId: string;
  roles: string[];
};
type Source = ReturnType<typeof collectCompletionContextSources>[number];
export type HistoryRetentionCheckpoint = {
  version: 1;
  scopeHash: string;
  reviewedCount: number;
  prefixHash: string;
  retainedEventIds: string[];
  /** Original-source relationships survive deferral and are bound by prefixHash. */
  dependencyEventGroups?: string[][];
};
export type HistoryRetentionReview = {
  sourceSetId: string;
  complete: boolean;
  retainSourceIds: string[];
  deferSourceIds: string[];
  uncertainSourceIds: string[];
  dependencyGroups: string[][];
};
export type HistoryRetentionPrepared = {
  scope: HistoryRetentionScope;
  previous: HistoryRetentionCheckpoint | null;
  expectedStoredHash: string;
  evidenceId: string;
  prefix: Source[];
  candidates: Source[];
  linkedSourceGroups: string[][];
  sourceSetId: string;
};

const hash = /^[0-9a-f]{64}$/;
function requireValue(value: unknown, message: string): asserts value {
  if (!value)
    throw new ElizaError(message, {
      code: "HISTORY_RETENTION_INVALID_REVIEW",
      severity: "ephemeral",
    });
}
function scopeHash(scope: HistoryRetentionScope): string {
  requireValue(
    scope &&
      ["agentId", "roomId", "entityId"].every(
        (k) =>
          typeof scope[k as keyof HistoryRetentionScope] === "string" &&
          scope[k as keyof HistoryRetentionScope].length > 0,
      ),
    "Invalid scope",
  );
  requireValue(
    Array.isArray(scope.roles) &&
      scope.roles.every((r) => typeof r === "string") &&
      new Set(scope.roles).size === scope.roles.length,
    "Invalid roles",
  );
  return hashStableJson({ ...scope, roles: [...scope.roles].sort() });
}
function sourcePrefixHash(
  scope: HistoryRetentionScope,
  sources: Source[],
): string {
  // Turn IDs change on every request; only original source identities/bytes and
  // the audience scope bind this reusable prefix. hN positions remain bound.
  return hashStableJson({ scopeHash: scopeHash(scope), sources });
}
function stringIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((v) => typeof v === "string" && v.length > 0) &&
    new Set(value).size === value.length
  );
}
/** The validation gate that rejected a stored checkpoint. */
export type HistoryRetentionRejection =
  | "absent"
  | "shape"
  | "version"
  | "scope"
  | "room"
  | "ambiguous-sources"
  | "source-count"
  | "prefix-hash"
  | "retained-ids"
  | "dependency-groups";

/** Names the first gate a stored checkpoint fails, or null when it binds. */
export function historyRetentionRejection(
  context: ContextObject,
  scope: HistoryRetentionScope,
  raw: unknown,
): HistoryRetentionRejection | null {
  if (!raw) return "absent";
  if (typeof raw !== "object" || Array.isArray(raw)) return "shape";
  const cp = raw as HistoryRetentionCheckpoint;
  if (
    Object.keys(cp)
      .filter((key) => key !== "dependencyEventGroups")
      .sort()
      .join(",") !==
    "prefixHash,retainedEventIds,reviewedCount,scopeHash,version"
  )
    return "shape";
  if (cp.version !== 1) return "version";
  if (cp.scopeHash !== scopeHash(scope)) return "scope";
  if (
    !Number.isSafeInteger(cp.reviewedCount) ||
    cp.reviewedCount < 0 ||
    !hash.test(cp.prefixHash) ||
    !stringIds(cp.retainedEventIds)
  )
    return "shape";
  if (context.metadata?.roomId !== scope.roomId) return "room";
  const sources = collectCompletionContextSources(context);
  // The selector deliberately returns no IDs for duplicate/ambiguous dialogue.
  // An empty saved prefix must not turn that failure into an empty projection.
  if (
    sources.length === 0 &&
    context.events.some((event) => event.source === "prior-dialogue")
  )
    return "ambiguous-sources";
  if (sources.length < cp.reviewedCount) return "source-count";
  const prefix = sources.slice(0, cp.reviewedCount);
  if (sourcePrefixHash(scope, prefix) !== cp.prefixHash) return "prefix-hash";
  const ids = new Set(prefix.map((s) => s.event.id));
  if (cp.retainedEventIds.some((id) => !ids.has(id))) return "retained-ids";
  if (
    cp.dependencyEventGroups !== undefined &&
    (!Array.isArray(cp.dependencyEventGroups) ||
      cp.dependencyEventGroups.some(
        (group) =>
          !stringIds(group) ||
          group.length < 2 ||
          group.some((id) => !ids.has(id)),
      ))
  )
    return "dependency-groups";
  return null;
}

/** Rejections already reported at warn level, keyed by room and gate. */
const reportedRejections = new Set<string>();
const MAX_REPORTED_REJECTIONS = 1024;

export function validateHistoryRetention(
  context: ContextObject,
  scope: HistoryRetentionScope,
  raw: unknown,
): HistoryRetentionCheckpoint | null {
  const rejection = historyRetentionRejection(context, scope, raw);
  if (rejection === null)
    return structuredClone(raw as HistoryRetentionCheckpoint);
  if (rejection !== "absent") {
    // A rejected checkpoint renders the room's complete transcript on every
    // turn until a new review binds. Warn once per room and gate: default
    // host log filters drop debug/info, which hid this state in production.
    const key = `${scope.roomId}:${rejection}`;
    const fields = {
      src: "history-retention",
      roomId: scope.roomId,
      rejection,
    };
    const text =
      "Stored history checkpoint rejected; complete originals stay inline";
    if (reportedRejections.has(key)) logger.debug(fields, text);
    else {
      if (reportedRejections.size >= MAX_REPORTED_REJECTIONS)
        reportedRejections.clear();
      reportedRejections.add(key);
      logger.warn(fields, text);
    }
  }
  return null;
}

/** Shared source relationships form connected groups, independent of retention. */
export function linkedSourceNeighbors(
  groups: readonly string[][],
): Map<string, Set<string>> {
  const neighbors = new Map<string, Set<string>>();
  for (const group of groups) {
    const first = group[0];
    for (const id of group.slice(1)) {
      if (!neighbors.has(first)) neighbors.set(first, new Set());
      if (!neighbors.has(id)) neighbors.set(id, new Set());
      neighbors.get(first)?.add(id);
      neighbors.get(id)?.add(first);
    }
  }
  return neighbors;
}

/** Preserve complete connected originals without inferring links from prose. */
export function includeLinkedSources(
  retained: Set<string>,
  groups: readonly string[][],
): void {
  const neighbors = linkedSourceNeighbors(groups);
  const pending = [...retained];
  while (pending.length) {
    const id = pending.pop();
    if (id === undefined) break;
    for (const linked of neighbors.get(id) ?? []) {
      if (retained.has(linked)) continue;
      retained.add(linked);
      pending.push(linked);
    }
  }
}

/** The caller supplies the end of its complete ordered evidence page; this is
 * not a source cap. Every later original stays inline and pending for review. */
export function prepareHistoryRetention(
  context: ContextObject,
  scope: HistoryRetentionScope,
  stored: unknown,
  evidenceId: string,
  reviewEnd: number,
  linkedEventGroups: readonly string[][] = [],
): HistoryRetentionPrepared {
  requireValue(
    context.metadata?.roomId === scope.roomId && evidenceId.length > 0,
    "Wrong room or missing evidence",
  );
  const sources = collectCompletionContextSources(context);
  requireValue(
    Number.isSafeInteger(reviewEnd) &&
      reviewEnd >= 0 &&
      reviewEnd <= sources.length,
    "Invalid complete evidence boundary",
  );
  const previous = validateHistoryRetention(context, scope, stored);
  requireValue(
    !previous || reviewEnd >= previous.reviewedCount,
    "Evidence cannot move backward",
  );
  const prefix = structuredClone(sources.slice(0, reviewEnd));
  const retained = new Set(previous?.retainedEventIds ?? []);
  const byEvent = new Map(prefix.map((source) => [source.event.id, source.id]));
  requireValue(
    linkedEventGroups.every((group) => stringIds(group) && group.length > 1),
    "Invalid linked originals",
  );
  const allLinkedSourceGroups = [
    ...linkedEventGroups,
    ...(previous?.dependencyEventGroups ?? []),
  ]
    .filter((group) => group.every((id) => byEvent.has(id)))
    .map((group) => group.map((id) => byEvent.get(id) as string));
  const candidateIds = new Set(
    prefix
      .filter(
        (source, i) =>
          !previous ||
          i >= previous.reviewedCount ||
          retained.has(source.event.id),
      )
      .map((source) => source.id),
  );
  // A linked reply may have been deferred by an older reviewer. Supply its
  // complete original again before asking for a new classification.
  includeLinkedSources(candidateIds, allLinkedSourceGroups);
  const linkedSourceGroups = allLinkedSourceGroups.filter((group) =>
    group.some((id) => candidateIds.has(id)),
  );
  const candidates = prefix.filter((source) => candidateIds.has(source.id));
  const expectedStoredHash = hashStableJson(stored ?? null);
  const sourceSetId = hashStableJson({
    scopeHash: scopeHash(scope),
    evidenceId,
    expectedStoredHash,
    prefixHash: sourcePrefixHash(scope, prefix),
    candidates,
    linkedSourceGroups,
  });
  return {
    scope: structuredClone(scope),
    previous,
    expectedStoredHash,
    evidenceId,
    prefix,
    candidates,
    linkedSourceGroups,
    sourceSetId,
  };
}

/** Model classification must account for every supplied candidate exactly once.
 * This validates accounting and binding, not the model's semantic judgment. */
export function applyHistoryRetentionReview(
  prepared: HistoryRetentionPrepared,
  output: HistoryRetentionReview,
): HistoryRetentionCheckpoint {
  requireValue(
    output &&
      output.complete === true &&
      output.sourceSetId === prepared.sourceSetId,
    "Incomplete or stale review",
  );
  const arrays = [
    output.retainSourceIds,
    output.deferSourceIds,
    output.uncertainSourceIds,
  ];
  requireValue(arrays.every(stringIds), "Invalid classification arrays");
  const supplied = new Map(prepared.candidates.map((s) => [s.id, s]));
  const classified = arrays.flat();
  const classifiedSet = new Set(classified);
  requireValue(
    classifiedSet.size === classified.length &&
      classified.every((id) => supplied.has(id)),
    "Duplicate or unknown source classification",
  );
  // Omission is uncertainty, never permission to hide an original. Keep it
  // visible and supply it again in the next review, including linked sources.
  const omitted = [...supplied.keys()].filter((id) => !classifiedSet.has(id));
  const retained = new Set([
    ...output.retainSourceIds,
    ...output.uncertainSourceIds,
    ...omitted,
  ]);
  requireValue(
    Array.isArray(output.dependencyGroups) &&
      output.dependencyGroups.every(
        (g) =>
          stringIds(g) && g.length > 0 && g.every((id) => supplied.has(id)),
      ),
    "Invalid dependency group",
  );
  // A declared dependency takes precedence over a conflicting deferral. Keep
  // the whole group visible; never resolve the contradiction by dropping it.
  for (const group of output.dependencyGroups)
    for (const id of group) retained.add(id);
  includeLinkedSources(retained, prepared.linkedSourceGroups);
  const dependencyEventGroups = [
    ...new Map(
      [
        ...(prepared.previous?.dependencyEventGroups ?? []),
        ...output.dependencyGroups
          .filter((group) => group.length > 1)
          .map((group) =>
            group.map((id) => {
              const source = supplied.get(id);
              requireValue(source, "Unknown dependency source");
              return source.event.id;
            }),
          ),
      ].map((group) => {
        const ordered = [...group].sort();
        return [JSON.stringify(ordered), ordered] as const;
      }),
    ).values(),
  ];
  const cp: HistoryRetentionCheckpoint = {
    version: 1,
    ...(dependencyEventGroups.length ? { dependencyEventGroups } : {}),
    scopeHash: scopeHash(prepared.scope),
    reviewedCount: prepared.prefix.length,
    prefixHash: sourcePrefixHash(prepared.scope, prepared.prefix),
    retainedEventIds: prepared.prefix
      .filter((s) => retained.has(s.id))
      .map((s) => s.event.id),
  };
  return cp;
}

export function visibleHistoryEventIds(
  context: ContextObject,
  scope: HistoryRetentionScope,
  stored: unknown,
): Set<string> | null {
  const cp = validateHistoryRetention(context, scope, stored);
  if (!cp) return null; // full original rendering
  const sources = collectCompletionContextSources(context);
  const result = new Set(cp.retainedEventIds);
  let start = sources.length - 1;
  while (
    start > 0 &&
    sources[start].event.segment.label === "prior_message:agent"
  )
    start--;
  while (
    start > 0 &&
    sources[start - 1].event.segment.label === "prior_message:user"
  )
    start--;
  // Keep conversational continuity even when the background reviewer has
  // deferred ordinary recent exchanges. This is a floor, never a cap on
  // retained constraints, unreviewed originals or the current exchange.
  start = Math.min(
    start,
    Math.max(0, sources.length - HISTORY_CONTINUITY_SOURCE_COUNT),
  );
  for (const [i, source] of sources.entries())
    if (i >= cp.reviewedCount || i >= start) result.add(source.event.id);
  includeLinkedSources(result, cp.dependencyEventGroups ?? []);
  return result;
}
