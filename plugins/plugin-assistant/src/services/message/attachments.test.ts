/**
 * MessageAttachments audio/video enrichment: without a TRANSCRIPTION handler
 * the bytes are never fetched and the attachment carries the transcription
 * unavailable marker; with one, the fetched bytes are transcribed.
 * Deterministic: a stubbed runtime fetch over a local media URL, no network.
 */

import {
  ContentType,
  type IAgentRuntime,
  type Media,
  ModelType,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { NO_TRANSCRIPTION_MODEL } from "./attachment-input.ts";
import { MessageAttachments } from "./attachments.ts";

function makeRuntime(transcribe?: () => string) {
  const fetch = vi.fn(
    async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "video/quicktime" },
      }),
  );
  const useModel = vi.fn(async () => transcribe?.());
  const runtime = {
    getModel: (type: string) =>
      type === ModelType.TRANSCRIPTION ? transcribe : undefined,
    getSetting: () => null,
    useModel,
    fetch,
    reportError: vi.fn(),
    logger: { debug: vi.fn(), warn: vi.fn() },
  } as unknown as IAgentRuntime;
  return { runtime, fetch, useModel };
}

const video: Media = {
  id: "mov-1",
  url: "/api/media/clip.mov",
  title: "clip.mov",
  source: "Video",
  contentType: ContentType.VIDEO,
  description:
    "A video the agent cannot watch: video processing is not available on this deployment",
  text: "",
};

describe("MessageAttachments audio/video enrichment", () => {
  it.each([
    video,
    {
      ...video,
      id: "m4a-1",
      url: "/api/media/clip.m4a",
      contentType: ContentType.AUDIO,
    },
  ])(
    "skips the download and marks transcription unavailable without a TRANSCRIPTION handler ($contentType)",
    async (attachment) => {
      const { runtime, fetch, useModel } = makeRuntime();
      const [processed] = await new MessageAttachments().processAttachments(
        runtime,
        [attachment],
      );

      expect(fetch).not.toHaveBeenCalled();
      expect(useModel).not.toHaveBeenCalled();
      expect(processed.notProcessed).toBe(NO_TRANSCRIPTION_MODEL);
      expect(processed.enrichmentFailure).toEqual({
        phase: "transcribe",
        code: "unavailable",
        retryable: false,
      });
    },
  );

  it("transcribes the fetched bytes when a TRANSCRIPTION handler exists", async () => {
    const { runtime, fetch, useModel } = makeRuntime(
      () => "hello from the clip",
    );
    const [processed] = await new MessageAttachments().processAttachments(
      runtime,
      [video],
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(useModel).toHaveBeenCalledWith(
      ModelType.TRANSCRIPTION,
      Buffer.from([1, 2, 3]),
    );
    expect(processed.text).toBe("hello from the clip");
  });
});
