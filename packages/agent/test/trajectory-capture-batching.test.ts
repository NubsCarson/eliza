/** Host trajectory capture batching against real PGlite: a turn's records share one load and one transaction, a child start leaves its parent row alone, and reads, delays and terminalization still observe every record. */
import { randomUUID } from "node:crypto";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  executeRawSql,
  extractRequiredRows,
  sqlQuote,
} from "../src/runtime/trajectory-internals.ts";
import { DatabaseTrajectoryLogger } from "../src/runtime/trajectory-storage.ts";

let fixture: Awaited<ReturnType<typeof createTestRuntime>>;
let logger: DatabaseTrajectoryLogger;

beforeAll(async () => {
  vi.stubEnv("ELIZA_TRAJECTORY_LOGGING", "1");
  vi.stubEnv("ELIZA_DISABLE_TRAJECTORY_LOGGING", undefined);
  fixture = await createTestRuntime({
    characterName: "TrajectoryCaptureBatching",
  });
  logger = new DatabaseTrajectoryLogger(fixture.runtime);
  logger.setEnabled(true);
}, 120_000);

// Long enough that nothing is written until a test asks for it.
beforeEach(() => {
  vi.stubEnv("ELIZA_TRAJECTORY_WRITE_DELAY_MS", "60000");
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
