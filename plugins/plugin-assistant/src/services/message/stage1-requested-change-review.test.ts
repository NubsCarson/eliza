import type {
  IAgentRuntime,
  Memory,
  ResponseHandlerFieldContext,
  ResponseHandlerFieldEvaluator,
  State,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { notesRequestEffectField } from "../../../../plugin-notes/src/request-effect.ts";
import {
  getStage1RequestedChange,
  getStage1RequestedChangeReview,
} from "./stage1-generation.ts";

const context = {
  runtime: {} as IAgentRuntime,
  message: { content: { text: "make a note" } } as Memory,
  state: {} as State,
  senderRole: "OWNER",
  turnSignal: new AbortController().signal,
} as ResponseHandlerFieldContext;
const fields = [notesRequestEffectField] as ResponseHandlerFieldEvaluator[];
const active = ["notesRequestEffect"];
const create = {
  classification: "mutation_requested",
  operations: ["create"],
};
const handBack: Record<string, unknown> = {
  shouldRespond: "RESPOND",
  contexts: [],
  intents: [],
  contextRequests: [],
  replyText: "noted: buy batteries for the tv remote.",
  replyEffectStatus: "non_applied",
  notesRequestEffect: create,
};

describe("getStage1RequestedChange", () => {
  it("returns the explicit change an active field classifies", () => {
    expect(getStage1RequestedChange(handBack, fields, active, context)).toEqual(
      { field: "notesRequestEffect", operations: ["create"] },
    );
  });

  it.each([
    ["a read", { classification: "read_only", operations: ["list"] }],
    [
      "a contradictory classification",
      { classification: "mutation_requested", operations: ["list"] },
    ],
    ["a legacy scalar", "mutation_requested"],
    ["no operations", { classification: "mutation_requested", operations: [] }],
  ])("ignores %s", (_label, value) => {
    expect(
      getStage1RequestedChange(
        { ...handBack, notesRequestEffect: value },
        fields,
        active,
        context,
      ),
    ).toBeUndefined();
  });

  it("ignores an inactive field and a parse that throws", () => {
    expect(
      getStage1RequestedChange(handBack, fields, [], context),
    ).toBeUndefined();
    const throwing = {
      ...notesRequestEffectField,
      parse: () => {
        throw new Error("bad");
      },
    } as ResponseHandlerFieldEvaluator;
    expect(
      getStage1RequestedChange(handBack, [throwing], active, context),
    ).toBeUndefined();
  });
});

describe("getStage1RequestedChangeReview", () => {
  const change = { field: "notesRequestEffect", operations: ["create"] };

  it.each(["none", "non_applied"])(
    "reviews a terminal %s reply once a change is classified",
    (status) => {
      const review = getStage1RequestedChangeReview(
        { ...handBack, replyEffectStatus: status },
        change,
      );
      expect(review).toContain("response_contract_review:");
      expect(review).toContain("notesRequestEffect: create");
      expect(review).toContain(`replyEffectStatus=${status}`);
    },
  );

  it.each([
    "noted.",
    "got it, noted.",
    "i'll remember that",
    "what should the note say?",
  ])("does not depend on the reply wording: %s", (replyText) => {
    expect(
      getStage1RequestedChangeReview({ ...handBack, replyText }, change),
    ).toContain("response_contract_review:");
  });

  it("reads reply parts as a reply", () => {
    expect(
      getStage1RequestedChangeReview(
        { ...handBack, replyText: [{ kind: "text", value: "noted." }] },
        change,
      ),
    ).toBeDefined();
  });

  it.each([
    ["no classified change", {}, undefined],
    ["pending work", { replyEffectStatus: "pending" }, change],
    ["an applied claim", { replyEffectStatus: "applied" }, change],
    ["a tool requirement", { requiresTool: true }, change],
    ["pending intents", { intents: ["Create the note"] }, change],
    ["a context read", { contextRequests: ["FACTS"] }, change],
    ["an empty reply", { replyText: "  " }, change],
    ["empty reply parts", { replyText: [{ kind: "text", value: "" }] }, change],
    ["STOP", { shouldRespond: "STOP" }, change],
    ["IGNORE", { shouldRespond: "IGNORE" }, change],
  ])("does not review %s", (_label, patch, requested) => {
    expect(
      getStage1RequestedChangeReview({ ...handBack, ...patch }, requested),
    ).toBeUndefined();
  });
});
