/**
 * Text-generation provider health recorded by real `useModel` dispatch, per
 * provider: a 402 marks the runtime degraded with a credits failure kind and a
 * later success from that provider clears it while keeping the failure
 * evidence; a success from another provider or slot leaves it degraded;
 * transient failures (500, 429) are recorded without degrading; non-text slots
 * never change text-provider health. Drives a real AgentRuntime with
 * registered model handlers; no live model calls.
 */

import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { describe, expect, it } from "vitest";
import type { AgentRuntime } from "../src/runtime";
import { getModelProviderHealth } from "../src/runtime/provider-health.ts";
import { ModelType } from "../src/types/model.js";

function statusError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), { statusCode });
}

function makeRuntime(): AgentRuntime {
	return createSQLiteTestRuntime({
		character: { name: "ProviderHealthAgent", bio: [] },
		logLevel: "fatal",
	});
}

/** Registers a text handler whose next outcome the test controls. */
function controlledTextProvider(
	runtime: AgentRuntime,
	modelType: typeof ModelType.TEXT_LARGE | typeof ModelType.TEXT_SMALL,
	provider: string,
) {
	let failure: Error | null = null;
	runtime.registerModel(
		modelType,
		async () => {
			if (failure) throw failure;
			return "reply";
		},
		provider,
	);
	return {
		failWith(error: Error | null) {
			failure = error;
		},
		call: () =>
			runtime.useModel(modelType, { prompt: "hello" }).then(
				() => "ok",
				() => "failed",
			),
	};
}

describe("model provider health", () => {
	it("is unknown before any text-generation call", () => {
		expect(getModelProviderHealth(makeRuntime())).toEqual({
			status: "unknown",
			providers: {},
		});
	});

	it("degrades on a 402 and recovers on that provider's next success", async () => {
		const runtime = makeRuntime();
		const provider = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"billing-provider",
		);

		provider.failWith(statusError(402, "Payment Required"));
		expect(await provider.call()).toBe("failed");
		const degraded = getModelProviderHealth(runtime);
		expect(degraded).toMatchObject({
			status: "degraded",
			providers: {
				"billing-provider": {
					status: "failing",
					lastFailureKind: "MODEL_INSUFFICIENT_CREDITS",
					lastSuccessAt: null,
				},
			},
		});
		const failedAt = degraded.providers["billing-provider"]?.lastFailureAt;
		expect(failedAt).toEqual(expect.any(Number));

		provider.failWith(null);
		expect(await provider.call()).toBe("ok");
		const recovered = getModelProviderHealth(runtime);
		expect(recovered).toMatchObject({
			status: "ok",
			providers: {
				"billing-provider": {
					status: "ok",
					lastFailureKind: "MODEL_INSUFFICIENT_CREDITS",
					lastFailureAt: failedAt,
				},
			},
		});
		expect(recovered.providers["billing-provider"]?.lastSuccessAt).toEqual(
			expect.any(Number),
		);
	});

	it("stays degraded while another provider keeps answering", async () => {
		const runtime = makeRuntime();
		const large = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"billing-provider",
		);
		const small = controlledTextProvider(
			runtime,
			ModelType.TEXT_SMALL,
			"local-provider",
		);
		large.failWith(statusError(402, "Payment Required"));

		expect(await large.call()).toBe("failed");
		expect(await small.call()).toBe("ok");
		expect(getModelProviderHealth(runtime)).toMatchObject({
			status: "degraded",
			providers: {
				"billing-provider": {
					status: "failing",
					lastFailureKind: "MODEL_INSUFFICIENT_CREDITS",
				},
				"local-provider": { status: "ok" },
			},
		});
	});

	it.each([
		[500, "Internal Server Error", "UNCLASSIFIED"],
		[429, "Too Many Requests", "MODEL_RATE_LIMITED"],
	])(
		"records a transient %s without degrading",
		async (code, message, kind) => {
			const runtime = makeRuntime();
			const provider = controlledTextProvider(
				runtime,
				ModelType.TEXT_LARGE,
				"flaky-provider",
			);
			provider.failWith(statusError(code, message));
			expect(await provider.call()).toBe("failed");
			expect(getModelProviderHealth(runtime)).toMatchObject({
				status: "ok",
				providers: {
					"flaky-provider": { status: "failing", lastFailureKind: kind },
				},
			});
		},
	);

	it("ignores non-text model slots", async () => {
		const runtime = makeRuntime();
		const provider = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"billing-provider",
		);
		runtime.registerModel(
			ModelType.TEXT_TOKENIZER_ENCODE,
			async () => [1, 2, 3],
			"local-tokenizer",
		);
		provider.failWith(statusError(402, "Payment Required"));
		expect(await provider.call()).toBe("failed");

		await runtime.useModel(ModelType.TEXT_TOKENIZER_ENCODE, {
			prompt: "hello",
			modelType: ModelType.TEXT_LARGE,
		});
		const health = getModelProviderHealth(runtime);
		expect(health.status).toBe("degraded");
		expect(Object.keys(health.providers)).toEqual(["billing-provider"]);
	});
});
