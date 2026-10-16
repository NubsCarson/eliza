import { describe, expect, it } from "vitest";
import { looksLikeMediaGenerationRequest } from "./direct-action-heuristics.ts";
import { inferDirectCurrentRequestCandidateInference } from "./stage1-reply-policy.ts";

const ACTIONS = [
  { name: "REPLY" },
  { name: "GENERATE_MEDIA" },
  { name: "SHELL" },
  { name: "WEB_SEARCH" },
  { name: "TASKS" },
];

describe("media-generation direct candidate", () => {
  it.each([
    "make me a pixel-art castle image",
    "generate a picture of a lighthouse",
    "damn i didnt even see the watermark, can you try to remake the image without it",
    "regenerate that picture without the text",
    "redo the logo in blue",
    "re-render the wallpaper at 4k",
    "recreate this photo as a watercolor painting",
    "redraw the sticker with a bigger smile",
  ])(
    "treats a generation or re-generation verb on a visual noun as an ask: %s",
    (text) => {
      expect(looksLikeMediaGenerationRequest(text)).toBe(true);
    },
  );

  it.each([
    "can you try urself with image gen?",
    "use image gen for it",
    "try image generation",
    "run it through the image generator",
    "please use the img gen for this one",
    "could you just do it with image gen",
    "ok, try the video generator",
  ])("treats a request that names the generator as an ask: %s", (text) => {
    expect(looksLikeMediaGenerationRequest(text)).toBe(true);
  });

  it.each([
    "do you have image gen?",
    "how does image gen work?",
    "what image generator do you use?",
    "is image gen expensive?",
    "what do you use for image gen?",
    "did you try image gen?",
    "don't use image gen, just describe it",
  ])("keeps capability questions about the generator in chat: %s", (text) => {
    expect(looksLikeMediaGenerationRequest(text)).toBe(false);
  });

  it.each([
    "create a todo",
    "draw up a plan",
    "make a reminder",
    "redo my todo list",
    "remake the plan",
    "recreate the calendar event",
    "regenerate the api key",
  ])("requires a visual noun for generation and re- verbs: %s", (text) => {
    expect(looksLikeMediaGenerationRequest(text)).toBe(false);
  });

  it.each([
    "can you try to remake the image without it",
    "can you try urself with image gen?",
    "run it through the image generator",
  ])(
    "resolves the registered media action as the direct candidate: %s",
    (text) => {
      expect(
        inferDirectCurrentRequestCandidateInference(ACTIONS, text),
      ).toEqual({
        names: ["GENERATE_MEDIA"],
        kind: "media-generation",
      });
    },
  );

  it("yields no candidate when no media action is registered", () => {
    expect(
      inferDirectCurrentRequestCandidateInference(
        ACTIONS.filter((action) => action.name !== "GENERATE_MEDIA"),
        "can you try urself with image gen?",
      ),
    ).toEqual({ names: [], kind: null });
  });
});
