import {
  AgentRuntime,
  getDirectActionRoutingRules,
  type Memory,
  type ResponseHandlerEvaluatorContext,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_RESPONSE_HANDLER_EVALUATORS,
  resolveEligibleDirectActionRoutes,
} from "../../plugin-assistant/src/services/message/stage1-evaluators";
import { notesPlugin } from "./plugin";

const request =
  "Create a note with exactly these two lines:\nQA latest regression\nThe verification word is cobalt.";
async function context(
  actions = notesPlugin.actions ?? [],
): Promise<ResponseHandlerEvaluatorContext> {
  const runtime = new AgentRuntime({
    character: { name: "Notes routing", bio: [] },
    logLevel: "fatal",
  });
  for (const action of actions) runtime.registerAction(action);
  await notesPlugin.init?.({}, runtime);
  return {
    runtime,
    message: {
      content: { text: request, source: "client_chat", channelType: "DM" },
    } as Memory,
    state: { text: "", values: {}, data: {} },
    messageHandler: {
      processMessage: "RESPOND",
      thought: "",
      plan: {
        contexts: ["simple"],
        reply: "I can't save without a renderer.",
        simple: true,
      },
    },
    availableContexts: [],
    userRoles: ["OWNER"],
  };
}
describe("Notes creation capability routing", () => {
  it("overrides the captured renderer-denial route through the registered backend capability", async () => {
    const ctx = await context();
    const routes = await resolveEligibleDirectActionRoutes(ctx);
    expect(routes.map((r) => r.action.name)).toContain("NOTES_CREATE");
    const evaluator = BUILTIN_RESPONSE_HANDLER_EVALUATORS.find(
      (e) => e.name === "core.direct_registered_capability_request",
    );
    expect(evaluator).toBeDefined();
    if (!evaluator) throw new Error("Missing registered routing evaluator");
    const patch = await evaluator.evaluate(ctx);
    expect(patch).toMatchObject({
      requiresTool: true,
      clearReply: true,
      addContexts: ["notes"],
      addCandidateActions: ["NOTES_CREATE"],
    });
  });
  it.each([
    "Please create a note titled Test with body Hello.",
    "Save a note: Hello.",
    "Add a new note: Hello.",
    "Create a note titled Reminders with body Hello.",
    // Battery P7a phrasings: a dated dictation is still a note.
    "jot this down: get a birthday card saturday",
    "can u make a note to get a birthday card on saturday",
    "note for me: get a birthday card saturday",
    "Could you jot it down?",
    "write that down",
    "Please take a quick note: call the plumber",
    "note to self: renew passport friday",
    "can you save a note: Hello.",
  ])("recognizes a direct creation request: %s", async (text) => {
    const ctx = await context();
    const route = getDirectActionRoutingRules(ctx.runtime).find(
      (r) => r.id === "notes.create",
    );
    expect(route?.matches(text)).toBe(true);
  });
  it.each([
    "Don't create a note.",
    "Explain how to create a note.",
    "The user said create a note.",
    "Read my notes.",
    "Delete a note.",
    "Create a story about notes.",
    "Write a note to Shaw.",
    "Note to Shaw: the build is green.",
    "Don't jot this down.",
    "Explain how to make a note.",
    "The user said jot this down.",
    "Jot down some ideas for my essay.",
    "Take note of the deadline.",
    "Can you make a note-taking app?",
    "can you take notes during the meeting?",
    // A reminder or calendar request is not a note, even beside note wording.
    "remind me to get a birthday card saturday",
    "can u remind me to get a birthday card on saturday",
    "set a reminder to get a birthday card saturday",
    "make a note to remind me to get a birthday card saturday",
    "jot this down and put it on my calendar: dentist friday",
  ])("does not claim adjacent or reported work: %s", async (text) => {
    const ctx = await context();
    const route = getDirectActionRoutingRules(ctx.runtime).find(
      (r) => r.id === "notes.create",
    );
    expect(route).toBeDefined();
    if (!route) throw new Error("Missing Notes creation routing rule");
    expect(route.matches(text)).toBe(false);
  });
  it.each([
    "jot this down: get a birthday card saturday",
    "can u make a note to get a birthday card on saturday",
    "note for me: get a birthday card saturday",
  ])(
    "adds Notes creation to a dated dictation Stage 1 sent to tasks: %s",
    async (text) => {
      // Captured P7a shape: contexts tasks+simple, a pending "jotted down"
      // reply and no candidates, so the planner never saw NOTES_*.
      const ctx = await context();
      ctx.message.content.text = text;
      ctx.messageHandler.plan = {
        contexts: ["tasks", "simple"],
        reply: 'ok. "get a birthday card saturday" is jotted down.',
        replyEffectStatus: "pending",
      };
      const evaluator = BUILTIN_RESPONSE_HANDLER_EVALUATORS.find(
        (e) => e.name === "core.direct_registered_capability_request",
      );
      if (!evaluator) throw new Error("Missing registered routing evaluator");
      expect(await evaluator.shouldRun(ctx)).toBe(true);
      expect(await evaluator.evaluate(ctx)).toMatchObject({
        requiresTool: true,
        clearReply: true,
        addContexts: ["notes"],
        addCandidateActions: ["NOTES_CREATE"],
      });
    },
  );
  it("keeps owner permission and capability availability gates", async () => {
    const ctx = await context();
    expect(
      await resolveEligibleDirectActionRoutes({ ...ctx, userRoles: ["USER"] }),
    ).toEqual([]);
    expect(await resolveEligibleDirectActionRoutes(await context([]))).toEqual(
      [],
    );
  });
  it("routes the captured explicit read through the current-record reader", async () => {
    const ctx = await context();
    ctx.message.content.text = "Read the note titled QA latest regression.";
    const routes = await resolveEligibleDirectActionRoutes(ctx);
    expect(routes.map((r) => r.action.name)).toEqual(["NOTES_LIST"]);
    expect(
      await resolveEligibleDirectActionRoutes({ ...ctx, userRoles: ["USER"] }),
    ).toEqual([]);
  });
  it.each([
    "What did I just write?",
    "Explain how to read notes.",
    "The user said read my notes.",
    "Read a story about notes.",
  ])("leaves ordinary recall and noncommands unchanged: %s", async (text) => {
    const ctx = await context();
    ctx.message.content.text = text;
    expect(await resolveEligibleDirectActionRoutes(ctx)).toEqual([]);
  });
});
