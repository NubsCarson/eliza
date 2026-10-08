/**
 * Model failures on a real AgentRuntime with registered model handlers; no
 * live model calls. A provider failure that reaches `runtime.reportError`
 * carries a classified code (credits, auth, rate limit) in the reported-error
 * ring and on the ERROR_REPORTED event, also when wrapped as a cause, while
 * errors that did not come from model dispatch stay UNCLASSIFIED even with a
 * matching status or wording. Text-generation health is recorded per provider:
 * a 402 marks the runtime degraded and a later success from that provider
 * clears it while keeping the failure evidence; a success from another
 * provider or slot leaves it degraded; transient failures (500, 429) are
 * recorded without degrading; non-text slots never change it.
 */

import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { describe, expect, it } from "vitest";
import { ElizaError } from "../src/errors";
import type { AgentRuntime } from "../src/runtime";
import { getModelProviderHealth } from "../src/runtime/provider-health.ts";
import { classifyModelFailureCode } from "../src/security/model-failure.ts";
import { type ErrorReportedPayload, EventType } from "../src/types/events.js";
import { ModelType } from "../src/types/model.js";

function statusError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), { statusCode });
}

function makeRuntime(): AgentRuntime {
	return createSQLiteTestRuntime({
		character: { name: "ModelFailureAgent", bio: [] },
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
		/** Resolves with the dispatch failure, or undefined after a reply. */
		call: () =>
			runtime.useModel(modelType, { prompt: "hello" }).then(
				() => undefined,
				(error: unknown) => error,
			),
	};
}

describe("classifyModelFailureCode", () => {
	it.each([
		[
			"a 402",
			statusError(402, "Payment Required"),
			"MODEL_INSUFFICIENT_CREDITS",
		],
		[
			"a 429 with billing context",
			statusError(429, "monthly quota exhausted"),
			"MODEL_INSUFFICIENT_CREDITS",
		],
		[
			"a 402 inside an SDK retry envelope",
			{ lastError: { statusCode: 402 } },
			"MODEL_INSUFFICIENT_CREDITS",
		],
		["a 401", statusError(401, "Invalid API key"), "MODEL_AUTH_FAILED"],
		["a 403", statusError(403, "Forbidden"), "MODEL_AUTH_FAILED"],
		["a bare 429", statusError(429, "Too Many Requests"), "MODEL_RATE_LIMITED"],
		["a 500", statusError(500, "Internal Server Error"), "UNCLASSIFIED"],
		["a non-provider error", new Error("disk full"), "UNCLASSIFIED"],
	])("classifies %s", (_label, error, code) => {
		expect(classifyModelFailureCode(error)).toBe(code);
	});
});

describe("runtime.reportError model-failure codes", () => {
	it("reports a provider 402 from useModel as MODEL_INSUFFICIENT_CREDITS", async () => {
		const runtime = makeRuntime();
		const provider = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"billing-provider",
		);
		provider.failWith(statusError(402, "Payment Required"));
		const reported = new Promise<ErrorReportedPayload>((resolve) => {
			runtime.registerEvent(EventType.ERROR_REPORTED, async (payload) => {
				resolve(payload);
			});
		});

		const failure = await provider.call();
		expect(failure).toBeInstanceOf(Error);
		runtime.reportError("MessageService.turn", failure);

		expect(runtime.getRecentReportedErrors().at(-1)?.code).toBe(
			"MODEL_INSUFFICIENT_CREDITS",
		);
		expect((await reported).code).toBe("MODEL_INSUFFICIENT_CREDITS");
	});

	it("classifies only failures from model dispatch, including wrapped ones", async () => {
		const runtime = makeRuntime();
		const provider = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"auth-provider",
		);
		provider.failWith(statusError(401, "Invalid API key"));
		const modelFailure = await provider.call();

		runtime.reportError(
			"github.credentialRoute",
			statusError(401, "Bad credentials"),
		);
		runtime.reportError(
			"Storage.write",
			new Error("EDQUOT: disk quota exceeded"),
		);
		runtime.reportError(
			"MessageService.turn",
			new Error("Turn failed", { cause: modelFailure }),
		);

		expect(
			runtime.getRecentReportedErrors().map((entry) => entry.code),
		).toEqual(["UNCLASSIFIED", "UNCLASSIFIED", "MODEL_AUTH_FAILED"]);
	});

	it("keeps an ElizaError's own code and UNCLASSIFIED for unknown failures", () => {
		const runtime = makeRuntime();
		runtime.reportError(
			"Scope.typed",
			new ElizaError("typed", { code: "TYPED_FAILURE" }),
		);
		runtime.reportError("Scope.unknown", new Error("disk full"));

		expect(
			runtime.getRecentReportedErrors().map((entry) => entry.code),
		).toEqual(["TYPED_FAILURE", "UNCLASSIFIED"]);
	});
});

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
		expect(await provider.call()).toBeInstanceOf(Error);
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
		expect(await provider.call()).toBeUndefined();
		const recovered = getModelProviderHealth(runtime);
		expect(recovered).toMatchObject({
			status: "ok",
			providers: {
				"billing-provider": { status: "ok", lastFailureAt: failedAt },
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

		expect(await large.call()).toBeInstanceOf(Error);
		expect(await small.call()).toBeUndefined();
		expect(getModelProviderHealth(runtime)).toMatchObject({
			status: "degraded",
			providers: {
				"billing-provider": { status: "failing" },
				"local-provider": { status: "ok" },
			},
		});
	});

	it.each([
		[500, "Internal Server Error"],
		[429, "Too Many Requests"],
	])("records a transient %s without degrading", async (code, message) => {
		const runtime = makeRuntime();
		const provider = controlledTextProvider(
			runtime,
			ModelType.TEXT_LARGE,
			"flaky-provider",
		);
		provider.failWith(statusError(code, message));
		expect(await provider.call()).toBeInstanceOf(Error);
		expect(getModelProviderHealth(runtime)).toMatchObject({
			status: "ok",
			providers: { "flaky-provider": { status: "failing" } },
		});
	});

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
		expect(await provider.call()).toBeInstanceOf(Error);

		await runtime.useModel(ModelType.TEXT_TOKENIZER_ENCODE, {
			prompt: "hello",
			modelType: ModelType.TEXT_LARGE,
		});
		const health = getModelProviderHealth(runtime);
		expect(health.status).toBe("degraded");
		expect(Object.keys(health.providers)).toEqual(["billing-provider"]);
	});
});
