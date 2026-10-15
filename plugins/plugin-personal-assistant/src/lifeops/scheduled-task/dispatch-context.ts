/**
 * Resolves a ScheduledTask's structural context request at fire time for the
 * owner-facing renderer. Reads stay inside PA's data boundary; the scheduling
 * spine receives only the typed, minimal result and never imports LifeOps.
 */

import { ElizaError, type IAgentRuntime } from "@elizaos/core";
import { resolveKnowledgeGraphService } from "@elizaos/plugin-relationships";
import {
  normalizeScheduledEventPayload,
  type OwnerFactsView,
  type ScheduledTaskDispatchRecord,
  type ScheduledTaskResolvedContext,
} from "@elizaos/plugin-scheduling";
import { createRecentTaskStatesProvider } from "../../providers/recent-task-states.js";
import {
  ownerFactsToView,
  resolveOwnerFactStore,
} from "../owner/fact-store.js";
import { readActivityProfile } from "./activity-gates.js";

const CONTEXT_ID_LIMIT = 100;
const CONTEXT_LOOKBACK_HOURS_LIMIT = 24 * 365;

function contextError(
  message: string,
  code: string,
  record: ScheduledTaskDispatchRecord,
  cause?: unknown,
): ElizaError {
  return new ElizaError(message, {
    code,
    ...(cause === undefined ? {} : { cause }),
    context: { taskId: record.taskId, channelKey: record.channelKey },
    severity: "ephemeral",
  });
}

function assertContextRequestWithinLimits(
  record: ScheduledTaskDispatchRecord,
): void {
  const request = record.contextRequest;
  if (!request) return;
  if (
    (request.includeOwnerFacts?.length ?? 0) > 5 ||
    (request.includeEntities?.fields?.length ?? 0) > 4
  ) {
    throw contextError(
      "Scheduled dispatch context repeats more typed fields than the contract permits.",
      "SCHEDULED_DISPATCH_CONTEXT_FIELD_LIMIT_EXCEEDED",
      record,
    );
  }
  const oversized = [
    request.includeEntities?.entityIds,
    request.includeRelationships?.relationshipIds,
    request.includeRelationships?.forEntityIds,
    request.includeRelationships?.types,
  ].find((values) => (values?.length ?? 0) > CONTEXT_ID_LIMIT);
  if (oversized) {
    throw contextError(
      `Scheduled dispatch context exceeds the ${CONTEXT_ID_LIMIT}-item lookup boundary.`,
      "SCHEDULED_DISPATCH_CONTEXT_LIMIT_EXCEEDED",
      record,
    );
  }
  if (
    (request.includeRecentTaskStates?.lookbackHours ?? 0) >
    CONTEXT_LOOKBACK_HOURS_LIMIT
  ) {
    throw contextError(
      `Scheduled dispatch context exceeds the ${CONTEXT_LOOKBACK_HOURS_LIMIT}-hour lookback boundary.`,
      "SCHEDULED_DISPATCH_CONTEXT_LOOKBACK_EXCEEDED",
      record,
    );
  }
}

/** Resolve requested data plus the owner's activity pacing. */
export async function resolveScheduledTaskDispatchContext(
  runtime: IAgentRuntime,
  record: ScheduledTaskDispatchRecord,
): Promise<ScheduledTaskResolvedContext | undefined> {
  const request = record.contextRequest;
  assertContextRequestWithinLimits(record);
  const resolved: ScheduledTaskResolvedContext = {};

  if (typeof runtime.getTasks === "function") {
    try {
      const profile = await readActivityProfile(runtime);
      if (profile) {
        const firedAtMs = Date.parse(record.firedAtIso);
        const minutesSinceLastSeen =
          Number.isFinite(firedAtMs) && Number.isFinite(profile.lastSeenAt)
            ? Math.max(0, Math.floor((firedAtMs - profile.lastSeenAt) / 60_000))
            : undefined;
        resolved.activityPacing = {
          state: profile.isCurrentlySleeping
            ? "sleeping"
            : profile.isCurrentlyActive
              ? "active"
              : "quiet",
          ...(minutesSinceLastSeen !== undefined
            ? { minutesSinceLastSeen }
            : {}),
          ...(profile.lastSeenPlatform
            ? { lastSeenPlatform: profile.lastSeenPlatform }
            : {}),
        };
      }
    } catch (error) {
      // error-policy:J4 activity pacing is optional tone context; requested
      // task data still resolves and the dispatch remains usable without it.
      runtime.reportError("lifeops:scheduled-task:activity-context", error, {
        taskId: record.taskId,
      });
    }
  }

  if (!request) {
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  if (request.includeOwnerFacts?.length) {
    let view: OwnerFactsView;
    try {
      const facts = await resolveOwnerFactStore(runtime).read();
      view = ownerFactsToView(facts, new Date(record.firedAtIso));
    } catch (error) {
      // error-policy:J2 context-adding rethrow
      throw contextError(
        "Unable to resolve owner facts for scheduled dispatch.",
        "SCHEDULED_DISPATCH_OWNER_FACTS_UNAVAILABLE",
        record,
        error,
      );
    }
    const ownerFacts: NonNullable<ScheduledTaskResolvedContext["ownerFacts"]> =
      {};
    for (const key of request.includeOwnerFacts) {
      const value = view[key];
      if (value !== undefined) Object.assign(ownerFacts, { [key]: value });
    }
    if (Object.keys(ownerFacts).length > 0) resolved.ownerFacts = ownerFacts;
  }

  const graphRequest =
    request.includeEntities !== undefined ||
    request.includeRelationships !== undefined;
  const graph = graphRequest ? resolveKnowledgeGraphService(runtime) : null;
  if (graphRequest && !graph) {
    throw contextError(
      "Knowledge graph is unavailable for scheduled dispatch context.",
      "SCHEDULED_DISPATCH_GRAPH_UNAVAILABLE",
      record,
    );
  }

  if (request.includeEntities) {
    const store = graph?.getEntityStore(runtime.agentId);
    if (!store) {
      throw contextError(
        "Entity store is unavailable for scheduled dispatch context.",
        "SCHEDULED_DISPATCH_ENTITY_STORE_UNAVAILABLE",
        record,
      );
    }
    const fields = new Set(
      request.includeEntities.fields ?? ["preferredName", "type"],
    );
    const entities = await Promise.all(
      request.includeEntities.entityIds.map(async (entityId) => {
        const entity = await store.get(entityId);
        if (!entity) {
          throw contextError(
            `Entity ${entityId} is unavailable for scheduled dispatch context.`,
            "SCHEDULED_DISPATCH_ENTITY_NOT_FOUND",
            record,
          );
        }
        return {
          entityId,
          ...(fields.has("preferredName")
            ? { preferredName: entity.preferredName }
            : {}),
          ...(fields.has("type") ? { type: entity.type } : {}),
          ...(fields.has("identities")
            ? {
                identities: entity.identities.map((identity) => ({
                  platform: identity.platform,
                  handle: identity.handle,
                  ...(identity.displayName
                    ? { displayName: identity.displayName }
                    : {}),
                  verified: identity.verified,
                })),
              }
            : {}),
          ...(fields.has("state.lastInteractionPlatform") &&
          entity.state.lastInteractionPlatform
            ? {
                lastInteractionPlatform: entity.state.lastInteractionPlatform,
              }
            : {}),
        };
      }),
    );
    resolved.entities = entities;
  }

  if (request.includeRelationships) {
    if (
      !request.includeRelationships.relationshipIds?.length &&
      !request.includeRelationships.forEntityIds?.length &&
      !request.includeRelationships.types?.length
    ) {
      throw contextError(
        "Relationship context request has no scope filter.",
        "SCHEDULED_DISPATCH_RELATIONSHIP_SCOPE_REQUIRED",
        record,
      );
    }
    const store = graph?.getRelationshipStore(runtime.agentId);
    if (!store) {
      throw contextError(
        "Relationship store is unavailable for scheduled dispatch context.",
        "SCHEDULED_DISPATCH_RELATIONSHIP_STORE_UNAVAILABLE",
        record,
      );
    }
    const requestedIds = request.includeRelationships.relationshipIds;
    // The scope goes into the store query. A plain list orders by last update
    // and applies its limit before any filter, so an edge for the requested
    // entity would fall out behind more recently updated edges with no signal.
    // The result keeps the same lookup boundary as every other context list:
    // each query reads one row past it, and a scope that resolves to more
    // relationships than the boundary is refused, never trimmed.
    const scopedTypes = request.includeRelationships.types?.length
      ? request.includeRelationships.types
      : undefined;
    const scopedEntityIds = request.includeRelationships.forEntityIds ?? [];
    const scopedQuery = { type: scopedTypes, limit: CONTEXT_ID_LIMIT + 1 };
    const listScoped = async () => {
      const pages = await Promise.all(
        scopedEntityIds.length
          ? scopedEntityIds.flatMap((entityId) => [
              store.list({ ...scopedQuery, fromEntityId: entityId }),
              store.list({ ...scopedQuery, toEntityId: entityId }),
            ])
          : [store.list(scopedQuery)],
      );
      const byId = new Map<string, (typeof pages)[number][number]>();
      for (const page of pages) {
        for (const relationship of page) {
          byId.set(relationship.relationshipId, relationship);
        }
      }
      if (byId.size > CONTEXT_ID_LIMIT) {
        throw contextError(
          `Scheduled dispatch relationship scope resolves to more than the ${CONTEXT_ID_LIMIT}-item lookup boundary.`,
          "SCHEDULED_DISPATCH_CONTEXT_LIMIT_EXCEEDED",
          record,
        );
      }
      return [...byId.values()];
    };
    const candidates = requestedIds?.length
      ? await Promise.all(requestedIds.map((id) => store.get(id)))
      : await listScoped();
    if (requestedIds?.length && candidates.some((value) => value === null)) {
      throw contextError(
        "A requested relationship is unavailable for scheduled dispatch context.",
        "SCHEDULED_DISPATCH_RELATIONSHIP_NOT_FOUND",
        record,
      );
    }
    const entityIds = new Set(request.includeRelationships.forEntityIds ?? []);
    const types = new Set(request.includeRelationships.types ?? []);
    resolved.relationships = candidates
      .filter((relationship) => relationship !== null)
      .filter(
        (relationship) =>
          entityIds.size === 0 ||
          entityIds.has(relationship.fromEntityId) ||
          entityIds.has(relationship.toEntityId),
      )
      .filter(
        (relationship) => types.size === 0 || types.has(relationship.type),
      )
      .map((relationship) => ({
        relationshipId: relationship.relationshipId,
        fromEntityId: relationship.fromEntityId,
        toEntityId: relationship.toEntityId,
        type: relationship.type,
        state: {
          ...(relationship.state.lastInteractionAt
            ? { lastInteractionAt: relationship.state.lastInteractionAt }
            : {}),
          ...(relationship.state.interactionCount !== undefined
            ? { interactionCount: relationship.state.interactionCount }
            : {}),
          ...(relationship.state.sentimentTrend
            ? { sentimentTrend: relationship.state.sentimentTrend }
            : {}),
        },
      }));
  }

  if (request.includeRecentTaskStates) {
    try {
      const requested = request.includeRecentTaskStates;
      resolved.recentTaskStates = await createRecentTaskStatesProvider(
        runtime,
      ).summarize({
        ...(requested.kind ? { kinds: [requested.kind] } : {}),
        lookbackDays: (requested.lookbackHours ?? 24 * 7) / 24,
        asOf: new Date(record.firedAtIso),
      });
    } catch (error) {
      // error-policy:J2 context-adding rethrow
      throw contextError(
        "Unable to resolve recent task states for scheduled dispatch.",
        "SCHEDULED_DISPATCH_TASK_STATES_UNAVAILABLE",
        record,
        error,
      );
    }
  }

  if (
    request.includeEventPayload === true &&
    Object.hasOwn(record, "eventPayload") &&
    record.eventPayload !== undefined
  ) {
    resolved.eventPayload = normalizeScheduledEventPayload(
      record.eventPayload,
      record.taskId,
    );
  }

  return Object.keys(resolved).length > 0 ? resolved : undefined;
}
