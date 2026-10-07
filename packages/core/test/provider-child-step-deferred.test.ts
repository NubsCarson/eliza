/** Provider child steps start at their first model capture, never up front. */
import { expect, it } from "vitest";
import {
	getTrajectoryContext,
	runWithTrajectoryContext,
} from "../src/trajectory-context";
import {
	ensureTaskTrajectory,
	logActiveTrajectoryLlmCall,
	type TrajectoryLlmCallDetails,
	withActionStep,
	withProviderStep,
} from "../src/trajectory-utils";
import type { IAgentRuntime } from "../src/types/runtime";

function fixture() {
	const started: Array<{ parentStepId?: string; kind?: string }> = [];
	const logged: string[] = [];
	const logger = {
		isEnabled: () => true,
		startTrajectory: async () => "trajectory-1",
		endTrajectory: async () => {},
		startStep: (_trajectoryId: string, state: Record<string, unknown>) => {
			started.push(state);
			return `child-${started.length}`;
		},
		logLlmCall: (call: { stepId: string }) => {
			logged.push(call.stepId);
		},
		flushWriteQueue: async () => {},
		completeStep: () => {},
	};
	const runtime = {
		agentId: "00000000-0000-4000-8000-000000000001",
		getService: (type: string) => (type === "trajectories" ? logger : null),
		getServicesByType: (type: string) =>
			type === "trajectories" ? [logger] : [],
		reportError: () => {},
	} as unknown as IAgentRuntime;
	return { runtime, started, logged };
}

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

const turn = { trajectoryId: "trajectory-1", trajectoryStepId: "parent-step" };

// Live 2026-10-07: 3,599 provider child steps in two days and none held a
// model call (vx66yx: 40 of 44 child rows were {"llmCalls":[],
// "providerAccesses":[]}), each a persisted row and a step-start write.
it("persists no child step for a provider that calls no model", async () => {
	const { runtime, started } = fixture();
	await runWithTrajectoryContext({ ...turn }, () =>
		withProviderStep(runtime, "QUIET", () => "provider text"),
	);
	expect(started).toEqual([]);
});

it("records a provider's model calls on one child step started at the first call", async () => {
	const { runtime, started, logged } = fixture();
	await runWithTrajectoryContext({ ...turn }, () =>
		withProviderStep(runtime, "SUMMARY", async () => {
			expect(getTrajectoryContext()?.trajectoryStepId).toBe("parent-step");
			await ensureTaskTrajectory();
			expect(getTrajectoryContext()?.trajectoryStepId).toBe("child-1");
			logActiveTrajectoryLlmCall(runtime, call);
			logActiveTrajectoryLlmCall(runtime, call);
		}),
	);
	expect(started).toEqual([
		expect.objectContaining({ parentStepId: "parent-step", kind: "llm" }),
	]);
	expect(logged).toEqual(["child-1", "child-1"]);
	expect(getTrajectoryContext()).toBeUndefined();
});

it("starts the child at a synchronous provider-level record too", async () => {
	const { runtime, started, logged } = fixture();
	await runWithTrajectoryContext({ ...turn }, () =>
		withProviderStep(runtime, "STREAMED", () => {
			logActiveTrajectoryLlmCall(runtime, call);
		}),
	);
	expect(started).toHaveLength(1);
	expect(logged).toEqual(["child-1"]);
});

it("keeps action child steps eager and isolated from a provider's pending child", async () => {
	const { runtime, started, logged } = fixture();
	await runWithTrajectoryContext({ ...turn }, () =>
		withProviderStep(runtime, "OUTER", () =>
			withActionStep(runtime, "INNER_ACTION", async () => {
				logActiveTrajectoryLlmCall(runtime, call);
				return { success: true };
			}),
		),
	);
	expect(started).toEqual([expect.objectContaining({ kind: "action" })]);
	expect(logged).toEqual(["child-1"]);
});
