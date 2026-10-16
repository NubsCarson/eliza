import {
  bindTaskExtractionContext,
  type ContextObject,
  type IAgentRuntime,
  type Memory,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { buildCadenceFromLlmParams } from "../life.js";
import {
  buildTaskCreatePlan,
  extractTaskCreatePlanWithLlm,
} from "./extract-task-plan.js";
import { TASK_CREATE_PLAN_PARAMETER } from "./task-create-plan-parameter.js";

describe("buildTaskCreatePlan field normalization", () => {
  it("normalizes cadence casing and window whitespace like the update path", () => {
    const plan = buildTaskCreatePlan({
      mode: "create",
      requestKind: "reminder",
      title: "Stretch",
      cadenceKind: "Weekly",
      windows: [" morning "],
      weekdays: [1, 3],
    });

    expect(plan?.cadenceKind).toBe("weekly");
    expect(plan?.windows).toEqual(["morning"]);
    if (!plan) throw new Error("expected a create plan");
    expect(buildCadenceFromLlmParams(plan)?.cadence).toEqual({
      kind: "weekly",
      weekdays: [1, 3],
      windows: ["morning"],
    });
  });

  it("keeps a padded window on create instead of falling back to morning", () => {
    const plan = buildTaskCreatePlan({
      mode: "create",
      requestKind: "reminder",
      title: "Journal",
      cadenceKind: "daily",
      windows: [" evening "],
    });

    if (!plan) throw new Error("expected a create plan");
    expect(buildCadenceFromLlmParams(plan)?.cadence).toEqual({
      kind: "daily",
      windows: ["evening"],
    });
  });
});

describe("extractTaskCreatePlanWithLlm context restore", () => {
  it("gives the planner's selected dialogue once when the extractor asks to restore", async () => {
    const message: Memory = {
      id: crypto.randomUUID() as UUID,
      roomId: crypto.randomUUID() as UUID,
      entityId: crypto.randomUUID() as UUID,
      content: { text: "remind me about it at 5pm" },
    };
    const dialogue = (id: string, content: string) => ({
      id,
      type: "segment" as const,
      source: "prior-dialogue",
      segment: { id, label: "prior_message:user", content, stable: false },
    });
    const original: ContextObject = {
      id: message.id as string,
      metadata: { messageId: message.id, roomId: message.roomId },
      events: [
        dialogue("old", "The dentist moved to Friday."),
        dialogue("picked", "Selected: dentist appointment reminder"),
      ],
    };
    const projected: ContextObject = {
      ...original,
      events: original.events.filter((event) => event.id !== "old"),
    };
    const state: State = {
      text: "",
      values: {
        selectedActionConversation: JSON.stringify(projected.events),
      },
      data: {},
    };
    bindTaskExtractionContext(state, message, original, projected);
    const plan = {
      mode: "respond",
      response: "What time?",
      requestKind: null,
      title: null,
    };
    const useModel = vi
      .fn()
      .mockResolvedValueOnce('{"restoreContext":true}')
      .mockResolvedValueOnce(JSON.stringify(plan));
    const runtime = {
      character: { name: "Eliza", bio: [] },
      useModel,
    } as unknown as IAgentRuntime;

    await extractTaskCreatePlanWithLlm({
      runtime,
      intent: "remind me about it at 5pm",
      state,
      message,
    });

    expect(useModel).toHaveBeenCalledTimes(2);
    const restored = useModel.mock.calls[1][1].prompt as string;
    expect(restored).toContain("The dentist moved to Friday.");
    expect(
      restored.split("Selected: dentist appointment reminder").length - 1,
    ).toBe(1);
    expect(restored).not.toContain("Complete stored conversation and state");
  });
});

describe("createPlan field guide", () => {
  it("gives the extractor and the native tool the same per-field rules", async () => {
    const useModel = vi.fn().mockResolvedValue(
      JSON.stringify({
        mode: "respond",
        response: "What time?",
        requestKind: null,
        title: null,
      }),
    );
    await extractTaskCreatePlanWithLlm({
      runtime: {
        character: { name: "Eliza", bio: [] },
        useModel,
      } as unknown as IAgentRuntime,
      intent: "remind me tomorrow at 10am to call mom",
      state: undefined,
    });

    const prompt = useModel.mock.calls[0][1].prompt as string;
    const timeOfDay =
      '- timeOfDay: the clock time the owner sets for it, as HH:MM 24h, also alongside a due selector ("tomorrow at 10am" -> dueInDays 1, timeOfDay "10:00").';
    expect(prompt).toContain(timeOfDay);
    expect(TASK_CREATE_PLAN_PARAMETER.description).toContain(timeOfDay);
    expect(prompt).toContain("otherwise null. title: 2-5 words.");
    expect(TASK_CREATE_PLAN_PARAMETER.description).toContain(
      "otherwise unspecified. title: 2-5 words.",
    );
  });
});
