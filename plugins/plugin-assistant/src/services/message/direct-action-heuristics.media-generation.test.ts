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
    "can you recreate that pic without the watermark",
    "remake the video without the watermark",
    "make me a video of a lighthouse",
    "generate a short clip of a cat",
    "can you make a song about frogs",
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
    "remilio nubilio (@1490833425802854491) can you try urself with image gen?",
    "<@1234567890> use image gen",
    "@remilio nubilio use image gen",
    "ok do it with image gen",
    "lol try image gen",
    "give it a shot with image gen",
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
    "don't just use image gen for everything",
    "so basically, use image gen is what ur saying?",
  ])("keeps capability questions about the generator in chat: %s", (text) => {
    expect(looksLikeMediaGenerationRequest(text)).toBe(false);
  });

  it.each([
    "try image gen if you're bored, i'm going to bed",
    "use image gen sparingly, it costs credits",
    "can u try image gen or is it down",
    "ok, run the image generator benchmark tomorrow",
    "can you run the video generation tests",
    "lol just use the image gen channel for that",
    "ok, use of image gen is banned here btw",
    "> can you try urself with image gen?\nthat's what he said lol",
    'someone asked "can you try urself with image gen?" earlier, ignore it',
  ])(
    "requires the generator noun to end a request-shaped clause: %s",
    (text) => {
      expect(looksLikeMediaGenerationRequest(text)).toBe(false);
    },
  );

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
    "recreate the docker image",
    "can you regenerate the docker image tag",
    "remake the image upload endpoint so it streams",
    "redo the image alt text",
    "regenerate the photo thumbnails cache",
    "could you redo the logo section of the readme",
    "regenerate types for the image service",
    "redo it, the image was cropped wrong in the PR",
    "regenerate the image description, it was wrong",
    "make the image bigger in the doc",
    "make the profile picture field optional",
    "create an image bucket on r2",
  ])(
    "requires the media noun to head its phrase, not modify another noun: %s",
    (text) => {
      expect(looksLikeMediaGenerationRequest(text)).toBe(false);
    },
  );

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
