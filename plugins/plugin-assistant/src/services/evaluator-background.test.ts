/** Durable handoff and room ownership through real runtime/task/cache adapters. */

import { PGlite } from "@electric-sql/pglite";
import {
  AgentRuntime,
  ChannelType,
  type Character,
  completionContextSources,
  type EvaluatorProcessorContext,
  isActiveMemoryEvidence,
  type Memory,
  type RegisteredEvaluator,
  type State,
  stringToUuid as sqliteTestAgentId,
  stringToUuid,
  type Task,
  TaskService,
} from "@elizaos/core";
import { SQLiteDatabaseAdapter } from "@elizaos/testing/runtime";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it, vi } from "vitest";
import { getEntityDetails } from "../entities";
import { preferenceEvaluator } from "../features/advanced-capabilities/evaluators/preference-items";
import {
  factMemoryEvaluator,
  identityEvaluator,
  relationshipEvaluator,
  successEvaluator,
} from "../features/advanced-capabilities/evaluators/reflection-items";
import { createAdvancedMemoryPlugin } from "../features/advanced-memory/index";
import { createAssistantPlugin } from "../index.ts";
import {
  HISTORY_CONTINUITY_SOURCE_COUNT,
  validateHistoryRetention,
  visibleHistoryEventIds,
} from "../runtime/history-retention.ts";
import {
  CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
  CONTEXT_INDEX_CONTINUATION_LIMIT,
  EVIDENCE_PAGE_INTERVAL_MS,
  EvaluatorService,
  runPostTurnEvaluators,
} from "./evaluator.ts";
import {
  getEvaluatorProgressState,
  prepareEvaluatorProgress,
  stageEvaluatorOutput,
} from "./evaluator-progress.ts";
import {
  HISTORY_RETENTION_REVIEW_WINDOW,
  historyRetentionContext,
  historyRetentionEvaluator,
} from "./history-retention.ts";
import { resolveStage1SenderRole } from "./message/addressing.ts";
import { createV5MessageContextObject } from "./message/context-assembly.ts";
import { projectReviewedHistory } from "./message/history-discovery.ts";
import { renderMessageHandlerModelInput } from "./message/stage1-input.ts";
import { RelationshipsService } from "./relationships.ts";

const state: State = { values: {}, data: {}, text: "" };
const turn: Memory = {
  id: "00000000-0000-4000-8000-000000000001",
  roomId: "00000000-0000-4000-8000-000000000002",
  entityId: "00000000-0000-4000-8000-000000000003",
  content: { text: "I live in Berlin.", channelType: ChannelType.DM },
  createdAt: 10,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function setup(
  adapter = SQLiteDatabaseAdapter.create(
    ":memory:",
    sqliteTestAgentId("BackgroundMemoryTest"),
  ),
) {
  const runtime = new AgentRuntime({
    plugins: [createAssistantPlugin()],
    character: {
      name: "BackgroundMemoryTest",
      bio: "test",
      settings: {},
    } as Character,
    adapter,
    logLevel: "fatal",
  });
  await adapter.initialize();
  await adapter.ensureEmbeddingDimension(3);
  runtime.evaluators.length = 0;
  runtime.composeState = vi.fn(async () => state);
  runtime.emitEvent = vi.fn(async () => {});
  await runtime.createRooms([
    {
      id: turn.roomId,
      agentId: runtime.agentId,
      type: ChannelType.DM,
      source: "test",
    },
  ]);
  await runtime.createEntities([
    { id: turn.entityId, agentId: runtime.agentId, names: ["User"] },
  ]);
  await runtime.createRoomParticipants([turn.entityId], turn.roomId);
  const message = { ...turn, agentId: runtime.agentId };
  await runtime.upsertMemory(message, "messages");
  const service = (await EvaluatorService.start(runtime)) as EvaluatorService;
  return { runtime, service, message, adapter };
}
function evaluator(
  process = vi.fn(async () => undefined),
): RegisteredEvaluator {
  return {
    name: "memory",
    description: "test",
    background: true,
    incremental: true,
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    },
    shouldRun: async () => true,
    prepare: async () => ({ candidate: "original" }),
    prompt: ({ prepared }) => JSON.stringify(prepared),
    processors: [{ process }],
  };
}
async function job(
  runtime: AgentRuntime,
): Promise<Task & { id: NonNullable<Task["id"]> }> {
  const rows = await runtime.getTasksByName("POST_TURN_MEMORY");
  expect(rows).toHaveLength(1);
  if (!rows[0].id) throw new Error("Missing persisted task identity");
  return { ...rows[0], id: rows[0].id };
}
async function execute(runtime: AgentRuntime, task: Task) {
  const worker = runtime.getTaskWorker("POST_TURN_MEMORY");
  if (!worker) throw new Error("Memory worker not registered");
  try {
    return await worker.execute(runtime, {}, task);
  } catch (error) {
    if (
      error instanceof Error &&
      "context" in error &&
      error.context &&
      typeof error.context === "object" &&
      "errors" in error.context
    ) {
      error.message += `: ${JSON.stringify(error.context.errors)}`;
    }
    throw error;
  }
}
/** Run queued memory jobs, including context-index continuation rounds,
 * until none remain. */
async function drain(runtime: AgentRuntime, afterRound?: () => void) {
  const results: unknown[] = [];
  for (let round = 0; round < 64; round += 1) {
    const [task] = await runtime.getTasksByName("POST_TURN_MEMORY");
    if (!task) return results;
    results.push(await execute(runtime, task));
    afterRound?.();
  }
  throw new Error("Memory jobs did not settle");
}
/** Store the room's next plain turn and run its index-only job once. */
async function indexOnlyTurn(
  runtime: AgentRuntime,
  service: EvaluatorService,
  message: Memory,
  i: number,
  channelType: ChannelType,
) {
  const turn: Memory = {
    ...message,
    id: stringToUuid(`index-only-turn-${i}`),
    createdAt: 1_000 + i,
    content: { text: `capital of ${i}.`, channelType },
  };
  await runtime.upsertMemory(turn, "messages");
  await service.enqueue(turn, state, {
    phase: "post_turn",
    semanticSignal: false,
    contextIndexOnly: true,
  });
  const task = await job(runtime);
  return { turn, task, result: await execute(runtime, task) };
}
function evidencePageBytes(runtime: AgentRuntime, bytes: number) {
  vi.spyOn(runtime, "getSetting").mockImplementation((key) =>
    key === "MEMORY_EVIDENCE_BATCH_BYTES" ? String(bytes) : null,
  );
}
/** One source per evidence page: room for the largest of `rows`, not for two. */
function onePageBudget(runtime: AgentRuntime, rows: Memory[]) {
  evidencePageBytes(
    runtime,
    Math.max(
      ...rows.map(
        (row) => new TextEncoder().encode(JSON.stringify(row)).byteLength,
      ),
    ) + 1,
  );
}
/** One evidence page holds the whole room. */
function unboundedPages(runtime: AgentRuntime) {
  evidencePageBytes(runtime, 64 * 1024 * 1024);
}
/** Warnings that a room owner's context index spent its continuation rounds. */
function cappedWarnings(runtime: AgentRuntime) {
  const warn = vi.spyOn(runtime.logger, "warn");
  return () =>
    warn.mock.calls.filter(
      ([fields]) =>
        (fields as { limit?: number } | undefined)?.limit ===
        CONTEXT_INDEX_CONTINUATION_LIMIT,
    ).length;
}

function retentionAnswer(
  prompt: string,
  retain: string[],
  references: string[] = [],
) {
  const sourceSetId = prompt.match(/sourceSetId: ([a-f0-9]{64})/)?.[1];
  if (!sourceSetId)
    throw new Error("Missing retention binding in actual prompt");
  const candidates = [
    ...prompt.matchAll(/^\[(h\d+)(?:\]| original message )/gm),
  ].map((match) => match[1]);
  return JSON.stringify({
    historyRetention: {
      sourceSetId,
      complete: true,
      retainSourceIds: retain,
      deferSourceIds: candidates.filter((id) => !retain.includes(id)),
      uncertainSourceIds: [],
      dependencyGroups: [],
      referenceMessageIds: references,
    },
  });
}

/** Answer whichever of the retention and memory sections a merged prompt carries. */
function laneAnswer(prompt: string) {
  return JSON.stringify({
    ...(prompt.includes("### historyRetention")
      ? JSON.parse(retentionAnswer(prompt, ["h1"]))
      : {}),
    ...(prompt.includes("### memory") ? { memory: { ok: true } } : {}),
  });
}

function retentionPrompt(params: unknown): string {
  const input = params as { messages: Array<{ content: string }> };
  return input.messages.map((message) => message.content).join("\n");
}

async function retentionScope(runtime: AgentRuntime, message: Memory) {
  return {
    agentId: runtime.agentId,
    roomId: message.roomId,
    entityId: message.entityId,
    roles: [await resolveStage1SenderRole(runtime, message)],
  };
}

describe("durable background memory", () => {
  it.each([false, true])(
    "admits foreground events between immediately resolved memory jobs, including failures: %s",
    async (fails) => {
      const { runtime, service, message } = await setup();
      const release = deferred<void>();
      let foreground: Promise<void> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const process = vi.fn(async () => {
        // Like a ready socket/timer event: Promise continuations alone do
        // not admit this event while the scheduler drains its task batch.
        timer = setTimeout(() => {
          foreground = runtime.roomHandlerQueue.withLease(
            message.roomId,
            () => release.promise,
          );
        }, 0);
        if (fails) throw new Error("Processor still needs recovery");
      });
      runtime.registerEvaluator(evaluator(process));
      runtime.useModel = vi.fn(
        async () => '{"memory":{"ok":true}}',
      ) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      const task = await job(runtime);
      try {
        if (fails) await expect(execute(runtime, task)).rejects.toThrow();
        else await execute(runtime, task);
        expect(foreground).toBeDefined();
        expect(runtime.roomHandlerQueue.pendingTotal()).toBeGreaterThan(0);
        expect(await execute(runtime, task)).toEqual({ preserveTask: true });
        expect(process).toHaveBeenCalledTimes(1);
        expect(runtime.useModel).toHaveBeenCalledTimes(1);
        if (fails) expect(await runtime.getTask(task.id)).not.toBeNull();
        else expect(await runtime.getTask(task.id)).toBeNull();
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        release.resolve();
        await foreground;
      }
    },
  );
  it.each([relationshipEvaluator, identityEvaluator])(
    "holds $name source reconciliation before inference without acknowledging the evidence",
    async (entry) => {
      for (const mutation of ["edit", "delete"]) {
        const { runtime, service, message } = await setup();
        runtime.registerEvaluator(entry);
        const output = {
          relationships: { relationships: [] },
          identities: { identities: [] },
          success: { completed: true, reason: "Answered." },
        };
        const model = vi.fn(async () => JSON.stringify(output));
        runtime.useModel = model as AgentRuntime["useModel"];
        const options = { phase: "post_turn" as const, didRespond: true };
        const initial = await service.run(message, state, options);
        expect(initial.errors).toEqual([]);
        expect(initial.processedEvaluators).toContain(entry.name);
        const next = {
          ...message,
          id: stringToUuid(`reconciliation-${entry.name}-${mutation}`),
          createdAt: 20,
          content: { text: "hi" },
        };
        await runtime.upsertMemory(next, "messages");
        if (mutation === "edit")
          await runtime.updateMemory({
            id: message.id as NonNullable<Memory["id"]>,
            content: { text: "Correction: I live in Paris." },
          });
        else
          await runtime.deleteMemory(message.id as NonNullable<Memory["id"]>);
        model.mockClear();
        // Repeating the scan must retain the hold, not acknowledge it as an
        // empty successful extraction or ask the model again.
        for (let scan = 0; scan < 2; scan++) {
          const result = await service.run(next, state, options);
          expect(result.processedEvaluators).toEqual([]);
          expect(result.errors).toEqual([
            expect.objectContaining({
              evaluatorName: entry.name,
              error: expect.stringContaining(
                entry.name === "identities"
                  ? "Identity reconciliation storage is unavailable"
                  : "Relationship reconciliation storage is unavailable",
              ),
            }),
          ]);
          expect(model).not.toHaveBeenCalled();
        }
      }
    },
  );
  it.each(["edit", "delete"])(
    "reconciles native identity observations after source %s through the evidence journal",
    async (mutation) => {
      const client = new PGlite();
      try {
        await client.exec(
          `CREATE TABLE entity_identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),entity_id uuid NOT NULL,agent_id uuid NOT NULL,platform text NOT NULL,handle text NOT NULL,verified boolean NOT NULL,confidence real NOT NULL,source text,first_seen timestamptz NOT NULL,last_seen timestamptz NOT NULL,evidence_message_ids jsonb,extraction_evidence jsonb,CONSTRAINT unique_entity_identity UNIQUE(entity_id,platform,handle,agent_id))`,
        );
        const { runtime, service, message } = await setup(
          Object.assign(
            SQLiteDatabaseAdapter.create(
              ":memory:",
              sqliteTestAgentId("BackgroundMemoryTest"),
            ),
            { db: drizzle(client) },
          ),
        );
        const identities = new RelationshipsService(runtime);
        const getService = runtime.getService.bind(runtime);
        vi.spyOn(runtime, "getService").mockImplementation((name) =>
          name === "relationships" ? (identities as never) : getService(name),
        );
        runtime.registerEvaluator(identityEvaluator);
        message.content.text = "My GitHub handle is example.";
        await runtime.upsertMemory(message, "messages");
        const model = vi.fn(async () =>
          JSON.stringify({
            identities: {
              identities: [
                {
                  entityId: message.entityId,
                  platform: "github",
                  handle: "example",
                  confidence: 0.9,
                  sourceMessageId: message.id,
                },
              ],
            },
          }),
        );
        runtime.useModel = model as AgentRuntime["useModel"];
        const options = { phase: "post_turn" as const, didRespond: true };
        expect((await service.run(message, state, options)).errors).toEqual([]);
        expect(
          await identities.getEntityIdentities(message.entityId),
        ).toHaveLength(1);
        const next = {
          ...message,
          id: stringToUuid(`identity-${mutation}`),
          createdAt: 20,
          content: { text: "Thanks." },
        };
        await runtime.upsertMemory(next, "messages");
        if (!message.id) throw new Error("Expected source ID");
        if (mutation === "edit")
          await runtime.updateMemory({
            id: message.id,
            content: { text: "Correction: my GitHub handle is replacement." },
          });
        else await runtime.deleteMemory(message.id);
        model.mockImplementation(async () =>
          JSON.stringify({
            identities: {
              identities:
                mutation === "edit"
                  ? [
                      {
                        entityId: message.entityId,
                        platform: "github",
                        handle: "replacement",
                        confidence: 0.8,
                        sourceMessageId: message.id,
                      },
                    ]
                  : [],
            },
          }),
        );
        const result = await service.run(next, state, options);
        expect(result.errors).toEqual([]);
        expect(result.processedEvaluators).toContain("identities");
        expect(
          (await identities.getEntityIdentities(message.entityId)).map(
            (row) => row.handle,
          ),
        ).toEqual(mutation === "edit" ? ["replacement"] : []);
        const archived = (
          await client.query(
            "SELECT extraction_evidence FROM entity_identities WHERE handle = 'example'",
          )
        ).rows;
        expect(archived[0].extraction_evidence).toMatchObject({
          active: false,
        });
        const calls = model.mock.calls.length;
        expect((await service.run(next, state, options)).errors).toEqual([]);
        expect(model).toHaveBeenCalledTimes(calls);
      } finally {
        await client.close();
      }
    },
  );

  it.each(["edit", "delete"])(
    "reconciles success reflections after source %s before consuming new evidence",
    async (mutation) => {
      const { runtime, service, message } = await setup();
      runtime.registerEvaluator(successEvaluator);
      runtime.useModel = vi.fn(async () =>
        JSON.stringify({ success: { completed: true, reason: "Answered." } }),
      ) as AgentRuntime["useModel"];
      const options = { phase: "post_turn" as const, didRespond: true };
      expect((await service.run(message, state, options)).errors).toEqual([]);
      const [old] = await runtime.getMemories({
        tableName: "memories",
        roomId: message.roomId,
        unique: false,
      });
      if (!old?.id || !message.id) throw new Error("Missing stored evidence");
      const next = {
        ...message,
        id: stringToUuid(`success-reconcile-${mutation}`),
        createdAt: 20,
        content: { text: "hi" },
      };
      await runtime.upsertMemory(next, "messages");
      if (mutation === "edit")
        await runtime.updateMemory({
          id: message.id,
          content: { text: "Correction: I live in Paris." },
        });
      else await runtime.deleteMemory(message.id);
      const result = await service.run(next, state, options);
      expect(result.errors).toEqual([]);
      expect(result.processedEvaluators).toContain("success");
      const retired = await runtime.getMemoryById(old.id);
      expect(retired && isActiveMemoryEvidence(retired)).toBe(false);
      expect((await service.run(next, state, options)).errors).toEqual([]);
      const current = await runtime.getMemoryById(message.id);
      if (mutation === "edit")
        expect(current?.content.text).toBe("Correction: I live in Paris.");
      else expect(current).toBeNull();
    },
  );

  it("keeps scheduler backoff when delivery re-enqueues a rate-limited memory job", async () => {
    const { runtime, service, message } = await setup();
    if (!message.id) throw new Error("Persisted source identity required");
    const process = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(process));
    // Same provider failure recorded in the real cold-review experiment. The
    // scheduler, evaluator, journal and task store below are the real services.
    const quota = new Error(
      "Too Many Requests: Tokens per minute limit exceeded - too many tokens processed.",
    );
    let attempts = 0;
    runtime.useModel = vi.fn(async () => {
      if (++attempts <= 2) throw quota;
      return '{"memory":{"ok":true}}';
    }) as AgentRuntime["useModel"];
    let now = Date.now() + 10_000;
    const scheduler = new TaskService(runtime, {
      now: () => now,
      setInterval: () => {
        throw new Error("Test drives public scheduler ticks");
      },
      clearInterval: () => undefined,
    });
    await service.enqueue(message, state, { phase: "post_turn" });
    const initial = await job(runtime);
    await expect(scheduler.executeTaskById(initial.id)).rejects.toThrow();
    now += 2_000;
    await expect(scheduler.executeTaskById(initial.id)).rejects.toThrow();
    const failed = await job(runtime);
    expect(failed.metadata).toMatchObject({
      failureCount: 2,
      updateInterval: 4_000,
    });
    expect(process).not.toHaveBeenCalled();

    // Delivery/restart replay updates receipts without forgiving the quota
    // failure or bringing the next model request forward.
    await service.enqueue(message, state, {
      phase: "post_turn",
      didRespond: true,
    });
    const replayed = await job(runtime);
    expect(replayed.metadata).toMatchObject({
      updateInterval: failed.metadata?.updateInterval,
      baseInterval: failed.metadata?.baseInterval,
      updatedAt: failed.metadata?.updatedAt,
      failureCount: 2,
      lastError: failed.metadata?.lastError,
      didRespond: true,
    });
    await EvaluatorService.start(runtime);
    now += 1_000;
    await scheduler.runDueTasks();
    expect(attempts).toBe(2);
    now += 3_000;
    await scheduler.runDueTasks();
    expect(attempts).toBe(3);
    expect(process).toHaveBeenCalledTimes(1);
    expect(await runtime.getTask(initial.id)).toBeNull();
    expect(await runtime.getMemoryById(message.id)).toMatchObject({
      content: message.content,
    });
  });

  it("parks a credit-exhausted memory job without auto-pausing and extracts after recovery", async () => {
    const { runtime, service, message } = await setup();
    // A one-message page budget gives the job two pages, so recovery must
    // also restore the paced page cadence for the remaining page.
    await runtime.upsertMemory(
      { ...message, id: stringToUuid("credit-outage-earlier"), createdAt: 5 },
      "messages",
    );
    const stored = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      includeEmbedding: false,
    });
    onePageBudget(runtime, stored);
    const process = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(process));
    // One more than the worker's maxFailures: parking must not auto-pause.
    const outages = 6;
    let attempts = 0;
    runtime.useModel = vi.fn(async () => {
      if (++attempts <= outages)
        throw Object.assign(new Error("Payment Required"), {
          statusCode: 402,
        });
      return '{"memory":{"ok":true}}';
    }) as AgentRuntime["useModel"];
    let now = Date.now() + 10_000;
    const scheduler = new TaskService(runtime, {
      now: () => now,
      setInterval: () => {
        throw new Error("Manual ticks only");
      },
      clearInterval: () => undefined,
    });
    await service.enqueue(message, state, { phase: "post_turn" });
    const initial = await job(runtime);
    for (let outage = 1; outage <= outages; outage += 1) {
      await scheduler.runDueTasks();
      expect(attempts).toBe(outage);
      const parked = await job(runtime);
      expect(parked.metadata?.paused).not.toBe(true);
      expect(parked.metadata?.failureCount).toBe(0);
      // The job stays parked for the interval it recorded: a minute in it
      // has not retried, and it retries once that interval has passed.
      now += 60_000;
      await scheduler.runDueTasks();
      expect(attempts).toBe(outage);
      now += Number(parked.metadata?.updateInterval) - 60_000;
    }
    expect(process).not.toHaveBeenCalled();
    await scheduler.runDueTasks();
    expect(attempts).toBe(outages + 1);
    expect(process).toHaveBeenCalledTimes(1);
    expect((await job(runtime)).metadata).toMatchObject({
      failureCount: 0,
      updateInterval: EVIDENCE_PAGE_INTERVAL_MS,
    });
    now += EVIDENCE_PAGE_INTERVAL_MS;
    await scheduler.runDueTasks();
    expect(process).toHaveBeenCalledTimes(2);
    expect(await runtime.getTask(initial.id)).toBeNull();
  });

  it.each(["headers", "cooldown"])(
    "waits for %s retry deadlines across scheduler restart and delivery replay",
    async (kind) => {
      const { runtime, service, message } = await setup();
      const process = vi.fn(async () => undefined);
      runtime.registerEvaluator(evaluator(process));
      let now = Date.now() + 10_000;
      const deadline = now + 60_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      let attempts = 0;
      runtime.useModel = vi.fn(async () => {
        attempts++;
        if (now < deadline)
          throw Object.assign(new Error("Provider rate limited"), {
            statusCode: 429,
            ...(kind === "headers"
              ? { responseHeaders: { "retry-after": "60" } }
              : { retryAfterMs: deadline - now }),
          });
        return '{"memory":{"ok":true}}';
      }) as AgentRuntime["useModel"];
      const createScheduler = () =>
        new TaskService(runtime, {
          now: () => now,
          setInterval: () => {
            throw new Error("Manual ticks only");
          },
          clearInterval: () => undefined,
        });
      try {
        await service.enqueue(message, state, { phase: "post_turn" });
        const initial = await job(runtime);
        await expect(
          createScheduler().executeTaskById(initial.id),
        ).rejects.toThrow();
        expect((await job(runtime)).metadata).toMatchObject({
          failureCount: 1,
          updateInterval: 60_000,
          baseInterval: 1_000,
        });
        now += 31_000;
        await service.enqueue(message, state, {
          phase: "post_turn",
          didRespond: true,
        });
        await EvaluatorService.start(runtime);
        const restarted = createScheduler();
        await restarted.runDueTasks();
        expect(attempts).toBe(1);
        expect(process).not.toHaveBeenCalled();
        now = deadline - 1;
        await restarted.runDueTasks();
        expect(attempts).toBe(1);
        now = deadline;
        await restarted.runDueTasks();
        expect(attempts).toBe(2);
        expect(process).toHaveBeenCalledTimes(1);
        expect(await runtime.getTask(initial.id)).toBeNull();
        if (!message.id) throw new Error("Persisted source identity required");
        expect((await runtime.getMemoryById(message.id))?.content).toEqual(
          message.content,
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("commits staged output while a fresh extraction lane waits for quota", async () => {
    const { runtime, service, message } = await setup();
    let now = Date.now() + 10000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const saved = vi.fn(async () => {
      if (saved.mock.calls.length === 1) throw new Error("Reducer unavailable");
    });
    const fresh = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(saved));
    let calls = 0;
    runtime.useModel = vi.fn(async () => {
      calls++;
      if (calls === 1) return '{"memory":{"ok":true}}';
      if (calls === 2)
        throw Object.assign(new Error("Rate limited"), {
          statusCode: 429,
          responseHeaders: { "retry-after": "60" },
        });
      return '{"other":{"ok":true}}';
    }) as AgentRuntime["useModel"];
    const scheduler = new TaskService(runtime, {
      now: () => now,
      setInterval: () => {
        throw new Error("Manual ticks only");
      },
      clearInterval: () => undefined,
    });
    try {
      await service.enqueue(message, state, { phase: "post_turn" });
      const task = await job(runtime);
      await expect(scheduler.executeTaskById(task.id)).rejects.toThrow();
      runtime.registerEvaluator({ ...evaluator(fresh), name: "other" });
      now += 2000;
      await expect(scheduler.runDueTasks()).rejects.toThrow();
      expect(saved).toHaveBeenCalledTimes(2);
      expect(fresh).not.toHaveBeenCalled();
      expect((await job(runtime)).metadata).toMatchObject({
        failureCount: 2,
        updateInterval: 60000,
      });
      now += 60000;
      await scheduler.runDueTasks();
      expect(calls).toBe(3);
      expect(saved).toHaveBeenCalledTimes(2);
      expect(fresh).toHaveBeenCalledTimes(1);
      expect(await runtime.getTask(task.id)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("queues index-only post-turn work that runs history retention and no memory extraction", async () => {
    const { runtime, service, message } = await setup();
    await runtime.registerPlugin(createAdvancedMemoryPlugin());
    const extract = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(extract));
    const legacy = vi.fn(async () => false);
    runtime.registerEvaluator({
      name: "legacy",
      description: "test",
      schema: { type: "object", properties: {} },
      shouldRun: legacy,
      prompt: () => "",
    });
    const source: Memory = {
      ...message,
      id: stringToUuid("index-only-source"),
      createdAt: 20,
      content: { text: "capital of latvia", channelType: ChannelType.GROUP },
    };
    await runtime.upsertMemory(source, "messages");
    const prompts: string[] = [];
    runtime.useModel = vi.fn(async (_type, params) => {
      const prompt = retentionPrompt(params);
      prompts.push(prompt);
      return retentionAnswer(prompt, ["h1"]);
    }) as AgentRuntime["useModel"];
    const indexOnly = {
      phase: "post_turn",
      semanticSignal: false,
      contextIndexOnly: true,
    } as const;
    await service.enqueue(source, state, indexOnly);
    expect(legacy).not.toHaveBeenCalled();
    const task = await job(runtime);
    expect(task.metadata).toMatchObject({
      contextIndexOnly: true,
      semanticSignal: false,
    });
    await execute(runtime, task);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("### historyRetention");
    expect(prompts[0]).not.toContain("### memory");
    expect(extract).not.toHaveBeenCalled();
    expect(
      await getEvaluatorProgressState(runtime, source, "historyRetention"),
    ).toMatchObject({ reviewedCount: 2 });
    // The extraction lane's journal still holds both originals for the next
    // semantic turn; index-only work consumed none of its evidence.
    const rows = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      orderDirection: "asc",
    });
    expect(
      (await prepareEvaluatorProgress(runtime, source, ["memory"], rows))
        .get("memory")
        ?.messages.map((row) => row.id),
    ).toEqual([message.id, source.id]);
    // Coalescing never narrows pending extraction to the index lane, and a
    // later full request widens an index-only job.
    const pendingJob = async (id: string) =>
      (await runtime.getTasksByName("POST_TURN_MEMORY")).find(
        (row) => row.metadata?.messageId === id,
      )?.metadata;
    for (const [name, order] of [
      ["full-first", [{ phase: "post_turn" } as const, indexOnly]],
      ["index-first", [indexOnly, { phase: "post_turn" } as const]],
    ] as const) {
      const next = { ...source, id: stringToUuid(`coalesce-${name}`) };
      await runtime.upsertMemory(next, "messages");
      for (const options of order) await service.enqueue(next, state, options);
      expect(await pendingJob(String(next.id))).toMatchObject({
        contextIndexOnly: false,
        semanticSignal: true,
      });
    }
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it("re-reviews a small batch at once when a rename leaves the stored checkpoint stale", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    await runtime.upsertMemory(
      {
        ...message,
        id: stringToUuid("rename-reply"),
        entityId: runtime.agentId,
        createdAt: 11,
        content: { text: "Noted: Berlin." },
      },
      "messages",
    );
    runtime.useModel = vi.fn(async (_type, params) =>
      retentionAnswer(retentionPrompt(params), ["h1"]),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await drain(runtime);
    const before = await getEvaluatorProgressState(
      runtime,
      message,
      historyRetentionEvaluator.name,
    );
    expect(before).toMatchObject({ reviewedCount: 2 });
    const next: Memory = {
      ...message,
      id: stringToUuid("rename-next"),
      createdAt: 12,
      content: { ...message.content, text: "capital of bhutan" },
    };
    await runtime.upsertMemory(next, "messages");
    const rows = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      orderDirection: "asc",
    });
    const pending = (
      await prepareEvaluatorProgress(
        runtime,
        next,
        [historyRetentionEvaluator.name],
        rows,
      )
    ).get(historyRetentionEvaluator.name);
    if (!pending) throw new Error("Pending retention evidence is missing");
    expect(pending.messages.map((row) => row.id)).toEqual([next.id]);
    const context = {
      runtime,
      message: next,
      state,
      options: { extraction: pending },
    };
    // A bound checkpoint whose unreviewed tail fits the continuity floor
    // keeps accumulating evidence.
    expect(await historyRetentionEvaluator.shouldRun(context)).toBe(false);
    runtime.character.name = "Renamed Agent";
    const scope = await retentionScope(runtime, next);
    const renamed = historyRetentionContext(runtime, next, rows);
    // No silent omission meanwhile: the foreground keeps every original.
    expect(visibleHistoryEventIds(renamed, scope, before)).toBeNull();
    expect(await historyRetentionEvaluator.shouldRun(context)).toBe(true);
    await service.enqueue(next, state, {
      phase: "post_turn",
      semanticSignal: false,
      contextIndexOnly: true,
    });
    await drain(runtime);
    const after = await getEvaluatorProgressState(
      runtime,
      next,
      historyRetentionEvaluator.name,
    );
    expect(after).toMatchObject({ reviewedCount: 3 });
    expect(validateHistoryRetention(renamed, scope, after)).toEqual(after);
    expect(runtime.useModel).toHaveBeenCalledTimes(2);
  });

  describe("a backlog longer than one review window", () => {
    async function backlogRoom() {
      const { runtime, service, message } = await setup();
      // One evidence page per job keeps the window arithmetic exact.
      unboundedPages(runtime);
      runtime.registerEvaluator(historyRetentionEvaluator);
      const extract = vi.fn(async () => undefined);
      runtime.registerEvaluator(evaluator(extract));
      const backlog = HISTORY_RETENTION_REVIEW_WINDOW + 30;
      for (let i = 0; i < backlog; i++)
        await runtime.upsertMemory(
          {
            ...message,
            id: stringToUuid(`window-backlog-${i}`),
            entityId: i % 2 ? runtime.agentId : message.entityId,
            createdAt: 100 + i,
            content: {
              text: `backlog line ${i}.`,
              channelType: ChannelType.GROUP,
            },
          },
          "messages",
        );
      const prompts: string[] = [];
      const schemas: unknown[] = [];
      runtime.useModel = vi.fn(async (_type, params) => {
        const prompt = retentionPrompt(params);
        prompts.push(prompt);
        schemas.push((params as { responseSchema?: unknown }).responseSchema);
        return laneAnswer(prompt);
      }) as AgentRuntime["useModel"];
      return { runtime, service, message, extract, backlog, prompts, schemas };
    }
    /** The room after its first full job, whose review a rename then left stale. */
    async function staleRoom() {
      const room = await backlogRoom();
      await room.service.enqueue(room.message, state, { phase: "post_turn" });
      await drain(room.runtime);
      // A stored review bound to the agent's former name over an acknowledged backlog.
      room.runtime.character.name = "Renamed Agent";
      return room;
    }
    /** The room's sources and stored review as the foreground reads them for `turn`. */
    async function observe(runtime: AgentRuntime, turn: Memory) {
      const rows = await runtime.getMemories({
        tableName: "messages",
        roomId: turn.roomId,
        unique: false,
      });
      const context = historyRetentionContext(runtime, turn, rows);
      const scope = await retentionScope(runtime, turn);
      const checkpoint = await getEvaluatorProgressState(
        runtime,
        turn,
        historyRetentionEvaluator.name,
      );
      return {
        context,
        scope,
        checkpoint,
        sources: completionContextSources(context).sources,
      };
    }

    it("reviews one window in the room's first full job and ends its continuation at once", async () => {
      const { runtime, service, message, extract } = await backlogRoom();
      // A full job whose trigger is the room's first turn reviews one window
      // and its journals acknowledge the whole room. The continuation round is
      // index-only and ends at once: nothing before that trigger is unreviewed.
      await service.enqueue(message, state, { phase: "post_turn" });
      const backfill = await job(runtime);
      expect(await execute(runtime, backfill)).toEqual({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      });
      expect((await runtime.getTask(backfill.id))?.metadata).toMatchObject({
        contextIndexContinuation: true,
        contextIndexOnly: true,
      });
      expect(await drain(runtime)).toEqual([{ preserveTask: true }]);
      expect(extract).toHaveBeenCalledOnce();
      expect(runtime.useModel).toHaveBeenCalledOnce();
      expect(
        await getEvaluatorProgressState(
          runtime,
          message,
          historyRetentionEvaluator.name,
        ),
      ).toMatchObject({ reviewedCount: HISTORY_RETENTION_REVIEW_WINDOW });
    });

    it("rebuilds the first window on a plain turn and keeps its job for a paced round", async () => {
      const { runtime, service, message, backlog } = await staleRoom();
      // The job stays for a paced round instead of waiting for the owner's
      // next turn.
      const plain = await indexOnlyTurn(
        runtime,
        service,
        message,
        1,
        ChannelType.GROUP,
      );
      expect(plain.result).toEqual({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      });
      const first = await observe(runtime, plain.turn);
      expect(first.checkpoint).toMatchObject({
        reviewedCount: HISTORY_RETENTION_REVIEW_WINDOW,
      });
      expect(
        validateHistoryRetention(first.context, first.scope, first.checkpoint),
      ).toEqual(first.checkpoint);
      const visible = visibleHistoryEventIds(
        first.context,
        first.scope,
        first.checkpoint,
      );
      // Only deferred originals inside the reviewed window are omitted; the
      // retained source and every unreviewed original stay inline.
      expect(
        first.sources
          .map((source, i) => (visible?.has(source.event.id) ? -1 : i))
          .filter((i) => i >= 0),
      ).toEqual(
        Array.from(
          { length: HISTORY_RETENTION_REVIEW_WINDOW - 1 },
          (_, i) => i + 1,
        ),
      );
      const input = renderMessageHandlerModelInput(runtime, first.context, [], {
        directMessage: true,
        nativeTools: true,
        history: projectReviewedHistory(
          first.context,
          first.scope,
          first.checkpoint,
        ),
      });
      const text = JSON.stringify(input.messages);
      expect(text).toContain("history:all");
      expect(text).toContain(`user: ${message.content.text}`);
      expect(text).not.toContain("backlog line 0.");
      expect(text).toContain(`backlog line ${backlog - 1}.`);
    });

    it("reviews acknowledged history through its trigger turn in an index-only round", async () => {
      const { runtime, service, message, prompts, schemas } = await staleRoom();
      const plain = await indexOnlyTurn(
        runtime,
        service,
        message,
        1,
        ChannelType.GROUP,
      );
      // The continuation round has no new evidence. It runs only the index
      // lane and offers no restoration cursor because no evidence record is
      // visible.
      expect(await execute(runtime, await job(runtime))).toEqual({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      });
      expect(prompts.at(-1)).toContain("### historyRetention");
      expect(prompts.at(-1)).not.toContain("### memory");
      expect(prompts.at(-1)).not.toContain("restoreContextBefore");
      expect(schemas.at(-1)).toMatchObject({
        properties: { historyRetention: expect.any(Object) },
      });
      expect(
        (schemas.at(-1) as { properties: object }).properties,
      ).not.toHaveProperty("restoreContextBefore");
      const second = await observe(runtime, plain.turn);
      expect(second.checkpoint).toMatchObject({
        reviewedCount: second.sources.length,
      });
    });

    it("finishes once caught up through the trigger turn and batches small tails again", async () => {
      const { runtime, service, message, extract } = await staleRoom();
      const plain = await indexOnlyTurn(
        runtime,
        service,
        message,
        1,
        ChannelType.GROUP,
      );
      await execute(runtime, await job(runtime));
      const second = await observe(runtime, plain.turn);
      // Caught up through the trigger: the next round declines and finishes.
      expect(await execute(runtime, await job(runtime))).toEqual({
        preserveTask: true,
      });
      expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toEqual([]);
      expect(extract).toHaveBeenCalledOnce();
      const settled = visibleHistoryEventIds(
        second.context,
        second.scope,
        second.checkpoint,
      );
      expect(settled).toEqual(
        new Set([
          second.sources[0].event.id,
          ...second.sources
            .slice(-HISTORY_CONTINUITY_SOURCE_COUNT)
            .map((source) => source.event.id),
        ]),
      );
      expect(runtime.useModel).toHaveBeenCalledTimes(3);
      // Once bound with a short tail, small batches accumulate again and their
      // jobs finish without a continuation round.
      const next = await indexOnlyTurn(
        runtime,
        service,
        message,
        2,
        ChannelType.GROUP,
      );
      expect(next.result).toEqual({ preserveTask: true });
      expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toEqual([]);
      expect((await observe(runtime, next.turn)).checkpoint).toEqual(
        second.checkpoint,
      );
      expect(runtime.useModel).toHaveBeenCalledTimes(3);
    });
  });

  it("caps paced index continuation per room owner until the index catches up", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    runtime.useModel = vi.fn(async (_type, params) =>
      retentionAnswer(retentionPrompt(params), ["h1"]),
    ) as AgentRuntime["useModel"];
    const capped = cappedWarnings(runtime);
    // A checkpoint that never binds again (here: a name change between every
    // round, which re-attributes this earlier agent line) makes every round
    // review and advance. Only the cap ends it.
    await runtime.upsertMemory(
      {
        ...message,
        id: stringToUuid("capped-intro"),
        entityId: runtime.agentId,
        createdAt: 5,
        content: { text: "Hello." },
      },
      "messages",
    );
    let name = 0;
    const rename = () => {
      runtime.character.name = `Agent ${++name}`;
    };
    await service.enqueue(message, state, {
      phase: "post_turn",
      semanticSignal: false,
      contextIndexOnly: true,
    });
    expect(await drain(runtime, rename)).toEqual([
      ...Array.from({ length: CONTEXT_INDEX_CONTINUATION_LIMIT }, () => ({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      })),
      { preserveTask: true },
    ]);
    expect(runtime.useModel).toHaveBeenCalledTimes(
      CONTEXT_INDEX_CONTINUATION_LIMIT + 1,
    );
    expect(capped()).toBe(1);
    const turnAt = (i: number) =>
      indexOnlyTurn(runtime, service, message, i, ChannelType.DM);
    // Exhausted: a later turn still reviews its own window, without another
    // continuation round or a repeated warning.
    expect((await turnAt(1)).result).toEqual({ preserveTask: true });
    expect(runtime.useModel).toHaveBeenCalledTimes(
      CONTEXT_INDEX_CONTINUATION_LIMIT + 2,
    );
    expect(capped()).toBe(1);
    // A bound checkpoint with a short tail declines the next batch: the index
    // caught up, so a later rejection may continue in rounds again.
    expect((await turnAt(2)).result).toEqual({ preserveTask: true });
    expect(runtime.useModel).toHaveBeenCalledTimes(
      CONTEXT_INDEX_CONTINUATION_LIMIT + 2,
    );
    rename();
    const continued = await turnAt(3);
    expect(continued.result).toEqual({
      nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
    });
    // A continuation whose trigger turn was deleted finishes, not fails.
    const continuing = await job(runtime);
    await runtime.deleteMemory(continued.turn.id as NonNullable<Memory["id"]>);
    expect(await execute(runtime, continuing)).toEqual({ preserveTask: true });
    expect(await runtime.getTask(continuing.id)).toBeNull();
  });

  describe("a restoration cursor on an index-only job", () => {
    async function cursorRoom() {
      const { runtime, service, message } = await setup();
      unboundedPages(runtime);
      runtime.registerEvaluator(historyRetentionEvaluator);
      const backlog = HISTORY_RETENTION_REVIEW_WINDOW + 30;
      for (let i = 0; i < backlog; i++)
        await runtime.upsertMemory(
          {
            ...message,
            id: stringToUuid(`cursor-backlog-${i}`),
            entityId: i % 2 ? runtime.agentId : message.entityId,
            createdAt: 100 + i,
            content: { text: `backlog line ${i}.` },
          },
          "messages",
        );
      const trigger: Memory = {
        ...message,
        id: stringToUuid("cursor-trigger"),
        createdAt: 1_000,
        content: { ...message.content, text: "capital of latvia" },
      };
      await runtime.upsertMemory(trigger, "messages");
      const prompts: string[] = [];
      const schemas: unknown[] = [];
      const answer: { cursor?: string } = {};
      runtime.useModel = vi.fn(async (_type, params) => {
        const prompt = retentionPrompt(params);
        prompts.push(prompt);
        schemas.push((params as { responseSchema?: unknown }).responseSchema);
        return JSON.stringify({
          // The JSON-object fallback shape: an unenforced extra cursor beside a
          // complete section.
          ...(answer.cursor ? { restoreContextBefore: answer.cursor } : {}),
          ...JSON.parse(retentionAnswer(prompt, ["h1"])),
        });
      }) as AgentRuntime["useModel"];
      await service.enqueue(trigger, state, {
        phase: "post_turn",
        semanticSignal: false,
        contextIndexOnly: true,
      });
      const reviewed = async () =>
        (
          (await getEvaluatorProgressState(
            runtime,
            trigger,
            historyRetentionEvaluator.name,
          )) as { reviewedCount: number } | undefined
        )?.reviewedCount;
      return { runtime, trigger, backlog, prompts, schemas, answer, reviewed };
    }

    it("rejects an offered cursor that names no visible record", async () => {
      const { runtime, prompts, schemas, answer, reviewed } =
        await cursorRoom();
      const task = await job(runtime);
      answer.cursor = stringToUuid("cursor-not-a-source");
      await expect(execute(runtime, task)).rejects.toMatchObject({
        code: "EVALUATOR_REFERENCE_CURSOR_INVALID",
      });
      // A round with visible evidence offers restoration in the schema and
      // the prompt.
      expect((schemas[0] as { properties: object }).properties).toHaveProperty(
        "restoreContextBefore",
      );
      expect(prompts[0]).toContain("restoreContextBefore");
      expect(await reviewed()).toBeUndefined();
      answer.cursor = undefined;
      expect(await execute(runtime, task)).toEqual({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      });
      expect(await reviewed()).toBe(HISTORY_RETENTION_REVIEW_WINDOW);
    });

    it("ignores a cursor a continuation round did not offer", async () => {
      const { runtime, trigger, backlog, prompts, schemas, answer, reviewed } =
        await cursorRoom();
      const warn = vi.spyOn(runtime.logger, "warn");
      await execute(runtime, await job(runtime));
      // The continuation round has no evidence record to page before. It
      // offers no restoration; a cursor emitted anyway (here a candidate ID
      // the retention section shows) is logged and ignored, and the complete
      // review commits instead of failing the job.
      answer.cursor = String(trigger.id);
      expect(await execute(runtime, await job(runtime))).toEqual({
        nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS,
      });
      expect(prompts.at(-1)).toContain(`original message ${trigger.id}`);
      expect(prompts.at(-1)).not.toContain("restoreContextBefore");
      expect(
        (schemas.at(-1) as { properties: object }).properties,
      ).not.toHaveProperty("restoreContextBefore");
      expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
        expect.objectContaining({
          evaluators: [historyRetentionEvaluator.name],
        }),
      ]);
      expect(await reviewed()).toBe(backlog + 2);
      // Caught up through the trigger: the next round declines and finishes.
      expect(await drain(runtime)).toEqual([{ preserveTask: true }]);
      expect(runtime.useModel).toHaveBeenCalledTimes(2);
    });
  });

  describe("a context index beside a lane that still has pages", () => {
    async function rideAlongRoom() {
      const { runtime, service, message } = await setup();
      // One source per evidence page: every round but the last leaves the
      // memory lane more pages, so the index continues inside its merged calls.
      const pages = CONTEXT_INDEX_CONTINUATION_LIMIT + 2;
      for (let i = 1; i < pages; i++)
        await runtime.upsertMemory(
          {
            ...message,
            id: stringToUuid(`ride-along-${i}`),
            // The last source, the job trigger, is the owner's.
            entityId: (pages - 1 - i) % 2 ? runtime.agentId : message.entityId,
            createdAt: 100 + i,
            content: { ...message.content, text: `ride-along line ${i}.` },
          },
          "messages",
        );
      const stored = await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
        includeEmbedding: false,
        orderDirection: "asc",
      });
      expect(stored).toHaveLength(pages);
      onePageBudget(runtime, stored);
      runtime.registerEvaluator(historyRetentionEvaluator);
      const observed: unknown[] = [];
      const memory = evaluator();
      memory.processors = [
        {
          process: async ({ options }) => {
            observed.push(
              ...(options.extraction?.messages ?? []).map((row) => row.id),
            );
            return undefined;
          },
        },
      ];
      runtime.registerEvaluator(memory);
      const capped = cappedWarnings(runtime);
      runtime.useModel = vi.fn(async (_type, params) =>
        laneAnswer(retentionPrompt(params)),
      ) as AgentRuntime["useModel"];
      const trigger = stored.at(-1);
      if (!trigger) throw new Error("Trigger source is missing");
      await service.enqueue(trigger, state, { phase: "post_turn" });
      return { runtime, pages, stored, trigger, observed, capped };
    }

    it("keeps both lanes and the page cadence after the first window", async () => {
      const { runtime } = await rideAlongRoom();
      const task = await job(runtime);
      // The first window commits while the memory lane still has pages.
      expect(await execute(runtime, task)).toEqual({
        nextInterval: EVIDENCE_PAGE_INTERVAL_MS,
      });
      expect((await runtime.getTask(task.id))?.metadata).toMatchObject({
        contextIndexContinuation: true,
        contextIndexOnly: false,
      });
    });

    it("paces one index-only round only after the other lane's last page", async () => {
      const { runtime, pages, stored, trigger, observed, capped } =
        await rideAlongRoom();
      // More ride-along rounds than the paced cap: they spend none of it. Only
      // the last page's commit paces an index-only round, which declines.
      expect(await drain(runtime)).toEqual([
        ...Array.from({ length: pages - 1 }, () => ({
          nextInterval: EVIDENCE_PAGE_INTERVAL_MS,
        })),
        { nextInterval: CONTEXT_INDEX_CONTINUATION_INTERVAL_MS },
        { preserveTask: true },
      ]);
      expect(capped()).toBe(0);
      expect(observed).toEqual(stored.map((row) => row.id));
      expect(
        await getEvaluatorProgressState(
          runtime,
          trigger,
          historyRetentionEvaluator.name,
        ),
      ).toMatchObject({ reviewedCount: pages });
      expect(runtime.useModel).toHaveBeenCalledTimes(pages);
    });
  });

  it.each([
    [ChannelType.DM, true],
    [ChannelType.API, true],
    [ChannelType.SELF, true],
    [ChannelType.GROUP, true],
    [ChannelType.VOICE_DM, true],
    [ChannelType.VOICE_GROUP, true],
    // Stage 1 reads the checkpoint by the trigger's own channel, not its room's.
    [undefined, false],
  ] as const)(
    "indexes supported progressive-context sources: %s",
    async (channelType, enabled) => {
      const { runtime, service, message } = await setup();
      await runtime.registerPlugin(createAdvancedMemoryPlugin());
      const source = {
        ...message,
        content: { ...message.content, channelType },
      };
      await runtime.upsertMemory(source, "messages");
      runtime.useModel = vi.fn(async (_type, params) =>
        retentionAnswer(retentionPrompt(params), ["h1"]),
      ) as AgentRuntime["useModel"];
      if (
        channelType === ChannelType.DM ||
        channelType === ChannelType.VOICE_DM
      ) {
        vi.spyOn(runtime, "getServiceLoadPromise").mockResolvedValue(service);
        await runPostTurnEvaluators(runtime, source, state);
      } else {
        await service.enqueue(source, state, { phase: "post_turn" });
      }
      await execute(runtime, await job(runtime));
      expect(runtime.useModel).toHaveBeenCalledTimes(enabled ? 1 : 0);
      if (enabled) {
        expect(
          await getEvaluatorProgressState(runtime, source, "historyRetention"),
        ).toMatchObject({ reviewedCount: 1 });
      }
      if (!source.id) throw new Error("Persisted source ID required");
      expect(await runtime.getMemoryById(source.id)).toMatchObject(source);
    },
  );

  it("registers history review through advanced memory and produces a worker checkpoint matching foreground context", async () => {
    const { runtime, service, message } = await setup();
    const proposal: Memory = {
      ...message,
      id: stringToUuid("retention-proposal"),
      createdAt: 11,
      entityId: runtime.agentId,
      content: { text: "I will preview Safety fixture notes before saving." },
    };
    const assent: Memory = {
      ...message,
      id: stringToUuid("retention-assent"),
      createdAt: 12,
      content: {
        ...message.content,
        text: "Yes. Keep that rule for this conversation.",
      },
    };
    await runtime.upsertMemory(proposal, "messages");
    await runtime.upsertMemory(assent, "messages");
    await runtime.registerPlugin(createAdvancedMemoryPlugin());
    const prompts: string[] = [];
    runtime.useModel = vi.fn(async (_type, params) => {
      const prompt = retentionPrompt(params);
      prompts.push(prompt);
      return retentionAnswer(prompt, ["h2", "h3"]);
    }) as AgentRuntime["useModel"];
    await service.enqueue(assent, state, { phase: "post_turn" });
    await drain(runtime);
    const first = await getEvaluatorProgressState(
      runtime,
      assent,
      historyRetentionEvaluator.name,
    );
    expect(first).toMatchObject({
      reviewedCount: 3,
      retainedEventIds: [`history:${proposal.id}`, `history:${assent.id}`],
    });
    const greeting: Memory = {
      ...message,
      id: stringToUuid("retention-hi"),
      createdAt: 13,
      content: { ...message.content, text: "hello from retention fixture" },
    };
    const reply: Memory = {
      ...message,
      id: stringToUuid("retention-hey"),
      createdAt: 14,
      entityId: runtime.agentId,
      content: { text: "Hey from retention fixture." },
    };
    await runtime.upsertMemory(greeting, "messages");
    await runtime.upsertMemory(reply, "messages");
    await service.enqueue(greeting, state, {
      phase: "post_turn",
      responses: [reply],
      semanticSignal: false,
    });
    await execute(runtime, await job(runtime));
    const checkpoint = await getEvaluatorProgressState(
      runtime,
      greeting,
      historyRetentionEvaluator.name,
    );
    const rows = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
    });
    const next: Memory = {
      ...message,
      id: stringToUuid("retention-next"),
      createdAt: 15,
      content: { text: "Open Notes." },
    };
    const foreground = await createV5MessageContextObject({
      runtime,
      message: next,
      includeTools: false,
      state: {
        values: {},
        text: "",
        data: {
          providers: { RECENT_MESSAGES: { data: { recentMessages: rows } } },
        },
      },
    });
    const scope = await retentionScope(runtime, greeting);
    expect(validateHistoryRetention(foreground, scope, checkpoint)).toEqual(
      checkpoint,
    );
    expect(checkpoint).toEqual(first);
    // All five originals remain inside the recent-ten continuity window,
    // independently of the background review's retained-source judgment.
    expect(visibleHistoryEventIds(foreground, scope, checkpoint)).toEqual(
      new Set([
        `history:${message.id}`,
        `history:${proposal.id}`,
        `history:${assent.id}`,
        `history:${greeting.id}`,
        `history:${reply.id}`,
      ]),
    );
    expect(prompts).toHaveLength(1);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    const pending = (
      await prepareEvaluatorProgress(
        runtime,
        greeting,
        [historyRetentionEvaluator.name],
        [...rows].sort(
          (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0),
        ),
      )
    ).get(historyRetentionEvaluator.name);
    expect(pending?.messages.map((row) => row.id)).toEqual([
      greeting.id,
      reply.id,
    ]);
    if (!pending || !greeting.id || !reply.id)
      throw new Error(
        "Pending retention evidence or source identity is missing",
      );
    const context = {
      runtime,
      message: greeting,
      state,
      options: { extraction: pending },
    };
    expect(await historyRetentionEvaluator.shouldRun(context)).toBe(false);
    // A byte-limited page must progress even below the cadence threshold;
    // otherwise older pending evidence can prevent ever reaching that threshold.
    for (const change of [
      { remainingSourceCount: 1 },
      { isBackfill: true },
      { changedMessageIds: [greeting.id] },
      { removedMessageIds: [reply.id] },
    ]) {
      expect(
        await historyRetentionEvaluator.shouldRun({
          ...context,
          options: { extraction: { ...pending, ...change } },
        }),
      ).toBe(true);
    }
    expect(
      await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
      }),
    ).toEqual(rows);
  });

  it("batches append-only retention without consuming evidence or delaying other evaluators", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    const prompts: string[] = [];
    runtime.useModel = vi.fn(async (_type, params) => {
      const prompt = retentionPrompt(params);
      prompts.push(prompt);
      const output = prompt.includes("### historyRetention")
        ? JSON.parse(retentionAnswer(prompt, ["h1"]))
        : {};
      return JSON.stringify({ ...output, memory: { ok: true } });
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await drain(runtime);
    const initial = await getEvaluatorProgressState(
      runtime,
      message,
      historyRetentionEvaluator.name,
    );
    const other = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(other));
    for (let i = 1; i <= HISTORY_CONTINUITY_SOURCE_COUNT; i++) {
      const next = {
        ...message,
        id: stringToUuid(`cadence-${i}`),
        createdAt: 20 + i,
        content: {
          ...message.content,
          text: `New original ${i}: keep its exact body.`,
        },
      };
      await runtime.upsertMemory(next, "messages");
      await service.enqueue(next, state, { phase: "post_turn" });
      await drain(runtime);
      const cp = await getEvaluatorProgressState(
        runtime,
        next,
        historyRetentionEvaluator.name,
      );
      if (i < HISTORY_CONTINUITY_SOURCE_COUNT) {
        expect(cp).toEqual(initial);
        expect(prompts.at(-1)).not.toContain("### historyRetention");
      } else
        expect(cp).toMatchObject({
          reviewedCount: HISTORY_CONTINUITY_SOURCE_COUNT + 1,
        });
      const rows = await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
      });
      const visible = visibleHistoryEventIds(
        historyRetentionContext(runtime, next, rows),
        await retentionScope(runtime, next),
        cp,
      );
      for (const row of rows)
        expect(visible?.has(`history:${row.id}`)).toBe(true);
      expect(await runtime.getMemoryById(next.id)).toMatchObject({
        content: next.content,
      });
    }
    expect(other).toHaveBeenCalledTimes(HISTORY_CONTINUITY_SOURCE_COUNT);
    expect(
      prompts.filter((p) => p.includes("### historyRetention")),
    ).toHaveLength(2);
  });

  it("keeps a persisted linked reply when the reviewer defers its outcome", async () => {
    const { runtime, service, message } = await setup();
    const reply: Memory = {
      ...message,
      id: stringToUuid("linked-retention-outcome"),
      entityId: runtime.agentId,
      createdAt: 20,
      content: {
        text: "The requested note is already saved.",
        inReplyTo: message.id,
      },
    };
    const next: Memory = {
      ...message,
      id: stringToUuid("linked-retention-next"),
      createdAt: 30,
      content: { ...message.content, text: "hi" },
    };
    await runtime.upsertMemory(reply, "messages");
    await runtime.upsertMemory(next, "messages");
    runtime.registerEvaluator(historyRetentionEvaluator);
    runtime.useModel = vi.fn(async (_type, params) =>
      retentionAnswer(retentionPrompt(params), ["h1"]),
    ) as AgentRuntime["useModel"];
    await service.enqueue(next, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    const cp = await getEvaluatorProgressState(
      runtime,
      next,
      historyRetentionEvaluator.name,
    );
    expect(cp).toMatchObject({
      reviewedCount: 3,
      retainedEventIds: [`history:${message.id}`, `history:${reply.id}`],
    });
    const rows = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
    });
    expect(
      validateHistoryRetention(
        historyRetentionContext(runtime, next, rows),
        await retentionScope(runtime, next),
        cp,
      ),
    ).toEqual(cp);
  });

  it.each(["edit", "delete"])(
    "invalidates retention and re-reviews complete originals after source %s",
    async (change) => {
      const { runtime, service, message } = await setup();
      const next: Memory = {
        ...message,
        id: stringToUuid(`retention-change-${change}`),
        createdAt: 20,
        content: { ...message.content, text: "I prefer exact quotations." },
      };
      await runtime.upsertMemory(next, "messages");
      runtime.registerEvaluator(historyRetentionEvaluator);
      runtime.useModel = vi.fn(async (_type, params) =>
        retentionAnswer(retentionPrompt(params), ["h1"]),
      ) as AgentRuntime["useModel"];
      await service.enqueue(next, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      expect(
        await getEvaluatorProgressState(
          runtime,
          next,
          historyRetentionEvaluator.name,
        ),
      ).toMatchObject({ reviewedCount: 2 });
      if (!message.id) throw new Error("Missing fixture identity");
      const patch = {
        id: message.id,
        content: { text: "Correction: I live in Lisbon." },
      };
      await service.mutateSourceEvidence(
        [message.id],
        change === "edit" ? [patch] : undefined,
        () =>
          change === "edit"
            ? runtime.updateMemory(patch)
            : runtime.deleteMemory(patch.id),
      );
      expect(
        await getEvaluatorProgressState(
          runtime,
          next,
          historyRetentionEvaluator.name,
        ),
      ).toBeUndefined();
      await execute(runtime, await job(runtime));
      const cp = await getEvaluatorProgressState(
        runtime,
        next,
        historyRetentionEvaluator.name,
      );
      const rows = await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
      });
      expect(
        validateHistoryRetention(
          historyRetentionContext(runtime, next, rows),
          await retentionScope(runtime, next),
          cp,
        ),
      ).toEqual(cp);
      expect(cp).toMatchObject({ reviewedCount: change === "edit" ? 2 : 1 });
      expect(runtime.useModel).toHaveBeenCalledTimes(2);
    },
  );

  it("retains a formerly deferred original read through existing background reference pagination", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    runtime.useModel = vi.fn(async (_type, params) =>
      retentionAnswer(retentionPrompt(params), []),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await drain(runtime);
    const next: Memory = {
      ...message,
      id: stringToUuid("retention-reference"),
      createdAt: 20,
      content: {
        ...message.content,
        text: "Keep following that earlier rule.",
      },
    };
    await runtime.upsertMemory(next, "messages");
    // Fill the existing continuity window so this exercises an actual review,
    // rather than the append-only batching gate.
    let latest = next;
    for (let i = 1; i < HISTORY_CONTINUITY_SOURCE_COUNT; i++) {
      latest = {
        ...next,
        id: stringToUuid(`reference-batch-${i}`),
        createdAt: 20 + i,
        content: { ...next.content, text: `Recent exchange ${i}` },
      };
      await runtime.upsertMemory(latest, "messages");
    }
    let read = false;
    runtime.useModel = vi.fn(async (_type, params) => {
      if (!read) {
        read = true;
        return JSON.stringify({ restoreContextBefore: next.id });
      }
      return retentionAnswer(
        retentionPrompt(params),
        ["h2"],
        [String(message.id)],
      );
    }) as AgentRuntime["useModel"];
    await service.enqueue(latest, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    expect(
      await getEvaluatorProgressState(
        runtime,
        next,
        historyRetentionEvaluator.name,
      ),
    ).toMatchObject({
      reviewedCount: HISTORY_CONTINUITY_SOURCE_COUNT + 1,
      retainedEventIds: [`history:${message.id}`, `history:${next.id}`],
    });
    expect(runtime.useModel).toHaveBeenCalledTimes(2);
  });

  it.each(["incomplete", "unknown-reference"])(
    "keeps invalid retention %s pending without hiding originals",
    async (invalid) => {
      const { runtime, service, message } = await setup();
      runtime.registerEvaluator(historyRetentionEvaluator);
      runtime.useModel = vi.fn(async (_type, params) => {
        const output = JSON.parse(
          retentionAnswer(retentionPrompt(params), ["h1"]),
        );
        if (invalid === "incomplete") output.historyRetention.complete = false;
        if (invalid === "unknown-reference")
          output.historyRetention.referenceMessageIds = [String(message.id)];
        return JSON.stringify(output);
      }) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      await expect(execute(runtime, await job(runtime))).rejects.toThrow(
        "Background memory remains pending",
      );
      expect(
        await getEvaluatorProgressState(
          runtime,
          message,
          historyRetentionEvaluator.name,
        ),
      ).toBeUndefined();
      if (!message.id) throw new Error("Fixture source has no ID");
      expect(await runtime.getMemoryById(message.id)).toMatchObject({
        content: message.content,
      });
      expect(runtime.useModel).toHaveBeenCalledOnce();
    },
  );

  it("commits a review that omits a source and keeps that source visible", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    runtime.useModel = vi.fn(async (_type, params) => {
      // The reviewer answers with h1 in no classification at all.
      const output = JSON.parse(
        retentionAnswer(retentionPrompt(params), ["h1"]),
      );
      output.historyRetention.retainSourceIds = [];
      return JSON.stringify(output);
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    if (!message.id) throw new Error("Fixture source has no ID");
    expect(
      await getEvaluatorProgressState(
        runtime,
        message,
        historyRetentionEvaluator.name,
      ),
    ).toMatchObject({
      reviewedCount: 1,
      retainedEventIds: [`history:${message.id}`],
    });
    expect(await runtime.getMemoryById(message.id)).toMatchObject({
      content: message.content,
    });
    expect(runtime.useModel).toHaveBeenCalledOnce();
  });
  it("rejects a retention decision if original source bytes change during background inference", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(historyRetentionEvaluator);
    const started = deferred<string>();
    const response = deferred<string>();
    runtime.useModel = vi.fn(async (_type, params) => {
      started.resolve(retentionPrompt(params));
      return response.promise;
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const running = execute(runtime, await job(runtime));
    const prompt = await started.promise;
    if (!message.id) throw new Error("Missing original identity");
    await runtime.adapter.updateMemories([
      { id: message.id, content: { text: "I moved to Lisbon." } },
    ]);
    response.resolve(retentionAnswer(prompt, ["h1"]));
    await expect(running).rejects.toThrow(
      "Memory candidates changed during background inference",
    );
    expect(
      await getEvaluatorProgressState(
        runtime,
        message,
        historyRetentionEvaluator.name,
      ),
    ).toBeUndefined();
    expect(await runtime.getMemoryById(message.id)).toMatchObject({
      content: { text: "I moved to Lisbon." },
    });
  });
  it("commits derived state with progress and replays a failed commit without another model call", async () => {
    const { runtime, service, message } = await setup();
    const entry = evaluator();
    const reduce = vi.fn(({ options }: EvaluatorProcessorContext) => {
      const extraction = options.extraction;
      if (!extraction) throw new Error("Fixture requires incremental evidence");
      return {
        previous: extraction.progressState ?? null,
        sourceIds: extraction.messages.map((source) => String(source.id)),
      };
    });
    entry.progressState = reduce;
    runtime.registerEvaluator(entry);
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({ memory: { ok: true } }),
    ) as AgentRuntime["useModel"];
    const write = runtime.setCache.bind(runtime);
    let failCommit = true;
    vi.spyOn(runtime, "setCache").mockImplementation(async (key, value) => {
      if (
        failCommit &&
        key.startsWith("evaluator-progress:") &&
        value &&
        typeof value === "object" &&
        "progressState" in value &&
        value.progressState &&
        !("pending" in value)
      ) {
        failCommit = false;
        return false;
      }
      return write(key, value);
    });
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    await expect(execute(runtime, task)).rejects.toBeInstanceOf(Error);
    expect(
      await getEvaluatorProgressState(runtime, message, entry.name),
    ).toBeUndefined();
    await execute(runtime, task);
    expect(runtime.useModel).toHaveBeenCalledOnce();
    expect(
      await getEvaluatorProgressState(runtime, message, entry.name),
    ).toEqual({ previous: null, sourceIds: [message.id] });
    expect(reduce).toHaveBeenCalledTimes(2);
    expect(
      await getEvaluatorProgressState(
        runtime,
        { ...message, entityId: runtime.agentId },
        entry.name,
      ),
    ).toBeUndefined();
    const next: Memory = {
      ...message,
      id: stringToUuid("progress-state-followup"),
      createdAt: 20,
      content: { text: "And I like tea." },
    };
    await runtime.upsertMemory(next, "messages");
    await service.enqueue(next, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    expect(
      await getEvaluatorProgressState(runtime, message, entry.name),
    ).toEqual({
      previous: { previous: null, sourceIds: [message.id] },
      sourceIds: [next.id],
    });
  });
  it.each(["edit", "delete"])(
    "retires an accepted preference when its contextual proposal is changed by %s",
    async (change) => {
      const { runtime, service, message } = await setup();
      runtime.registerEvaluator(preferenceEvaluator);
      const proposal: Memory = {
        ...message,
        id: stringToUuid(`accepted-proposal-${change}`),
        entityId: runtime.agentId,
        createdAt: 11,
        content: {
          text: "Show full title and body before saving Safety fixture notes.",
        },
      };
      const assent: Memory = {
        ...message,
        id: stringToUuid(`accepted-assent-${change}`),
        createdAt: 12,
        content: { text: "Yes, keep that rule for future conversations too." },
      };
      await runtime.upsertMemory(proposal, "messages");
      await runtime.upsertMemory(assent, "messages");
      runtime.useModel = vi.fn(async () =>
        JSON.stringify({
          preferences: {
            ops: [
              {
                op: "add_preference_fact",
                scope: "across_conversations",
                claim:
                  "Show full title and body before saving Safety fixture notes in future conversations.",
                keywords: ["notes", "preview"],
                sourceMessageIds: [assent.id],
              },
            ],
          },
        }),
      ) as AgentRuntime["useModel"];
      await service.enqueue(assent, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      const original = (
        await runtime.getMemories({
          tableName: "facts",
          roomId: message.roomId,
        })
      )[0];
      expect(original.metadata?.extractionSourceRevisions).toHaveProperty(
        String(proposal.id),
      );
      expect(original.entityId).toBe(assent.entityId);
      if (!proposal.id) throw new Error("Missing proposal id");
      const patch = {
        id: proposal.id,
        content: { text: "Preview every note, regardless of title." },
      };
      // This focused harness starts the service without booting a runtime.
      // Exercise the same service barrier used by RuntimeDataMutations.
      await service.mutateSourceEvidence(
        [proposal.id],
        change === "edit" ? [patch] : undefined,
        () =>
          change === "edit"
            ? runtime.adapter.updateMemories([patch])
            : runtime.adapter.deleteMemories([
                proposal.id as Memory["entityId"],
              ]),
      );
      const retired = await runtime.getMemoryById(
        String(original.id) as Memory["entityId"],
      );
      expect(retired && isActiveMemoryEvidence(retired)).toBe(false);
      expect(retired?.content).toEqual(original.content);
      expect(await job(runtime)).toMatchObject({
        metadata: { reconciliation: true },
      });
      expect(runtime.useModel).toHaveBeenCalledTimes(1);
      // Reprocessing must include the assent again, not just the edited agent row.
      runtime.useModel = vi.fn(async (_type, params) => {
        expect(JSON.stringify(params)).toContain(assent.content.text);
        return JSON.stringify({ preferences: { ops: [] } });
      }) as AgentRuntime["useModel"];
      await execute(runtime, await job(runtime));
      expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toEqual([]);
      expect(runtime.useModel).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["model", "staged"] as const)(
    "enforces preference scope for %s output without breaking legacy recovery",
    async (source) => {
      const { runtime, service, message } = await setup();
      message.content.text = "I prefer morning check-ins.";
      await runtime.upsertMemory(message, "messages");
      runtime.registerEvaluator(preferenceEvaluator);
      const legacy = {
        ops: [
          {
            op: "add_preference_fact",
            claim: "Prefers morning check-ins",
            sourceMessageIds: [message.id],
          },
        ],
      };
      runtime.useModel = vi.fn(async () =>
        JSON.stringify({ preferences: legacy }),
      ) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      const task = await job(runtime);
      if (source === "staged") {
        // Simulate an output durably validated by the pre-scope contract.
        const snapshots = await prepareEvaluatorProgress(
          runtime,
          message,
          [preferenceEvaluator.name],
          await runtime.getMemories({
            tableName: "messages",
            roomId: message.roomId,
            unique: false,
          }),
        );
        const snapshot = snapshots.get(preferenceEvaluator.name);
        if (!snapshot) throw new Error("Missing extraction snapshot");
        await stageEvaluatorOutput(runtime, snapshot, legacy);
        await EvaluatorService.start(runtime);
        await execute(runtime, task);
        expect(runtime.useModel).not.toHaveBeenCalled();
        expect(await runtime.getTask(task.id)).toBeNull();
        expect(
          (
            await runtime.getMemories({
              tableName: "facts",
              roomId: message.roomId,
            })
          ).map((row) => row.content.text),
        ).toEqual([legacy.ops[0].claim]);
      } else {
        await expect(execute(runtime, task)).rejects.toThrow(
          "Background memory remains pending",
        );
        expect(
          await runtime.getMemories({
            tableName: "facts",
            roomId: message.roomId,
          }),
        ).toEqual([]);
        expect(await runtime.getTask(task.id)).not.toBeNull();
        const snapshots = await prepareEvaluatorProgress(
          runtime,
          message,
          [preferenceEvaluator.name],
          await runtime.getMemories({
            tableName: "messages",
            roomId: message.roomId,
            unique: false,
          }),
        );
        expect(
          snapshots.get(preferenceEvaluator.name)?.pendingOutput,
        ).toBeUndefined();
        expect(runtime.useModel).toHaveBeenCalledOnce();
      }
    },
  );
  it("keeps malformed preference output pending without applying or acknowledging its valid subset", async () => {
    const { runtime, service, message } = await setup();
    if (!message.id) throw new Error("Persisted evidence must have an id");
    runtime.registerEvaluator(preferenceEvaluator);
    const valid = {
      op: "add_preference_fact",
      scope: "across_conversations",
      claim: "Prefers complete note previews before saving",
      keywords: ["notes", "preview"],
      sourceMessageIds: [message.id],
    };
    // Captured live failure shape: add_directive omitted required confidence.
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        preferences: {
          ops: [
            valid,
            {
              op: "add_directive",
              text: "Wait for separate confirmation before saving.",
              sourceMessageIds: [message.id],
            },
          ],
        },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    expect(runtime.useModel).not.toHaveBeenCalled();
    const task = await job(runtime);
    await expect(execute(runtime, task)).rejects.toThrow(
      "Background memory remains pending",
    );
    expect(await runtime.getTask(task.id)).not.toBeNull();
    expect(
      await runtime.getMemories({ tableName: "facts", roomId: message.roomId }),
    ).toEqual([]);

    // A later valid worker attempt must still receive the original evidence.
    runtime.useModel = vi.fn(async (_type, params) => {
      expect(JSON.stringify(params)).toContain(message.content.text);
      return JSON.stringify({ preferences: { ops: [valid] } });
    }) as AgentRuntime["useModel"];
    await execute(runtime, await job(runtime));
    expect(await runtime.getTask(task.id)).toBeNull();
    const facts = await runtime.getMemories({
      tableName: "facts",
      roomId: message.roomId,
    });
    expect(facts.map((fact) => fact.content.text)).toEqual([valid.claim]);
    expect(facts[0].metadata?.extractionSourceRevisions).toHaveProperty(
      message.id,
    );
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, "current_message"] as const)(
    "supplies the complete future trigger and receipts only when their evidence page is selected (legacy scope %s)",
    async (inputScope) => {
      const { runtime, service, message } = await setup();
      const old = {
        ...message,
        id: stringToUuid("earlier-own-statement"),
        createdAt: 0,
        content: {
          text: "Earlier complete owner statement with violet notebook.",
        },
      };
      await runtime.upsertMemory(old, "messages");
      const stored = await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
        includeEmbedding: false,
      });
      onePageBudget(runtime, stored);
      runtime.registerEvaluator({ ...evaluator(), inputScope });
      runtime.useModel = vi.fn(
        async () => '{"memory":{"ok":true}}',
      ) as AgentRuntime["useModel"];
      await service.enqueue(
        message,
        {
          ...state,
          data: {
            actionResults: [{ success: true, text: "FUTURE_TURN_RECEIPT" }],
          },
        },
        { phase: "post_turn" },
      );
      const task = await job(runtime);
      await execute(runtime, task);
      const params = vi.mocked(runtime.useModel).mock.calls[0][1] as {
        messages: Array<{ content: string }>;
      };
      const first = params.messages.map((row) => row.content).join("\n");
      expect(first).toContain(old.content.text);
      expect(first).not.toContain(message.content.text);
      expect(first).not.toContain("FUTURE_TURN_RECEIPT");
      expect(first).toContain("later evidence page");
      await execute(runtime, task);
      const last = vi.mocked(runtime.useModel).mock.calls[1][1] as {
        messages: Array<{ content: string }>;
      };
      expect(last.messages.map((row) => row.content).join("\n")).toContain(
        message.content.text,
      );
      expect(last.messages.map((row) => row.content).join("\n")).toContain(
        "FUTURE_TURN_RECEIPT",
      );
      expect(await runtime.getTask(task.id)).toBeNull();
    },
  );

  it("keeps diverged full pages queued when their union exceeds the shared request budget", async () => {
    const { runtime, service, message } = await setup();
    const observed: Record<string, string[]> = { lead: [], lag: [] };
    const lane = (name: string) => ({
      ...evaluator(),
      name,
      processors: [
        {
          process: async ({
            options,
          }: Parameters<
            NonNullable<RegisteredEvaluator["processors"]>[number]["process"]
          >[0]) => {
            observed[name].push(
              ...(options.extraction?.messages ?? []).map((row) =>
                String(row.id),
              ),
            );
            return undefined;
          },
        },
      ],
    });
    runtime.registerEvaluator(lane("lead"));
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({ lead: { ok: true }, lag: { ok: true } }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    const next = {
      ...message,
      id: stringToUuid("bounded-union-next"),
      createdAt: 20,
      content: { text: "The complete next source, with its detail intact." },
    };
    await runtime.upsertMemory(next, "messages");
    const stored = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      includeEmbedding: false,
    });
    onePageBudget(runtime, stored);
    runtime.registerEvaluator(lane("lag"));
    await service.enqueue(next, state, { phase: "post_turn" });
    const task = await job(runtime);
    await execute(runtime, task);
    expect(await runtime.getTask(task.id)).not.toBeNull();
    for (let i = 0; i < 3 && (await runtime.getTask(task.id)); i++)
      await execute(runtime, task);
    expect(observed).toEqual({
      lead: [message.id, next.id],
      lag: [message.id, next.id],
    });
    expect(await runtime.getTask(task.id)).toBeNull();
    expect(runtime.useModel).toHaveBeenCalledTimes(3);
  });

  it("shares exact selected ID lists between diverged lanes without losing evidence", async () => {
    const { runtime, service, message } = await setup();
    for (const name of ["leadA", "leadB"])
      runtime.registerEvaluator({ ...evaluator(), name });
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        leadA: { ok: true },
        leadB: { ok: true },
        lag: { ok: true },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    const next = {
      ...message,
      id: stringToUuid("diverged-new-message"),
      createdAt: 20,
      content: { text: "Full second message with a new detail." },
    };
    await runtime.upsertMemory(next, "messages");
    runtime.registerEvaluator({ ...evaluator(), name: "lag" });
    await service.enqueue(next, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    const calls = vi.mocked(runtime.useModel).mock.calls;
    const params = calls.at(-1)?.[1] as {
      messages: Array<{ content: string }>;
    };
    const prompt = params.messages.map((row) => row.content).join("\n");
    expect(prompt).toContain(message.content.text);
    expect(prompt).toContain(next.content.text);
    expect(prompt.match(/evidence-set-1:/g)).toHaveLength(1);
    expect(
      JSON.parse(
        prompt.match(
          /Evaluators (\[[^\n]+\]) below: Incremental evidence contract: process only the exact source IDs in evidence-set-1 defined above\./,
        )?.[1] ?? "null",
      ),
    ).toEqual(["leadA", "leadB"]);
    expect(prompt).not.toContain("evidence-set-2");
    expect(
      JSON.parse(prompt.match(/evidence-set-1: (\[[\s\S]*?\])/)?.[1] ?? "null"),
    ).toEqual([next.id]);
  });

  it("advances other-speaker backfill pages without personal inference, then extracts the target speaker", async () => {
    const { runtime, service, message } = await setup();
    for (let i = 0; i < 2; i++)
      await runtime.upsertMemory(
        {
          ...message,
          id: stringToUuid(`other-speaker-page:${i}`),
          entityId: runtime.agentId,
          createdAt: i,
          content: {
            text: `Complete historical agent record ${i} ${"context ".repeat(20)}`,
          },
        },
        "messages",
      );
    const stored = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      includeEmbedding: false,
    });
    onePageBudget(runtime, stored);
    runtime.registerEvaluator(factMemoryEvaluator);
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        factMemory: {
          ops: [
            {
              op: "add_durable",
              claim: "lives in Berlin",
              category: "identity",
              keywords: ["berlin"],
              structured_fields: { city: "Berlin" },
              sourceMessageIds: [message.id],
            },
          ],
        },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    // Pages resolved without a model call keep the job's base cadence, which
    // is shorter than the spacing after a page that called the model.
    const baseInterval = task.metadata?.baseInterval;
    expect(baseInterval).toBeLessThan(EVIDENCE_PAGE_INTERVAL_MS);
    expect(await execute(runtime, task)).toEqual({
      nextInterval: baseInterval,
    });
    expect(await execute(runtime, task)).toEqual({
      nextInterval: baseInterval,
    });
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(await runtime.getTask(task.id)).not.toBeNull();
    await execute(runtime, task);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(
      await runtime.getMemories({
        tableName: "facts",
        roomId: message.roomId,
        unique: false,
      }),
    ).toHaveLength(1);
    expect(await runtime.getTask(task.id)).toBeNull();
  });

  it("reads a new speaker's group turn once through room-wide lanes and judges only trigger pages", async () => {
    const { runtime, service, message } = await setup();
    const other = stringToUuid("room-lane-other-speaker");
    await runtime.createEntities([
      { id: other, agentId: runtime.agentId, names: ["Other"] },
    ]);
    await runtime.createRoomParticipants([other], message.roomId);
    const record = (id: string, createdAt: number) => ({
      ...message,
      id: stringToUuid(id),
      entityId: other,
      createdAt,
      content: { text: `Group record ${id} ${"context ".repeat(20)}` },
    });
    for (let i = 0; i < 4; i++)
      await runtime.upsertMemory(
        record(`room-lane-history:${i}`, i),
        "messages",
      );
    const stored = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      includeEmbedding: false,
    });
    onePageBudget(runtime, stored);
    runtime.registerEvaluator(relationshipEvaluator);
    runtime.registerEvaluator(successEvaluator);
    const prompts: string[] = [];
    runtime.useModel = vi.fn(async (_type, params) => {
      prompts.push(retentionPrompt(params));
      return JSON.stringify({
        relationships: { relationships: [] },
        success: { completed: true, reason: "Answered." },
      });
    }) as AgentRuntime["useModel"];
    const reflections = async () =>
      (
        await runtime.getMemories({
          tableName: "memories",
          roomId: message.roomId,
          unique: false,
        })
      ).filter((row) => row.content.type === "task_completion_reflection");

    await service.enqueue(message, state, {
      phase: "post_turn",
      didRespond: true,
    });
    await drain(runtime);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("### success");
    expect(await reflections()).toHaveLength(1);

    // Records the room journal has not read page through relationships at the
    // paced cadence; success judges only the page holding its trigger.
    for (let i = 0; i < 2; i++)
      await runtime.upsertMemory(
        record(`room-lane-later:${i}`, 20 + i),
        "messages",
      );
    const next = {
      ...message,
      id: stringToUuid("room-lane-next-turn"),
      createdAt: 30,
      content: { text: "One more thing." },
    };
    await runtime.upsertMemory(next, "messages");
    await service.enqueue(next, state, {
      phase: "post_turn",
      didRespond: true,
    });
    const rounds = await drain(runtime);
    expect(rounds.slice(0, 2)).toEqual([
      { nextInterval: EVIDENCE_PAGE_INTERVAL_MS },
      { nextInterval: EVIDENCE_PAGE_INTERVAL_MS },
    ]);
    expect(prompts).toHaveLength(4);
    expect(prompts.slice(1, 3).every((p) => !p.includes("### success"))).toBe(
      true,
    );
    expect(prompts[3]).toContain("### success");
    expect(await reflections()).toHaveLength(2);
  });

  it("asks for relationships only when the room has a second person", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(relationshipEvaluator);
    runtime.registerEvaluator(identityEvaluator);
    const prompts: string[] = [];
    runtime.useModel = vi.fn(async (_type, params) => {
      prompts.push(retentionPrompt(params));
      return JSON.stringify({
        relationships: { relationships: [] },
        identities: { identities: [] },
      });
    }) as AgentRuntime["useModel"];
    const options = { phase: "post_turn" as const, didRespond: true };
    const alone = await service.run(message, state, options);
    expect(alone.errors).toEqual([]);
    expect(alone.processedEvaluators).toContain("relationships");
    expect(prompts[0]).toContain("### identities");
    expect(prompts[0]).not.toContain("### relationships");

    const friend = stringToUuid("relationships-gate-friend");
    await runtime.createEntities([
      { id: friend, agentId: runtime.agentId, names: ["Friend"] },
    ]);
    await runtime.createRoomParticipants([friend], message.roomId);
    const next = {
      ...message,
      id: stringToUuid("relationships-gate-next"),
      entityId: friend,
      createdAt: 20,
      content: { text: "I work with them." },
    };
    await runtime.upsertMemory(next, "messages");
    expect((await service.run(next, state, options)).errors).toEqual([]);
    expect(prompts[1]).toContain("### relationships");
  });

  it("wakes only speakers with their own journal when a room-wide source changes", async () => {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    const other = stringToUuid("room-lane-ambient-speaker");
    await runtime.createEntities([
      { id: other, agentId: runtime.agentId, names: ["Ambient"] },
    ]);
    await runtime.createRoomParticipants([other], message.roomId);
    const ambient = {
      ...message,
      id: stringToUuid("room-lane-ambient-record"),
      entityId: other,
      createdAt: 1,
      content: { text: "An ambient remark nobody answered." },
    };
    await runtime.upsertMemory(ambient, "messages");
    runtime.registerEvaluator(factMemoryEvaluator);
    runtime.registerEvaluator(successEvaluator);
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        factMemory: { ops: [] },
        success: { completed: true, reason: "Answered." },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await drain(runtime);
    await runtime.updateMemory({
      id: ambient.id,
      content: { text: "An edited ambient remark." },
    });
    const woken = await runtime.getTasksByName("POST_TURN_MEMORY");
    expect(woken.map((task) => task.entityId)).toEqual([message.entityId]);
  });

  it.each([false, true])(
    "uses a deterministic resolver only when its evidence predicate permits it (%s)",
    async (resolve) => {
      const { runtime, service, message } = await setup();
      const item = evaluator();
      item.resolveOutputWhen = () => resolve;
      item.resolveOutput = vi.fn(() => ({ ok: true }));
      runtime.registerEvaluator(item);
      runtime.useModel = vi.fn(
        async () => '{"memory":{"ok":true}}',
      ) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      expect(runtime.useModel).toHaveBeenCalledTimes(resolve ? 0 : 1);
      expect(item.resolveOutput).toHaveBeenCalledTimes(resolve ? 1 : 0);
    },
  );

  it("enqueues once, admits another foreground turn during inference, then commits under room ownership", async () => {
    const { runtime, service, message } = await setup();
    const started = deferred<void>();
    const output = deferred<string>();
    const processor = vi.fn(async () => {
      expect(runtime.roomHandlerQueue.currentLease(turn.roomId)).toBeDefined();
      return undefined;
    });
    runtime.registerEvaluator(evaluator(processor));
    runtime.useModel = vi.fn(async () => {
      expect(
        runtime.roomHandlerQueue.currentLease(turn.roomId),
      ).toBeUndefined();
      started.resolve();
      return output.promise;
    }) as AgentRuntime["useModel"];
    await runtime.roomHandlerQueue.withLease(turn.roomId, async () => {
      await service.enqueue(message, state, { phase: "post_turn" });
      await service.enqueue(message, state, { phase: "post_turn" });
      expect(runtime.useModel).not.toHaveBeenCalled();
    });
    const task = await job(runtime);
    const running = execute(runtime, task);
    await started.promise;
    let admitted = false;
    await runtime.roomHandlerQueue.withLease(turn.roomId, async () => {
      admitted = true;
    });
    expect(admitted).toBe(true);
    expect(processor).not.toHaveBeenCalled();
    output.resolve('{"memory":{"ok":true}}');
    await running;
    expect(processor).toHaveBeenCalledTimes(1);
    expect(await runtime.getTask(task.id)).toBeNull();
  });

  it("reloads the durable job after service recreation without saving private provider state", async () => {
    const { runtime, service, message } = await setup();
    const processor = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(processor));
    await service.enqueue(
      message,
      {
        ...state,
        text: "PRIVATE_PROVIDER_SENTINEL",
        values: { private: "SECRET_SENTINEL" },
        data: {
          actionResults: [
            {
              success: true,
              text: "Authorized read receipt",
              data: { apiKey: "PRIVATE_RECEIPT_SECRET_SENTINEL", count: 4 },
            },
          ],
        },
      },
      { phase: "post_turn" },
    );
    const task = await job(runtime);
    expect(JSON.stringify(task)).not.toContain("SENTINEL");
    await EvaluatorService.start(runtime);
    runtime.useModel = vi.fn(
      async () => '{"memory":{"ok":true}}',
    ) as AgentRuntime["useModel"];
    await execute(runtime, task);
    expect(processor).toHaveBeenCalledTimes(1);
    expect(await runtime.getTask(task.id)).toBeNull();
  });

  it.each(["source", "candidate"])(
    "retains the job and rejects a changed %s before any effect",
    async (changed) => {
      const { runtime, service, message } = await setup();
      const started = deferred<void>();
      const output = deferred<string>();
      const processor = vi.fn(async () => undefined);
      const item = evaluator(processor);
      let candidate = "original";
      item.prepare = async () => ({ candidate });
      runtime.registerEvaluator(item);
      runtime.useModel = vi.fn(async () => {
        started.resolve();
        return output.promise;
      }) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      const task = await job(runtime);
      const running = execute(runtime, task);
      await started.promise;
      await runtime.roomHandlerQueue.withLease(turn.roomId, async () => {
        if (changed === "source")
          await runtime.updateMemory({
            id: turn.id as NonNullable<Memory["id"]>,
            content: { text: "I live in Paris." },
          });
        else candidate = "new";
      });
      output.resolve('{"memory":{"ok":true}}');
      await expect(running).rejects.toBeInstanceOf(Error);
      expect(processor).not.toHaveBeenCalled();
      expect(await runtime.getTask(task.id)).not.toBeNull();
    },
  );

  it("replays durable staged output after a processor failure without another model call", async () => {
    const { runtime, service, message } = await setup();
    let fail = true;
    const processor = vi.fn(async () => {
      if (fail) throw new Error("injected reducer failure");
      return undefined;
    });
    runtime.registerEvaluator(evaluator(processor));
    runtime.useModel = vi.fn(
      async () => '{"memory":{"ok":true}}',
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    await expect(execute(runtime, task)).rejects.toBeInstanceOf(Error);
    fail = false;
    await EvaluatorService.start(runtime);
    await execute(runtime, task);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(processor).toHaveBeenCalledTimes(2);
  });

  it("replays a real fact already written before a checkpoint failure without duplicating or regenerating", async () => {
    const { runtime, service, message } = await setup();
    runtime.registerEvaluator(factMemoryEvaluator);
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        factMemory: {
          ops: [
            {
              op: "add_durable",
              claim: "lives in Berlin",
              category: "identity",
              keywords: ["berlin"],
              structured_fields: { city: "Berlin" },
              sourceMessageIds: [message.id],
            },
          ],
        },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    const original = runtime.setCache.bind(runtime);
    let fail = true;
    vi.spyOn(runtime, "setCache").mockImplementation(async (key, value) => {
      if (
        fail &&
        key.startsWith("evaluator-progress:") &&
        value &&
        typeof value === "object" &&
        !Object.hasOwn(value, "pending")
      ) {
        fail = false;
        return false;
      }
      return original(key, value);
    });
    await expect(execute(runtime, task)).rejects.toBeInstanceOf(Error);
    expect(
      await runtime.getMemories({
        tableName: "facts",
        roomId: turn.roomId,
        unique: false,
      }),
    ).toHaveLength(1);
    await EvaluatorService.start(runtime);
    await execute(runtime, task);
    expect(
      await runtime.getMemories({
        tableName: "facts",
        roomId: turn.roomId,
        unique: false,
      }),
    ).toHaveLength(1);
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
  });

  it("does not run a second memory worker or cross an agent ownership boundary", async () => {
    const { runtime, service, message } = await setup();
    const started = deferred<void>();
    const output = deferred<string>();
    runtime.registerEvaluator(evaluator());
    runtime.useModel = vi.fn(async () => {
      started.resolve();
      return output.promise;
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    await expect(
      execute(runtime, { ...task, agentId: turn.entityId }),
    ).rejects.toMatchObject({ code: "EVALUATOR_JOB_INVALID_SCOPE" });
    const running = execute(runtime, task);
    await started.promise;
    expect(await execute(runtime, task)).toEqual({ preserveTask: true });
    output.resolve('{"memory":{"ok":true}}');
    await running;
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
  });
  it("processes a lossless initial backfill over durable ordered worker invocations", async () => {
    const { runtime, service, message } = await setup();
    const earlier = Array.from({ length: 5 }, (_, i) => ({
      ...message,
      id: stringToUuid(`backfill:${i}`),
      createdAt: i,
      content: { text: `Complete record ${i}\n🍊 ${"source ".repeat(15)}` },
    }));
    for (const source of earlier)
      await runtime.upsertMemory(source, "messages");
    const stored = await runtime.getMemories({
      tableName: "messages",
      roomId: message.roomId,
      unique: false,
      includeEmbedding: false,
      orderDirection: "asc",
    });
    onePageBudget(runtime, stored);
    const observed: Memory[] = [];
    const item = evaluator();
    item.processors = [
      {
        process: async ({ options }) => {
          observed.push(...(options.extraction?.messages ?? []));
          return undefined;
        },
      },
    ];
    runtime.registerEvaluator(item);
    runtime.useModel = vi.fn(
      async () => '{"memory":{"ok":true}}',
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const task = await job(runtime);
    for (let i = 0; i < stored.length; i++) await execute(runtime, task);
    expect(
      observed.map((row) => ({ id: row.id, content: row.content })),
    ).toEqual(
      [...earlier, message].map((row) => ({
        id: row.id,
        content: row.content,
      })),
    );
    expect(await runtime.getTask(task.id)).toBeNull();
    expect(runtime.useModel).toHaveBeenCalledTimes(stored.length);
  });

  it.each([
    { changeReference: false, recoveryCarrier: false },
    { changeReference: true, recoveryCarrier: false },
    { changeReference: false, recoveryCarrier: true },
    { changeReference: true, recoveryCarrier: true },
  ])(
    "restores authored reference evidence before effects (changed=$changeReference, recovery=$recoveryCarrier)",
    async ({ changeReference, recoveryCarrier }) => {
      const { runtime, service, message } = await setup();
      const earlier = {
        ...message,
        id: stringToUuid("prior-detail"),
        createdAt: 1,
        content: {
          text: "The notebook in this story is violet.\nFull reference 🍊",
        },
      };
      await runtime.upsertMemory(earlier, "messages");
      const stored = await runtime.getMemories({
        tableName: "messages",
        roomId: message.roomId,
        unique: false,
        includeEmbedding: false,
        orderDirection: "asc",
      });
      onePageBudget(runtime, stored);
      const transport = { reply: "REFERENCE_RECOVERY_CANARY".repeat(10_000) };
      if (recoveryCarrier)
        await runtime.updateMemory({
          id: earlier.id,
          content: { ...earlier.content, chatIdempotency: transport },
        });
      const processor = vi.fn(async () => undefined);
      runtime.registerEvaluator(evaluator(processor));
      let call = 0;
      runtime.useModel = vi.fn(async (_type, params) => {
        call++;
        if (call === 2)
          return JSON.stringify({
            restoreContextBefore: message.id,
            memory: { ok: false },
          });
        if (call === 3) {
          expect(JSON.stringify(params)).toContain(
            "The notebook in this story is violet.",
          );
          expect(JSON.stringify(params)).toContain("Full reference 🍊");
          expect(JSON.stringify(params)).not.toContain(
            "REFERENCE_RECOVERY_CANARY",
          );
          expect(processor).toHaveBeenCalledTimes(1);
          if (changeReference)
            await runtime.roomHandlerQueue.withLease(
              message.roomId,
              async () => {
                await runtime.updateMemory({
                  id: earlier.id,
                  content: { text: "The notebook is copper." },
                });
              },
            );
        }
        return '{"memory":{"ok":true}}';
      }) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      const task = await job(runtime);
      await execute(runtime, task);
      if (changeReference) {
        await expect(execute(runtime, task)).rejects.toMatchObject({
          code: "EVALUATOR_JOB_PENDING",
          context: {
            errors: [
              {
                evaluatorName: "memory",
                error: expect.stringContaining(
                  "Staged evaluator evidence changed",
                ),
              },
            ],
          },
        });
        expect(processor).toHaveBeenCalledTimes(1);
      } else {
        await execute(runtime, task);
        expect(processor).toHaveBeenCalledTimes(2);
        expect(await runtime.getTask(task.id)).toBeNull();
      }
      expect(runtime.useModel).toHaveBeenCalledTimes(3);
      if (recoveryCarrier && !changeReference)
        expect(
          (await runtime.getMemoryById(earlier.id))?.content.chatIdempotency,
        ).toEqual(transport);
    },
  );
  it.each(["edit", "delete"])(
    "reconciles a %s on the next authoritative scan while preserving explicit and foreign records",
    async (change) => {
      const { runtime, service, message } = await setup();
      runtime.registerEvaluator(factMemoryEvaluator);
      let city = "Berlin";
      runtime.useModel = vi.fn(async () =>
        JSON.stringify({
          factMemory: {
            ops: city
              ? [
                  {
                    op: "add_durable",
                    claim: `lives in ${city}`,
                    category: "identity",
                    keywords: [city.toLowerCase()],
                    structured_fields: { city },
                    sourceMessageIds: [message.id],
                  },
                ]
              : [],
          },
        }),
      ) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      const original = (
        await runtime.getMemories({
          tableName: "facts",
          roomId: message.roomId,
          unique: false,
        })
      )[0];
      const explicit: Memory = {
        ...original,
        id: stringToUuid(`manual:${change}`),
        content: { text: "Owner saved record", source: "MEMORY" },
        metadata: { ...original.metadata, type: "custom", source: "MEMORY" },
      };
      const foreign: Memory = {
        ...original,
        id: stringToUuid(`foreign:${change}`),
        entityId: stringToUuid("other-person"),
        content: { text: "Other person's record" },
      };
      await runtime.upsertMemory(explicit, "facts");
      await runtime.upsertMemory(foreign, "facts");
      let trigger = message;
      if (change === "edit") {
        city = "Paris";
        await runtime.updateMemory({
          id: message.id as NonNullable<Memory["id"]>,
          content: { text: "I live in Paris." },
        });
        trigger = { ...message, content: { text: "I live in Paris." } };
      } else {
        city = "";
        await runtime.deleteMemory(message.id as NonNullable<Memory["id"]>);
        trigger = {
          ...message,
          id: stringToUuid("after-delete"),
          createdAt: 20,
          content: { text: "Continue our conversation." },
        };
        await runtime.upsertMemory(trigger, "messages");
      }
      await service.enqueue(trigger, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      const all = await runtime.getMemories({
        tableName: "facts",
        roomId: message.roomId,
        unique: false,
      });
      const retired = all.find((row) => row.id === original.id);
      expect(retired?.content).toEqual(original.content);
      expect(retired && isActiveMemoryEvidence(retired)).toBe(false);
      expect(all.find((row) => row.id === explicit.id)).toEqual(explicit);
      expect(all.find((row) => row.id === foreign.id)).toEqual(foreign);
      const ownActive = all.filter(
        (row) =>
          row.entityId === message.entityId &&
          row.id !== explicit.id &&
          isActiveMemoryEvidence(row),
      );
      expect(ownActive.map((row) => row.content.text)).toEqual(
        change === "edit" ? ["lives in Paris"] : [],
      );
      expect(runtime.useModel).toHaveBeenCalledTimes(2);
    },
  );

  it("re-examines unchanged surviving support instead of losing a multiply-supported claim", async () => {
    const { runtime, service, message } = await setup();
    const second = {
      ...message,
      id: stringToUuid("independent-support"),
      createdAt: 11,
      content: { text: "Berlin is still my home." },
    };
    await runtime.upsertMemory(second, "messages");
    runtime.registerEvaluator(factMemoryEvaluator);
    let sources = [message.id, second.id];
    runtime.useModel = vi.fn(async () =>
      JSON.stringify({
        factMemory: {
          ops: [
            {
              op: "add_durable",
              claim: "lives in Berlin",
              category: "identity",
              keywords: ["berlin"],
              structured_fields: { city: "Berlin" },
              sourceMessageIds: sources,
            },
          ],
        },
      }),
    ) as AgentRuntime["useModel"];
    await service.enqueue(second, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    await runtime.deleteMemory(message.id as NonNullable<Memory["id"]>);
    sources = [second.id];
    await service.enqueue(second, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    const facts = await runtime.getMemories({
      tableName: "facts",
      roomId: message.roomId,
      unique: false,
    });
    expect(facts).toHaveLength(2);
    expect(facts.filter(isActiveMemoryEvidence)).toHaveLength(1);
    expect(facts.filter(isActiveMemoryEvidence)[0].content.text).toBe(
      "lives in Berlin",
    );
  });

  it("accepts an unchanged entity set reordered by storage during inference", async () => {
    const { runtime, service, message } = await setup();
    const other = stringToUuid("entity-order-peer");
    await runtime.createEntities([
      {
        id: other,
        agentId: runtime.agentId,
        names: ["Peer", "Complete alias"],
      },
    ]);
    await runtime.createRoomParticipants([other], message.roomId);
    const readEntities = runtime.getEntitiesForRoom.bind(runtime);
    let reorder = false;
    runtime.getEntitiesForRoom = async (roomId) => {
      const entities = await readEntities(roomId);
      return reorder ? [...entities].reverse() : entities;
    };
    const before = await runtime.getEntitiesForRoom(message.roomId);
    runtime.registerEvaluator(relationshipEvaluator);
    const started = deferred<void>();
    const release = deferred<string>();
    runtime.useModel = vi.fn(async () => {
      started.resolve();
      return release.promise;
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const running = execute(runtime, await job(runtime));
    await started.promise;
    await runtime.roomHandlerQueue.withLease(message.roomId, async () => {
      // SQL does not promise insertion order. Reverse the real query result
      // explicitly to exercise order-insensitive inference settlement.
      reorder = true;
    });
    const after = await runtime.getEntitiesForRoom(message.roomId);
    expect(after).toEqual([...before].reverse());
    release.resolve(JSON.stringify({ relationships: { relationships: [] } }));
    await expect(running).resolves.toEqual({ preserveTask: true });
    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
  });

  it("accepts unchanged rendered entities reordered by source display name during inference", async () => {
    const { runtime, service, message } = await setup();
    const room = await runtime.getRoom(message.roomId);
    if (!room?.source) throw new Error("Fixture room requires a source");
    const source = room.source;
    const other = stringToUuid("entity-display-order-peer");
    const peer = {
      id: other,
      agentId: runtime.agentId,
      names: ["Peer", "Complete alias"],
      metadata: {
        [source]: { name: "A display name", userName: "peer-handle" },
      },
    };
    await runtime.createEntities([peer]);
    await runtime.createRoomParticipants([other], message.roomId);
    const before = await getEntityDetails({ runtime, roomId: message.roomId });
    expect(before.map((entity) => entity.id)).toEqual([
      other,
      message.entityId,
    ]);
    runtime.registerEvaluator(relationshipEvaluator);
    const started = deferred<void>();
    const release = deferred<string>();
    runtime.useModel = vi.fn(async () => {
      started.resolve();
      return release.promise;
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const running = execute(runtime, await job(runtime));
    await started.promise;
    await runtime.roomHandlerQueue.withLease(message.roomId, () =>
      runtime.updateEntity({
        ...peer,
        metadata: {
          ...peer.metadata,
          [source]: { ...peer.metadata[source], name: "Z display name" },
        },
      }),
    );
    const after = await getEntityDetails({ runtime, roomId: message.roomId });
    expect(after.map((entity) => entity.id)).toEqual([message.entityId, other]);
    expect(after.map(({ id, names }) => ({ id, names }))).toEqual(
      [...before].reverse().map(({ id, names }) => ({ id, names })),
    );
    release.resolve(JSON.stringify({ relationships: { relationships: [] } }));
    await expect(running).resolves.toEqual({ preserveTask: true });
    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
  });

  it("rereads real relationship candidates after foreground changes during inference", async () => {
    const { runtime, service, message } = await setup();
    const other = stringToUuid("candidate-change-peer");
    await runtime.createEntities([
      { id: other, agentId: runtime.agentId, names: ["Peer"] },
    ]);
    await runtime.createRoomParticipants([other], message.roomId);
    runtime.registerEvaluator(relationshipEvaluator);
    const started = deferred<void>();
    const release = deferred<string>();
    runtime.useModel = vi.fn(async () => {
      started.resolve();
      return release.promise;
    }) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    const running = execute(runtime, await job(runtime));
    await started.promise;
    await runtime.roomHandlerQueue.withLease(message.roomId, () =>
      runtime.createRelationship({
        sourceEntityId: message.entityId,
        targetEntityId: other,
        tags: ["friend"],
      }),
    );
    release.resolve(JSON.stringify({ relationships: [] }));
    await expect(running).rejects.toMatchObject({
      code: "EVALUATOR_CANDIDATES_CHANGED",
    });
  });

  it("persists in-flight vectors after turn admissions close without revising evidence", async () => {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    const messageId = message.id as NonNullable<Memory["id"]>;
    const before = await runtime.getMemoryById(messageId);
    const tasks = await runtime.getTasksByName("POST_TURN_MEMORY");
    runtime.roomHandlerQueue.closeAdmissions("runtime-stop");
    await runtime.updateMemory({ id: messageId, embedding: [1, 0, 0] });
    expect(await runtime.getMemoryById(messageId)).toEqual({
      ...before,
      embedding: [1, 0, 0],
    });
    if (!before?.content.text)
      throw new Error("Missing persisted fixture source");
    const expected = {
      agentId: runtime.agentId,
      entityId: before.entityId,
      roomId: before.roomId,
      text: before.content.text,
    };
    expect(
      await runtime.updateMemoryEmbedding({
        id: messageId,
        expected,
        embedding: [0, 1, 0],
      }),
    ).toBe(true);
    expect(await runtime.getMemoryById(messageId)).toEqual({
      ...before,
      embedding: [0, 1, 0],
    });
    expect(
      await runtime.updateMemoryEmbedding({
        id: messageId,
        expected: { ...expected, agentId: stringToUuid("foreign-runtime") },
        embedding: [1, 0, 0],
      }),
    ).toBe(false);

    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toEqual(tasks);
  });

  it.each([
    { content: { text: "I live in Paris." } },
    { entityId: stringToUuid("changed-source-owner") },
    { metadata: { note: "changed authored metadata" } },
  ])(
    "retains closed-admission protection for mixed vector patches: %j",
    async (patch) => {
      const { runtime, service, message } = await setup();
      runtime.services.set("evaluator", [service]);
      const messageId = message.id as NonNullable<Memory["id"]>;
      const before = await runtime.getMemoryById(messageId);
      runtime.roomHandlerQueue.closeAdmissions("runtime-stop");
      await expect(
        runtime.updateMemory({
          id: messageId,
          embedding: [1, 0, 0],
          ...patch,
        }),
      ).rejects.toMatchObject({ code: "ROOM_HANDLER_QUEUE_CLOSED" });
      expect(await runtime.getMemoryById(messageId)).toEqual(before);
    },
  );

  it("does not partially persist a mixed batch after admissions close", async () => {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    const messageId = message.id as NonNullable<Memory["id"]>;
    const second = { ...message, id: stringToUuid("second-vector-source") };
    await runtime.upsertMemory(second, "messages");
    const ids = [messageId, second.id];
    const before = await runtime.getMemoriesByIds(ids, "messages");
    runtime.roomHandlerQueue.closeAdmissions("runtime-stop");
    await expect(
      runtime.updateMemories([
        { id: messageId, embedding: [1, 0, 0] },
        { id: second.id, content: { text: "A corrected claim." } },
      ]),
    ).rejects.toMatchObject({ code: "ROOM_HANDLER_QUEUE_CLOSED" });
    expect(await runtime.getMemoriesByIds(ids, "messages")).toEqual(before);
  });

  it.each(["update", "upsert", "delete"])(
    "automatically retires source-derived facts on %s without another conversation",
    async (operation) => {
      const { runtime, service, message } = await setup();
      runtime.services.set("evaluator", [service]);
      runtime.registerEvaluator(factMemoryEvaluator);
      let city = "Berlin";
      runtime.useModel = vi.fn(async () =>
        JSON.stringify({
          factMemory: {
            ops: [
              {
                op: "add_durable",
                claim: `lives in ${city}`,
                category: "identity",
                keywords: [city.toLowerCase()],
                structured_fields: { city },
                sourceMessageIds: [message.id],
              },
            ],
          },
        }),
      ) as AgentRuntime["useModel"];
      await service.enqueue(message, state, { phase: "post_turn" });
      await execute(runtime, await job(runtime));
      const oldFact = (
        await runtime.getMemories({
          tableName: "facts",
          roomId: message.roomId,
          unique: false,
        })
      )[0];
      // Embedding bookkeeping does not queue a second model call.
      await runtime.updateMemory({
        id: message.id as NonNullable<Memory["id"]>,
        embedding: [1, 0, 0],
      });
      expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
      await service.enqueue(message, state, { phase: "post_turn" });
      const pending = await job(runtime);
      const retryPolicy = {
        updateInterval: 60_000,
        baseInterval: 15_000,
        failureCount: 2,
        maxFailures: 0,
        updatedAt: Date.now(),
        lastError: "Provider quota remains unavailable",
      };
      await runtime.updateTask(pending.id, {
        metadata: { ...pending.metadata, ...retryPolicy },
      });
      city = "Paris";
      await runtime.roomHandlerQueue.withLease(message.roomId, async () => {
        if (operation === "delete")
          await runtime.deleteMemory(message.id as NonNullable<Memory["id"]>);
        else if (operation === "upsert")
          await runtime.upsertMemory(
            { ...message, content: { text: "I live in Paris." } },
            "messages",
          );
        else
          await runtime.updateMemory({
            id: message.id as NonNullable<Memory["id"]>,
            content: { text: "I live in Paris." },
          });
      });
      expect(runtime.useModel).toHaveBeenCalledTimes(1);
      const retired = await runtime.getMemoryById(
        oldFact.id as NonNullable<Memory["id"]>,
      );
      expect(retired && isActiveMemoryEvidence(retired)).toBe(false);
      expect(retired?.content).toEqual(oldFact.content);
      const task = await job(runtime);
      expect(task.metadata).toMatchObject(retryPolicy);
      // Resume using a new service instance, as on restart.
      await EvaluatorService.start(runtime);
      await execute(runtime, task);
      expect(
        await runtime.getTask(task.id as NonNullable<Task["id"]>),
      ).toBeNull();
      const active = (
        await runtime.getMemories({
          tableName: "facts",
          roomId: message.roomId,
          unique: false,
        })
      ).filter(isActiveMemoryEvidence);
      expect(active.map((row) => row.content.text)).toEqual(
        operation === "delete" ? [] : ["lives in Paris"],
      );
      expect(runtime.useModel).toHaveBeenCalledTimes(
        operation === "delete" ? 1 : 2,
      );
    },
  );
  it("coalesces repeated source updates with the delivery job and preserves a newer wakeup during inference", async () => {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    const process = vi.fn(async () => undefined);
    runtime.registerEvaluator(evaluator(process));
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: { text: "temporary revision" },
    });
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: message.content,
    });
    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
    runtime.useModel = vi.fn(
      async () => '{"memory":{"ok":true}}',
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await execute(runtime, await job(runtime));
    process.mockClear();
    const next = {
      ...message,
      id: stringToUuid("next-coalesced-turn"),
      createdAt: 20,
      content: { text: "A new follow-up." },
    };
    await runtime.upsertMemory(next, "messages");
    await service.enqueue(next, state, { phase: "post_turn" });
    const first = await job(runtime);
    const started = deferred<void>();
    const release = deferred<string>();
    runtime.useModel = vi.fn(async () => {
      started.resolve();
      return release.promise;
    }) as AgentRuntime["useModel"];
    const running = execute(runtime, first);
    await started.promise;
    // Restoring the identical source leaves the generated output valid, but the
    // task now carries a newer wakeup which the older execution cannot erase.
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: { text: "another temporary revision" },
    });
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: message.content,
    });
    const current = await job(runtime);
    expect(current.id).toBe(first.id);
    expect(current.metadata?.reconciliationRevision).not.toBe(
      first.metadata?.reconciliationRevision,
    );
    release.resolve('{"memory":{"ok":true}}');
    await running;
    expect(await runtime.getTask(first.id)).not.toBeNull();
    await execute(runtime, await job(runtime));
    expect(await runtime.getTask(first.id)).toBeNull();
    expect(runtime.useModel).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledTimes(1);
  });
});

describe("source mutations past the evidence frontier", () => {
  async function capturedRoom(before: Memory[] = []) {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    runtime.registerEvaluator(evaluator());
    for (const row of before) await runtime.upsertMemory(row, "messages");
    runtime.useModel = vi.fn(
      async () => '{"memory":{"ok":true}}',
    ) as AgentRuntime["useModel"];
    await service.enqueue(message, state, { phase: "post_turn" });
    await drain(runtime);
    const roomScans = vi.spyOn(runtime, "getMemories");
    const scanned = () =>
      roomScans.mock.calls.some(([params]) => params.roomId === turn.roomId);
    return { runtime, message, scanned };
  }
  const later = (name: string, createdAt: number, agentId: Memory["agentId"]) =>
    ({
      ...turn,
      agentId,
      id: stringToUuid(`frontier-${name}`),
      createdAt,
      content: { text: `A ${name} message.` },
    }) as Memory;

  // A source newer than every capture is in no journal, so its rewrite needs no room scan.
  it("rewrites a source no background capture has seen without scanning the room", async () => {
    const { runtime, scanned } = await capturedRoom();
    const fresh = later("fresh", 20, runtime.agentId);
    await runtime.upsertMemory(fresh, "messages");
    await runtime.updateMemory({
      id: fresh.id as NonNullable<Memory["id"]>,
      content: { text: "<envelope>A fresh message.</envelope>" },
    });
    expect(scanned()).toBe(false);
    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
    expect(
      (await runtime.getMemoryById(fresh.id as NonNullable<Memory["id"]>))
        ?.content.text,
    ).toBe("<envelope>A fresh message.</envelope>");
  });

  it("still wakes the journal owner when a captured source changes", async () => {
    const { runtime, message, scanned } = await capturedRoom();
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: { text: "I live in Hamburg." },
    });
    expect(scanned()).toBe(true);
    expect(
      (await runtime.getTasksByName("POST_TURN_MEMORY")).map(
        (task) => task.entityId,
      ),
    ).toEqual([message.entityId]);
  });

  it("wakes the owner of a newer source a capture already took into its journal", async () => {
    const early = later("captured", 20, undefined);
    const { runtime, message } = await capturedRoom([early]);
    await runtime.updateMemory({
      id: early.id as NonNullable<Memory["id"]>,
      content: { text: "A rewritten captured message." },
    });
    expect(
      (await runtime.getTasksByName("POST_TURN_MEMORY")).map(
        (task) => task.entityId,
      ),
    ).toEqual([message.entityId]);
  });

  it("scans an edit that moves a source's createdAt", async () => {
    const { runtime, scanned } = await capturedRoom();
    const fresh = later("moved", 20, runtime.agentId);
    await runtime.upsertMemory(fresh, "messages");
    await runtime.updateMemory({
      id: fresh.id as NonNullable<Memory["id"]>,
      createdAt: 30,
    });
    expect(scanned()).toBe(true);
  });

  it("scans a room never captured", async () => {
    const { runtime, service, message } = await setup();
    runtime.services.set("evaluator", [service]);
    runtime.registerEvaluator(evaluator());
    const roomScans = vi.spyOn(runtime, "getMemories");
    await runtime.updateMemory({
      id: message.id as NonNullable<Memory["id"]>,
      content: { text: "Edited before any capture." },
    });
    expect(
      roomScans.mock.calls.some(([params]) => params.roomId === message.roomId),
    ).toBe(true);
    // No journal holds the source yet, so the scan wakes no one.
    expect(await runtime.getTasksByName("POST_TURN_MEMORY")).toHaveLength(0);
  });
});
