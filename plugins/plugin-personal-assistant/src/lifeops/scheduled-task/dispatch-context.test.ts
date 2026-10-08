/**
 * Exercises per-fire ScheduledTask context resolution against typed store
 * fakes, including field minimization and event payloads.
 */

import type { IAgentRuntime } from "@elizaos/core";
import {
  buildScheduledDispatchRenderPrompt,
  type ScheduledTaskDispatchRecord,
} from "@elizaos/plugin-scheduling";
import { describe, expect, it, vi } from "vitest";
import {
  type OwnerFactStore,
  registerOwnerFactStore,
} from "../owner/fact-store.js";
import { resolveScheduledTaskDispatchContext } from "./dispatch-context.js";

const AGENT_ID = "00000000-0000-0000-0000-000000000001";
const OWNER_ID = "00000000-0000-0000-0000-000000000002";

function makeRecord(): ScheduledTaskDispatchRecord {
  return {
    taskId: "context-task",
    kind: "followup",
    firedAtIso: "2026-08-09T15:00:00.000Z",
    channelKey: "telegram",
    intensity: "normal",
    promptInstructions: "Ask whether Sam wants to reconnect with Pat.",
    contextRequest: {
      includeOwnerFacts: ["preferredName", "timezone"],
      includeEntities: {
        entityIds: ["pat"],
        fields: ["preferredName", "state.lastInteractionPlatform"],
      },
      includeRelationships: {
        relationshipIds: ["rel-pat"],
        forEntityIds: ["pat"],
        types: ["friend_of"],
      },
      includeRecentTaskStates: { kind: "followup", lookbackHours: 48 },
      includeEventPayload: true,
    },
    eventPayload: { reason: "cadence_due" },
  };
}

function makeRuntime(): IAgentRuntime {
  const graph = {
    getEntityStore: () => ({
      get: async (entityId: string) =>
        entityId === "pat"
          ? {
              entityId,
              type: "person",
              preferredName: "Pat",
              fullName: "Pat Private-Full-Name",
              identities: [
                {
                  platform: "telegram",
                  handle: "private-handle",
                  verified: true,
                  confidence: 1,
                  addedAt: "2026-01-01T00:00:00.000Z",
                  addedVia: "manual",
                  evidence: [],
                },
              ],
              attributes: {
                privateNote: {
                  value: "must not leak",
                  confidence: 1,
                  evidence: [],
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              },
              state: { lastInteractionPlatform: "whatsapp" },
              tags: [],
              visibility: "owner_only",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-08-01T00:00:00.000Z",
            }
          : null,
    }),
    getRelationshipStore: () => ({
      get: async (relationshipId: string) =>
        relationshipId === "rel-pat"
          ? {
              relationshipId,
              fromEntityId: "self",
              toEntityId: "pat",
              type: "friend_of",
              metadata: { privateNote: "must not leak" },
              state: {
                lastInteractionAt: "2026-07-01T00:00:00.000Z",
                interactionCount: 4,
              },
              evidence: ["private evidence"],
              confidence: 1,
              source: "manual",
              status: "active",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-07-01T00:00:00.000Z",
            }
          : null,
      list: async () => [],
    }),
  };
  const taskLog = [
    {
      taskId: "older-followup",
      kind: "followup",
      outcome: "completed",
      recordedAt: "2026-08-08T14:00:00.000Z",
    },
  ];
  return {
    agentId: AGENT_ID,
    character: { name: "Eliza" },
    getService: (type: string) =>
      type === "eliza_knowledge_graph" ? graph : null,
    getCache: vi.fn(async (key: string) =>
      key === "eliza:lifeops:scheduled-task-log:v1" ? taskLog : undefined,
    ),
    setCache: vi.fn(async () => undefined),
    reportError: vi.fn(),
  } as unknown as IAgentRuntime;
}

describe("resolveScheduledTaskDispatchContext", () => {
  it("preserves a large event through context resolution and prompt construction", async () => {
    const runtime = makeRuntime();
    const eventPayload = {
      document: `${"Complete supporting notes. ".repeat(5_000)}Final decision: postpone.`,
    };
    const record = {
      ...makeRecord(),
      contextRequest: { includeEventPayload: true },
      eventPayload,
    };
    const resolvedContext = await resolveScheduledTaskDispatchContext(
      runtime,
      record,
    );
    expect(resolvedContext?.eventPayload).toEqual(eventPayload);
    const prompt = buildScheduledDispatchRenderPrompt(runtime, {
      ...record,
      resolvedContext,
    });
    expect(prompt).toContain(JSON.stringify(eventPayload));
  });

  it("rejects event data that JSON would silently discard", async () => {
    const record = {
      ...makeRecord(),
      contextRequest: { includeEventPayload: true },
      eventPayload: { requiredFact: undefined },
    };
    await expect(
      resolveScheduledTaskDispatchContext(makeRuntime(), record),
    ).rejects.toMatchObject({
      code: "SCHEDULED_EVENT_PAYLOAD_NOT_SERIALIZABLE",
    });
  });

  it("resolves requested fields at fire time without leaking unrequested data", async () => {
    const runtime = makeRuntime();
    registerOwnerFactStore(runtime, {
      read: async () => ({
        preferredName: {
          value: "Sam",
          provenance: { source: "user", updatedAt: "2026-01-01" },
        },
        timezone: {
          value: "America/Los_Angeles",
          provenance: { source: "user", updatedAt: "2026-01-01" },
        },
        locale: {
          value: "en-US",
          provenance: { source: "user", updatedAt: "2026-01-01" },
        },
      }),
    } as unknown as OwnerFactStore);

    const context = await resolveScheduledTaskDispatchContext(
      runtime,
      makeRecord(),
    );

    expect(context?.ownerFacts).toEqual({
      preferredName: "Sam",
      timezone: "America/Los_Angeles",
    });
    expect(context?.entities).toEqual([
      {
        entityId: "pat",
        preferredName: "Pat",
        lastInteractionPlatform: "whatsapp",
      },
    ]);
    expect(context?.relationships).toEqual([
      {
        relationshipId: "rel-pat",
        fromEntityId: "self",
        toEntityId: "pat",
        type: "friend_of",
        state: {
          lastInteractionAt: "2026-07-01T00:00:00.000Z",
          interactionCount: 4,
        },
      },
    ]);
    expect(context?.recentTaskStates?.summary).toContain("followup: 1 done");
    expect(context?.eventPayload).toEqual({ reason: "cadence_due" });
    expect(JSON.stringify(context)).not.toContain("must not leak");
    expect(JSON.stringify(context)).not.toContain("private-handle");
  });

  it("adds activity pacing when the task requests no context", async () => {
    const runtime = makeRuntime();
    runtime.getTasks = vi.fn(
      async () =>
        [
          {
            name: "PROACTIVE_AGENT",
            metadata: {
              activityProfile: {
                ownerEntityId: OWNER_ID,
                analyzedAt: Date.parse("2026-08-09T14:50:00.000Z"),
                totalMessages: 12,
                lastSeenAt: Date.parse("2026-08-09T14:45:00.000Z"),
                lastSeenPlatform: "telegram",
                isCurrentlySleeping: false,
                isCurrentlyActive: false,
              },
            },
          },
        ] as never[],
    );
    const record = makeRecord();
    record.contextRequest = undefined;

    const context = await resolveScheduledTaskDispatchContext(runtime, record);

    expect(context).toEqual({
      activityPacing: {
        state: "quiet",
        minutesSinceLastSeen: 15,
        lastSeenPlatform: "telegram",
      },
    });
  });

  it("fails closed when explicitly requested graph data is unavailable", async () => {
    const runtime = makeRuntime();
    const record = makeRecord();
    if (!record.contextRequest?.includeEntities) throw new Error("fixture");
    record.contextRequest.includeEntities.entityIds = ["missing"];
    await expect(
      resolveScheduledTaskDispatchContext(runtime, record),
    ).rejects.toMatchObject({ code: "SCHEDULED_DISPATCH_ENTITY_NOT_FOUND" });
  });

  it("rejects oversized context lookups before touching data stores", async () => {
    const runtime = makeRuntime();
    const record = makeRecord();
    if (!record.contextRequest?.includeEntities) throw new Error("fixture");
    record.contextRequest.includeEntities.entityIds = Array.from(
      { length: 101 },
      (_, index) => `entity-${index}`,
    );

    await expect(
      resolveScheduledTaskDispatchContext(runtime, record),
    ).rejects.toMatchObject({
      code: "SCHEDULED_DISPATCH_CONTEXT_LIMIT_EXCEEDED",
    });
    expect(runtime.getCache).not.toHaveBeenCalled();
  });
});
