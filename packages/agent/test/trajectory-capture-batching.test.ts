/** Host trajectory capture batching against real PGlite: a turn's records share one load and one transaction, a child start leaves its parent row alone, and reads, delays and terminalization still observe every record. */
import { randomUUID } from "node:crypto";
import type { TrajectoryDetailRecord } from "@elizaos/core";
import { trajectoriesPlugin } from "@elizaos/plugin-assistant";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  executeRawSql,
  extractRequiredRows,
  sqlQuote,
} from "../src/runtime/trajectory-internals.ts";
import { installDatabaseTrajectoryLogger } from "../src/runtime/trajectory-storage.ts";

/** The registered trajectories service as the installed bridge exposes it. */
type BridgeLogger = {
  startTrajectory(
    agentId: string,
    options: { source: string; roomId: string },
  ): Promise<string>;
  startStep(trajectoryId: string, state: Record<string, unknown>): string;
  logLlmCall(params: Record<string, unknown>): void;
  updateLatestLlmCall(stepId: string, patch: Record<string, unknown>): void;
  logProviderAccess(params: Record<string, unknown>): void;
  completeStep(
    trajectoryId: string,
    stepId: string,
    action: Record<string, unknown>,
  ): void;
  flushWriteQueue(trajectoryId: string): Promise<void>;
  endTrajectory(trajectoryId: string, status: string): Promise<void>;
  getTrajectoryDetail(
    trajectoryId: string,
  ): Promise<TrajectoryDetailRecord | null>;
};

let fixture: Awaited<ReturnType<typeof createTestRuntime>>;
let logger: BridgeLogger;

beforeAll(async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_LOGGING", "1");
  vi.stubEnv("ELIZA_DISABLE_TRAJECTORY_LOGGING", undefined);
  fixture = await createTestRuntime({
    characterName: "TrajectoryCaptureBatching",
    plugins: [trajectoriesPlugin],
  });
  await fixture.runtime.getServiceLoadPromise("trajectories");
  const registered = fixture.runtime.getService("trajectories");
  if (!registered) throw new Error("Trajectory service did not start");
  await installDatabaseTrajectoryLogger(fixture.runtime);
  logger = registered as unknown as BridgeLogger;
}, 120_000);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("ELIZA_TRAJECTORY_LOGGING", "1");
  vi.stubEnv("ELIZA_DISABLE_TRAJECTORY_LOGGING", undefined);
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (fixture) await fixture.cleanup();
  vi.unstubAllEnvs();
});

async function startTurn(): Promise<{ trajectoryId: string; rootId: string }> {
  const trajectoryId = await logger.startTrajectory(fixture.runtime.agentId, {
    source: "batching-test",
    roomId: randomUUID(),
  });
  const rootId = logger.startStep(trajectoryId, { timestamp: Date.now() });
  await logger.flushWriteQueue(trajectoryId);
  return { trajectoryId, rootId };
}

async function storedStep(
  stepId: string,
): Promise<{ llmCalls: unknown[]; childSteps?: string[] } | undefined> {
  const rows = extractRequiredRows(
    await executeRawSql(
      fixture.runtime,
      `SELECT payload FROM trajectory_steps WHERE id = ${sqlQuote(stepId)}`,
    ),
  ) as Array<{ payload: string }>;
  return rows[0] ? JSON.parse(rows[0].payload) : undefined;
}

function llmCall(stepId: string, response: string): Record<string, unknown> {
  return {
    stepId,
    model: "fixture",
    purpose: "action",
    actionType: "runtime.useModel",
    systemPrompt: "batching fixture",
    userPrompt: `request for ${response}`,
    response,
  };
}

it("writes a turn's captures in one transaction and one load", async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
  const { trajectoryId, rootId } = await startTurn();
  const transaction = vi.spyOn(
    fixture.runtime.adapter.db as {
      transaction: (...args: never[]) => unknown;
    },
    "transaction",
  );

  const actionId = logger.startStep(trajectoryId, {
    timestamp: Date.now(),
    parentStepId: rootId,
    kind: "action",
  });
  for (let index = 0; index < 4; index++) {
    logger.logProviderAccess({
      stepId: rootId,
      providerName: `PROVIDER_${index}`,
      purpose: "compose",
      data: { text: `provider output ${index}` },
    });
  }
  logger.logLlmCall(llmCall(rootId, "planner reply"));
  logger.logLlmCall(llmCall(actionId, "action reply"));
  logger.completeStep(trajectoryId, actionId, {
    actionType: "planner-tool",
    actionName: "FIXTURE_ACTION",
    success: true,
    parameters: {},
    result: { ok: true },
  });
  await logger.flushWriteQueue(trajectoryId);

  expect(transaction).toHaveBeenCalledTimes(1);
  const detail = await logger.getTrajectoryDetail(trajectoryId);
  const root = detail?.steps?.find((step) => step.stepId === rootId);
  const action = detail?.steps?.find((step) => step.stepId === actionId);
  expect(root?.providerAccesses).toHaveLength(4);
  expect(root?.llmCalls?.map((call) => call.response)).toEqual([
    "planner reply",
  ]);
  expect(action?.llmCalls?.map((call) => call.response)).toEqual([
    "action reply",
  ]);
  expect(action?.kind).toBe("action");
  await logger.endTrajectory(trajectoryId, "completed");
});

it("links a started child through its row without rewriting the parent", async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
  const { trajectoryId, rootId } = await startTurn();
  logger.logLlmCall(llmCall(rootId, "parent body"));
  await logger.flushWriteQueue(trajectoryId);
  expect((await storedStep(rootId))?.childSteps ?? []).toEqual([]);

  const children = [0, 1, 2].map(() =>
    logger.startStep(trajectoryId, {
      timestamp: Date.now(),
      parentStepId: rootId,
      kind: "evaluator",
      evaluatorName: "fixture",
    }),
  );
  await logger.flushWriteQueue(trajectoryId);

  // The large parent row is untouched; its child rows carry the links.
  expect((await storedStep(rootId))?.childSteps ?? []).toEqual([]);
  const live = await logger.getTrajectoryDetail(trajectoryId);
  expect(
    live?.steps?.find((step) => step.stepId === rootId)?.childSteps,
  ).toEqual(children);

  await logger.endTrajectory(trajectoryId, "completed");
  expect((await storedStep(rootId))?.childSteps).toEqual(children);
});

it("applies an enrichment to the queued call it followed, not a stored one", async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
  const { trajectoryId, rootId } = await startTurn();
  logger.logLlmCall(llmCall(rootId, "stored earlier"));
  await logger.flushWriteQueue(trajectoryId);

  logger.logLlmCall(llmCall(rootId, "still queued"));
  logger.updateLatestLlmCall(rootId, {
    latencyMs: 42,
    providerMetadata: { promptOptimization: { mode: "fixture" } },
  });

  const detail = await logger.getTrajectoryDetail(trajectoryId);
  expect(
    detail?.steps
      ?.find((step) => step.stepId === rootId)
      ?.llmCalls?.map((call) => [
        call.response,
        call.latencyMs,
        call.providerMetadata,
      ]),
  ).toEqual([
    ["stored earlier", undefined, undefined],
    ["still queued", 42, { promptOptimization: { mode: "fixture" } }],
  ]);
  await logger.endTrajectory(trajectoryId, "completed");
});

it("defers captures until a read, a barrier or the configured delay", async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
  const read = await startTurn();
  logger.logLlmCall(llmCall(read.rootId, "visible to a live read"));
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect((await storedStep(read.rootId))?.llmCalls).toEqual([]);
  const detail = await logger.getTrajectoryDetail(read.trajectoryId);
  expect(
    detail?.steps
      ?.find((step) => step.stepId === read.rootId)
      ?.llmCalls?.map((call) => call.response),
  ).toEqual(["visible to a live read"]);
  await logger.endTrajectory(read.trajectoryId, "completed");

  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "20");
  const timed = await startTurn();
  logger.logLlmCall(llmCall(timed.rootId, "written after the delay"));
  await vi.waitFor(async () => {
    expect((await storedStep(timed.rootId))?.llmCalls).toHaveLength(1);
  });
  await logger.endTrajectory(timed.trajectoryId, "completed");
});

it("persists every queued capture before the terminal status", async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
  const { trajectoryId, rootId } = await startTurn();
  logger.logLlmCall(llmCall(rootId, "last words"));
  await logger.endTrajectory(trajectoryId, "completed");
  const detail = await logger.getTrajectoryDetail(trajectoryId);
  expect(detail?.status).toBe("completed");
  expect(
    detail?.steps
      ?.find((step) => step.stepId === rootId)
      ?.llmCalls?.map((call) => call.response),
  ).toEqual(["last words"]);
});
