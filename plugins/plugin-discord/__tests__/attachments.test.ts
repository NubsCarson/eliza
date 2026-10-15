/**
 * AttachmentManager inbound media: images and videos the deployment cannot
 * describe get stubs that name the agent-side gap (and that canonical
 * attachment text treats as unreadable), and every video/* type with a
 * TRANSCRIPTION handler goes through audio extraction. Deterministic: the
 * byte fetch and ffmpeg extraction are stubbed, no network or model.
 */

import {
	ContentType,
	canonicalAttachmentText,
	type IAgentRuntime,
	type Media,
	ModelType,
} from "@elizaos/core";
import type { Attachment as DiscordAttachment } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { AttachmentManager } from "../attachments.ts";

vi.mock("@elizaos/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@elizaos/core")>()),
	resolveAttachmentBytes: vi.fn(async () => ({
		buffer: Buffer.from("video-bytes"),
		contentType: "video/quicktime",
	})),
}));

function makeRuntime(
	options: {
		models?: Partial<Record<string, (...args: unknown[]) => unknown>>;
		settings?: Record<string, string>;
	} = {},
) {
	const useModel = vi.fn(async (type: string, input: unknown) => {
		const handler = options.models?.[type];
		if (!handler) throw new Error(`No handler found for ${type}`);
		return handler(input);
	});
	const runtime = {
		agentId: "00000000-0000-0000-0000-0000000000a9",
		getSetting: (key: string) => options.settings?.[key] ?? null,
		getModel: (type: string) => options.models?.[type],
		getService: () => null,
		useModel,
		logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	} as unknown as IAgentRuntime;
	return { runtime, useModel };
}

function discordAttachment(
	id: string,
	name: string,
	contentType: string,
): DiscordAttachment {
	return {
		id,
		name,
		contentType,
		url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
	} as unknown as DiscordAttachment;
}

const IMAGE_UNAVAILABLE =
	"An image the agent cannot see: image recognition is not available on this deployment";
const VIDEO_UNAVAILABLE =
	"A video the agent cannot watch: video processing is not available on this deployment";

describe("AttachmentManager", () => {
	it("marks an image as unseen by the agent when no IMAGE_DESCRIPTION handler is registered", async () => {
		const { runtime } = makeRuntime();
		const media = await new AttachmentManager(runtime).processAttachment(
			discordAttachment("img-1", "photo.png", "image/png"),
		);

		expect(media?.description).toBe(IMAGE_UNAVAILABLE);
		expect(canonicalAttachmentText(media as Media)).toBe("");
	});

	it("marks an image as failed on the agent side when the description model fails", async () => {
		const { runtime } = makeRuntime({
			models: {
				[ModelType.IMAGE_DESCRIPTION]: () => {
					throw new Error("Select a configured application product");
				},
			},
		});
		const media = await new AttachmentManager(runtime).processAttachment(
			discordAttachment("img-2", "photo.png", "image/png"),
		);

		expect(media?.description).toBe(
			"An image the agent could not see: image description failed on the agent side",
		);
		expect(canonicalAttachmentText(media as Media)).toBe("");
	});

	it("skips the description model when DISABLE_IMAGE_DESCRIPTION is set", async () => {
		const { runtime, useModel } = makeRuntime({
			models: {
				[ModelType.IMAGE_DESCRIPTION]: () => ({
					title: "t",
					description: "d",
				}),
			},
			settings: { DISABLE_IMAGE_DESCRIPTION: "true" },
		});
		const media = await new AttachmentManager(runtime).processAttachment(
			discordAttachment("img-3", "photo.png", "image/png"),
		);

		expect(useModel).not.toHaveBeenCalled();
		expect(media?.description).toBe(IMAGE_UNAVAILABLE);
	});

	it("marks a .mov as unwatchable when no TRANSCRIPTION handler or video service exists", async () => {
		const { runtime, useModel } = makeRuntime();
		const media = await new AttachmentManager(runtime).processAttachment(
			discordAttachment("mov-1", "clip.mov", "video/quicktime"),
		);

		expect(useModel).not.toHaveBeenCalled();
		expect(media).toMatchObject({
			title: "Video Attachment",
			contentType: ContentType.VIDEO,
			description: VIDEO_UNAVAILABLE,
		});
		expect(canonicalAttachmentText(media as Media)).toBe("");
	});

	it("transcribes a .mov through audio extraction when a TRANSCRIPTION handler exists", async () => {
		const extract = vi
			.spyOn(
				AttachmentManager.prototype as unknown as {
					extractAudioFromVideo: (data: Uint8Array) => Promise<Buffer>;
				},
				"extractAudioFromVideo",
			)
			.mockResolvedValue(Buffer.from("mp3-bytes"));
		const { runtime, useModel } = makeRuntime({
			models: { [ModelType.TRANSCRIPTION]: () => "hello from the clip" },
		});
		const media = await new AttachmentManager(runtime).processAttachment(
			discordAttachment("mov-2", "clip.mov", "video/quicktime"),
		);

		expect(extract).toHaveBeenCalledWith(Buffer.from("video-bytes"));
		expect(useModel).toHaveBeenCalledWith(
			ModelType.TRANSCRIPTION,
			Buffer.from("mp3-bytes"),
		);
		expect(media).toMatchObject({
			contentType: ContentType.VIDEO,
			text: "hello from the clip",
		});
	});
});
