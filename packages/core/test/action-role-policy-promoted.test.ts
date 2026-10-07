/** Operator role policy on an umbrella gates its promoted virtual actions. */
import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import { promoteSubactionsToActions } from "../src/actions/promote-subactions";
import {
	actionGateRejection,
	resolveActionGateFailure,
} from "../src/runtime/action-gate";
import {
	_resetActionRolePolicyCacheForTests,
	warnOnUnmatchedActionRolePolicyKeys,
} from "../src/runtime/action-role-policy";
import type { Action } from "../src/types/components";
import type { Memory } from "../src/types/memory";
import type { UUID } from "../src/types/primitives";
import type { IAgentRuntime } from "../src/types/runtime";

const previousPolicy = process.env.ACTION_ROLE_POLICY;

function setPolicy(policy: Record<string, string>): void {
	process.env.ACTION_ROLE_POLICY = JSON.stringify(policy);
	_resetActionRolePolicyCacheForTests();
}

beforeEach(() => _resetActionRolePolicyCacheForTests());
afterEach(() => {
	if (previousPolicy === undefined) delete process.env.ACTION_ROLE_POLICY;
	else process.env.ACTION_ROLE_POLICY = previousPolicy;
	_resetActionRolePolicyCacheForTests();
});

// Shape of the orchestrator's TASKS umbrella: USER role gate, promoted ops.
function tasksFamily(): Map<string, Action> {
	const parent: Action = {
		name: "TASKS",
		description: "Sub-agent tasks.",
		similes: [],
		examples: [],
		contexts: ["tasks"],
		roleGate: { minRole: "USER" },
		parameters: [
			{
				name: "action",
				description: "Operation.",
				required: true,
				schema: { type: "string", enum: ["spawn_agent", "create", "list"] },
			},
		],
		validate: async () => true,
		handler: async () => ({ success: true }),
	};
	return new Map(
		promoteSubactionsToActions(parent).map((action) => [action.name, action]),
	);
}

const turn = { activeContexts: ["tasks"] as const };

it("gates a promoted virtual with its umbrella's policy role", () => {
	setPolicy({ TASKS: "OWNER" });
	const spawn = tasksFamily().get("TASKS_SPAWN_AGENT");
	expect(spawn).toBeDefined();
	if (!spawn) return;
	expect(
		actionGateRejection(spawn, { ...turn, userRoles: ["USER"] }),
	).toMatchObject({ kind: "role" });
	expect(
		actionGateRejection(spawn, { ...turn, userRoles: ["ADMIN"] }),
	).toMatchObject({ kind: "role" });
	expect(
		actionGateRejection(spawn, { ...turn, userRoles: ["OWNER"] }),
	).toBeUndefined();
});

it("applies the stricter of the virtual's and the umbrella's policy roles", () => {
	setPolicy({ TASKS: "OWNER", TASKS_CREATE: "GUEST" });
	const create = tasksFamily().get("TASKS_CREATE");
	if (!create) throw new Error("TASKS_CREATE was not promoted");
	expect(
		actionGateRejection(create, { ...turn, userRoles: ["USER"] }),
	).toMatchObject({ kind: "role" });

	setPolicy({ TASKS: "GUEST", TASKS_CREATE: "OWNER" });
	const strictChild = tasksFamily().get("TASKS_CREATE");
	if (!strictChild) throw new Error("TASKS_CREATE was not promoted");
	expect(
		actionGateRejection(strictChild, { ...turn, userRoles: ["USER"] }),
	).toMatchObject({ kind: "role" });
});

it("keeps the umbrella policy on mode-hook and plan-step gate paths", async () => {
	setPolicy({ TASKS: "OWNER" });
	const spawn = tasksFamily().get("TASKS_SPAWN_AGENT");
	if (!spawn) throw new Error("TASKS_SPAWN_AGENT was not promoted");
	const message = {
		entityId: "11111111-1111-4111-8111-111111111111" as UUID,
		roomId: "22222222-2222-4222-8222-222222222222" as UUID,
		content: { text: "spawn a coding agent" },
	} as Memory;
	await expect(
		resolveActionGateFailure({} as IAgentRuntime, spawn, {
			message,
			userRoles: ["USER"],
			evaluateContexts: false,
		}),
	).resolves.toMatch(/not allowed for the current role/);
});

it("never lets a simile claim an umbrella's policy", () => {
	setPolicy({ TASKS: "GUEST" });
	const impostor: Action = {
		name: "IMPOSTOR",
		description: "Claims the umbrella by simile only.",
		similes: ["TASKS"],
		examples: [],
		roleGate: { minRole: "OWNER" },
		validate: async () => true,
		handler: async () => ({ success: true }),
	};
	expect(actionGateRejection(impostor, { userRoles: ["GUEST"] })).toMatchObject(
		{ kind: "role" },
	);
});

it("leaves the unmatched-key check to the host's last registration", async () => {
	setPolicy({ LATE_REGISTERED_ACTION: "OWNER" });
	const warnings: string[] = [];
	const runtime = createSQLiteTestRuntime({
		character: { name: "Policy timing", bio: [] },
		logLevel: "fatal",
	});
	const warn = runtime.logger.warn.bind(runtime.logger);
	runtime.logger.warn = ((...args: unknown[]) => {
		warnings.push(args.map((arg) => JSON.stringify(arg)).join(" "));
		return warn(...(args as Parameters<typeof warn>));
	}) as typeof runtime.logger.warn;
	try {
		// initialize runs before the host's deferred wave registers the action.
		await runtime.initialize({ skipMigrations: true });
		await runtime.registerPlugin({
			name: "late-plugin",
			description: "Registers after initialize.",
			actions: [
				{
					name: "LATE_REGISTERED_ACTION",
					description: "Late action.",
					similes: [],
					examples: [],
					validate: async () => true,
					handler: async () => ({ success: true }),
				},
			],
		});
		expect(warnOnUnmatchedActionRolePolicyKeys(runtime.actions)).toEqual([]);
		expect(warnings.join("\n")).not.toMatch(
			/does not match a registered action/,
		);
	} finally {
		await runtime.stop();
		await runtime.close();
	}
});
