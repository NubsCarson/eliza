/**
 * The resolveActionArgs extraction prompt carries the dialogue the planner
 * selected for the action, else only the conversation the state holds; it
 * never reads the room from storage. Drives a real initialized runtime over
 * the in-memory SQLite adapter.
 */

import { expect, it } from "vitest";
import { resolveActionArgs } from "../src/actions/resolve-action-args";
import { createCharacter } from "../src/character";
import { ModelType } from "../src/types/model.js";
import { ChannelType } from "../src/types/primitives";
import type { State } from "../src/types/state.js";
import { stringToUuid } from "../src/utils/string-to-uuid.js";
import { createInitializedRuntime } from "./initialized-runtime";

const STORED = "stored-only room line";
const IN_STATE = "line the composed state holds";
const SELECTED = "line the planner selected";

async function extractionPrompt(
	name: string,
	values: State["values"],
): Promise<string> {
	const runtime = await createInitializedRuntime({
		character: createCharacter({ name }),
	});
	const roomId = stringToUuid(`${name}-room`);
	await runtime.ensureConnection({
		entityId: runtime.agentId,
		roomId,
		worldId: stringToUuid(`${name}-world`),
		channelId: roomId,
		source: "test",
		type: ChannelType.SELF,
	});
	await runtime.createMemory(
		{ entityId: runtime.agentId, roomId, content: { text: STORED } },
		"messages",
	);
	const prompts: string[] = [];
	runtime.registerModel(
		ModelType.TEXT_LARGE,
		async (_runtime, params) => {
			prompts.push(String((params as { prompt?: unknown }).prompt));
			return JSON.stringify({ subaction: "list", confidence: 1 });
		},
		"test",
	);
	const result = await resolveActionArgs({
		runtime,
		message: { entityId: runtime.agentId, roomId, content: { text: "show" } },
		state: { values, data: {}, text: "" },
		actionName: "ITEMS",
		subactions: {
			list: {
				description: "List items.",
				descriptionCompressed: "list",
				required: [],
			},
		},
	});
	expect(result).toMatchObject({ ok: true, subaction: "list" });
	expect(prompts).toHaveLength(1);
	return prompts[0];
}

it("reads only the state when the planner selected no dialogue", async () => {
	const prompt = await extractionPrompt("no-selection", {
		recentMessages: IN_STATE,
	});
	expect(prompt).toContain(IN_STATE);
	expect(prompt).not.toContain(STORED);
});

it("reads the planner's selected dialogue when there is one", async () => {
	const prompt = await extractionPrompt("selection", {
		recentMessages: IN_STATE,
		selectedActionConversation: JSON.stringify([
			{ type: "segment", id: "s1", segment: { content: SELECTED } },
		]),
	});
	expect(prompt).toContain(SELECTED);
	expect(prompt).not.toContain(IN_STATE);
	expect(prompt).not.toContain(STORED);
});
