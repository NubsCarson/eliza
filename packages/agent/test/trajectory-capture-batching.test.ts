/** Host trajectory capture batching against real PGlite: a turn's records share one transaction, an enrichment reaches the queued call it followed, and terminalization persists every queued record. */
import { randomUUID } from "node:crypto";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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

it("writes a turn's captures in one transaction", async () => {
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
