/** Operator role policy on an umbrella gates its promoted virtual actions. */
import { afterEach, expect, it, vi } from "vitest";
import { promoteSubactionsToActions } from "../src/actions/promote-subactions";
import {
	actionGateRejection,
	resolveActionGateFailure,
} from "../src/runtime/action-gate";
import { _resetActionRolePolicyCacheForTests } from "../src/runtime/action-role-policy";
import type { Action } from "../src/types/components";
import type { Memory } from "../src/types/memory";
import type { UUID } from "../src/types/primitives";
import type { IAgentRuntime } from "../src/types/runtime";

function setPolicy(policy: Record<string, string>): void {
	vi.stubEnv("ACTION_ROLE_POLICY", JSON.stringify(policy));
	_resetActionRolePolicyCacheForTests();
}

afterEach(() => {
	vi.unstubAllEnvs();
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
	if (!spawn) throw new Error("TASKS_SPAWN_AGENT was not promoted");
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
