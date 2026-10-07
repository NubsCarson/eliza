/**
 * In-memory record of text-generation outcomes per model provider for each
 * runtime. Model dispatch notes every completed text-slot attempt under the
 * provider that handled it, so status surfaces can show a provider that needs
 * operator action (out of credits, rejected credentials) while handlers are
 * still registered and other providers or slots keep answering. Failures are
 * classified with the same classifier `runtime.reportError` uses for model
 * failures.
 */
import {
	classifyModelFailureCode,
	type ModelFailureCode,
} from "../security/model-failure.ts";
import type { IAgentRuntime } from "../types/runtime.js";

/** Latest outcome of one provider's text-generation calls. */
export interface ModelProviderOutcome {
	status: "ok" | "failing";
	lastFailureKind: ModelFailureCode | null;
	lastFailureAt: number | null;
	lastSuccessAt: number | null;
}

/**
 * `degraded`: some provider's latest text-generation call failed on credits or
 * credentials. Transient failures (5xx, rate limits) only show in `providers`.
 */
export interface ModelProviderHealth {
	status: "ok" | "degraded" | "unknown";
	providers: Record<string, ModelProviderOutcome>;
}

const OPERATOR_ACTION_FAILURES: ReadonlySet<ModelFailureCode | null> = new Set([
	"MODEL_INSUFFICIENT_CREDITS",
	"MODEL_AUTH_FAILED",
]);

const outcomesByRuntime = new WeakMap<
	IAgentRuntime,
	Map<string, ModelProviderOutcome>
>();

/** Text-generation provider health for `runtime`. */
export function getModelProviderHealth(
	runtime: IAgentRuntime,
): ModelProviderHealth {
	const outcomes = [...(outcomesByRuntime.get(runtime) ?? [])];
	if (outcomes.length === 0) return { status: "unknown", providers: {} };
	const degraded = outcomes.some(
		([, outcome]) =>
			outcome.status === "failing" &&
			OPERATOR_ACTION_FAILURES.has(outcome.lastFailureKind),
	);
	return {
		status: degraded ? "degraded" : "ok",
		providers: Object.fromEntries(
			outcomes.map(([provider, outcome]) => [provider, { ...outcome }]),
		),
	};
}

function note(
	runtime: IAgentRuntime,
	provider: string,
	update: Partial<ModelProviderOutcome>,
): void {
	let outcomes = outcomesByRuntime.get(runtime);
	if (!outcomes) {
		outcomes = new Map();
		outcomesByRuntime.set(runtime, outcomes);
	}
	outcomes.set(provider, {
		status: "ok",
		lastFailureKind: null,
		lastFailureAt: null,
		lastSuccessAt: null,
		...outcomes.get(provider),
		...update,
	});
}

export function noteModelProviderFailure(
	runtime: IAgentRuntime,
	provider: string,
	error: unknown,
): void {
	note(runtime, provider, {
		status: "failing",
		lastFailureKind: classifyModelFailureCode(error),
		lastFailureAt: Date.now(),
	});
}

export function noteModelProviderSuccess(
	runtime: IAgentRuntime,
	provider: string,
): void {
	note(runtime, provider, { status: "ok", lastSuccessAt: Date.now() });
}
