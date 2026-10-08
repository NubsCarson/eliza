/** Child trajectory steps: a provider's starts at its first model capture, and only an evaluator's flushes the batched writer. */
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
	withEvaluatorStep,
	withProviderStep,
} from "../src/trajectory-utils";
import type { IAgentRuntime } from "../src/types/runtime";

function fixture() {
	const started: Array<{ parentStepId?: string; kind?: string }> = [];
	const logged: string[] = [];
	const flushed: string[] = [];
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
	return { runtime, started, logged, flushed };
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

// Most providers call no model, so an eager child step would persist an empty
// row for each of them.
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

// The batched writer persists a turn's captures together; a flush per child
// would force one write per tool call.
it("leaves action and provider child records to the batched writer", async () => {
	const { runtime, flushed } = fixture();
	await runWithTrajectoryContext({ ...turn }, async () => {
		await withActionStep(runtime, "SEARCH", async () => ({ success: true }));
		await withProviderStep(runtime, "SUMMARY", () => {
			logActiveTrajectoryLlmCall(runtime, call);
		});
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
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
