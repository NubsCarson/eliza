/**
 * Model-failure codes on the runtime's diagnostic boundary: a provider failure
 * that reaches `runtime.reportError` carries a classified code (credits, auth,
 * rate limit) in the reported-error ring and on the ERROR_REPORTED event,
 * instead of the generic UNCLASSIFIED fallback, also when wrapped as a cause.
 * Errors that did not come from model dispatch stay UNCLASSIFIED even with a
 * matching status or wording. Drives a real AgentRuntime with registered model
 * handlers; no live model calls.
 */

import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { describe, expect, it } from "vitest";
import { ElizaError } from "../src/errors";
import type { AgentRuntime } from "../src/runtime";
import { classifyModelFailureCode } from "../src/security/model-failure.ts";
import { type ErrorReportedPayload, EventType } from "../src/types/events.js";
import { ModelType } from "../src/types/model.js";

function statusError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), { statusCode });
}

function makeRuntime(): AgentRuntime {
	return createSQLiteTestRuntime({
		character: { name: "FailureCodeAgent", bio: [] },
		logLevel: "fatal",
	});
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
		runtime.registerModel(
			ModelType.TEXT_LARGE,
			async () => {
				throw statusError(402, "Payment Required");
			},
			"billing-provider",
		);
		const reported = new Promise<ErrorReportedPayload>((resolve) => {
			runtime.registerEvent(EventType.ERROR_REPORTED, async (payload) => {
				resolve(payload);
			});
		});

		const failure = await runtime
			.useModel(ModelType.TEXT_LARGE, { prompt: "hello" })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(failure).toBeInstanceOf(Error);
		runtime.reportError("MessageService.turn", failure);

		expect(runtime.getRecentReportedErrors().at(-1)?.code).toBe(
			"MODEL_INSUFFICIENT_CREDITS",
		);
		expect((await reported).code).toBe("MODEL_INSUFFICIENT_CREDITS");
	});

	it("classifies only failures from model dispatch, including wrapped ones", async () => {
		const runtime = makeRuntime();
		runtime.registerModel(
			ModelType.TEXT_LARGE,
			async () => {
				throw statusError(401, "Invalid API key");
			},
			"auth-provider",
		);
		const modelFailure = await runtime
			.useModel(ModelType.TEXT_LARGE, { prompt: "hello" })
			.then(
				() => undefined,
				(error: unknown) => error,
			);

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
