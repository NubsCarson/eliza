/** Only evaluator child steps force the batched trajectory writer to flush. */
import { expect, it } from "vitest";
import { runWithTrajectoryContext } from "../src/trajectory-context";
import {
	logActiveTrajectoryLlmCall,
	type TrajectoryLlmCallDetails,
	withActionStep,
	withEvaluatorStep,
	withProviderStep,
} from "../src/trajectory-utils";
import type { IAgentRuntime } from "../src/types/runtime";

function fixture() {
	const flushed: string[] = [];
	let steps = 0;
	const logger = {
		isEnabled: () => true,
		startTrajectory: async () => "trajectory-1",
		endTrajectory: async () => {},
		startStep: () => `child-${++steps}`,
		logLlmCall: () => {},
		flushWriteQueue: async (trajectoryId: string) => {
			flushed.push(trajectoryId);
		},
		completeStep: () => {},
	};
	const runtime = {
		agentId: "00000000-0000-4000-8000-000000000001",
		getService: (type: string) => (type === "trajectories" ? logger : null),
		getServicesByType: (type: string) =>
			type === "trajectories" ? [logger] : [],
		reportError: () => {},
	} as unknown as IAgentRuntime;
	return { runtime, flushed };
}

const turn = { trajectoryId: "trajectory-1", trajectoryStepId: "parent-step" };

const call = {
	model: "test-model",
	systemPrompt: "",
	userPrompt: "summarize",
	response: "ok",
	temperature: 0,
	maxTokens: 10,
	purpose: "provider",
	actionType: "test.generate",
	latencyMs: 1,
} as TrajectoryLlmCallDetails;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// The batched writer (agent trajectory-storage) writes a turn's captures on its
// own timer, at turn end and at shutdown. A per-child flush forced one write per
// planner tool call (vx66yx replay: 5 transactions, 4 without these flushes).
it("leaves action and provider child records to the batched writer", async () => {
	const { runtime, flushed } = fixture();
	await runWithTrajectoryContext({ ...turn }, async () => {
		await withActionStep(runtime, "SEARCH", async () => ({ success: true }));
		await withProviderStep(runtime, "SUMMARY", () => {
			logActiveTrajectoryLlmCall(runtime, call);
		});
	});
	await settle();
	expect(flushed).toEqual([]);
});

it("still flushes an evaluator child before returning to the parent run", async () => {
	const { runtime, flushed } = fixture();
	await runWithTrajectoryContext({ ...turn }, () =>
		withEvaluatorStep(runtime, "post_turn", async () => {
			expect(flushed).toEqual([]);
		}),
	);
	expect(flushed).toEqual(["trajectory-1"]);
});
