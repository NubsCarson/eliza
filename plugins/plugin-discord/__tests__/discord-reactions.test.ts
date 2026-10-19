import { ChannelType, createUniqueUuid, type UUID } from "@elizaos/core";
import type { MessageReaction, User } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
	handleReaction,
	type ReactionServiceInternals,
} from "../discord-reactions";

const BOT_ID = "990000000000000001";
const MEMBER_ID = "990000000000000002";
const STATUS_BOT_ID = "990000000000000003";
const GUILD_ID = "870000000000000001";

function makeService(
	reactionNotifications?: "off" | "own" | "all" | "allowlist",
) {
	const runtime = {
		agentId: "00000000-0000-0000-0000-000000000001" as UUID,
		getSetting: () => undefined,
		ensureConnection: vi.fn(),
		emitEvent: vi.fn(),
		logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	};
	const service: ReactionServiceInternals = {
		runtime: runtime as unknown as ReactionServiceInternals["runtime"],
		resolveDiscordEntityId: (userId) =>
			createUniqueUuid(runtime as never, userId),
		isOwnerAliasedDiscordUser: () => false,
		getChannelType: async () => ChannelType.GROUP,
		guildEntries: reactionNotifications
			? { [GUILD_ID]: { reactionNotifications, users: [STATUS_BOT_ID] } }
			: undefined,
	};
	return { runtime, service };
}

function reactionOn(authorId: string) {
	return {
		partial: false,
		client: { user: { id: BOT_ID } },
		emoji: { name: "⏳", id: null },
		message: {
			id: "890000000000000001",
			content: "ship it",
			author: { id: authorId, username: "author", displayName: "Author" },
			channel: { id: "880000000000000001", name: "general" },
			guild: { id: GUILD_ID, name: "Guild", ownerId: MEMBER_ID },
		},
	} as unknown as MessageReaction;
}

const statusBot = {
	id: STATUS_BOT_ID,
	partial: false,
	bot: true,
	username: "statusbot",
	globalName: null,
	displayName: "statusbot",
	tag: "statusbot",
} as unknown as User;

const member = {
	id: MEMBER_ID,
	partial: false,
	bot: false,
	username: "member",
	globalName: null,
	displayName: "member",
	tag: "member",
} as unknown as User;

describe("handleReaction", () => {
	it.each([
		{
			target: "another user's message",
			authorId: MEMBER_ID,
			outcome: "dropped",
			calls: 0,
		},
		{
			target: "the bot's own message",
			authorId: BOT_ID,
			outcome: "emitted",
			calls: 1,
		},
	])(
		"by default, a reaction on $target is $outcome",
		async ({ authorId, calls }) => {
			const { runtime, service } = makeService();

			await handleReaction(service, reactionOn(authorId), member, "add");

			expect(runtime.emitEvent).toHaveBeenCalledTimes(calls);
		},
	);

	it.each(["own", "all", "allowlist"] as const)(
		"drops a bot's reaction in %s mode",
		async (mode) => {
			const { runtime, service } = makeService(mode);

			await handleReaction(service, reactionOn(BOT_ID), statusBot, "add");

			expect(runtime.ensureConnection).not.toHaveBeenCalled();
			expect(runtime.emitEvent).not.toHaveBeenCalled();
		},
	);

	it("quotes the reacted-to message without escape characters", async () => {
		const { runtime, service } = makeService();

		await handleReaction(service, reactionOn(BOT_ID), member, "add");

		expect(runtime.emitEvent.mock.calls[0][1].message.content.text).toBe(
			'*Added <⏳> to: "ship it"*',
		);
	});

	it("names a reactor without a global name by its own account", async () => {
		const { runtime, service } = makeService();

		await handleReaction(service, reactionOn(BOT_ID), member, "add");

		expect(runtime.ensureConnection.mock.calls[0][0]).toMatchObject({
			userId: MEMBER_ID,
			userName: "member",
			name: "member",
		});
		expect(runtime.emitEvent.mock.calls[0][1].message.metadata).toMatchObject({
			entityName: "member",
			entityUserName: "member",
		});
	});
});
