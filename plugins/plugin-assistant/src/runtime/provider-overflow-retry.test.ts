/** A provider length rejection re-dispatches the planner once with each provider's declared overflowText. */

import {
  type ContextEvent,
  type ContextObject,
  type PlannerRuntime,
  PROVIDER_CONTEXT_OVERFLOW,
  type State,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { appendStateProviderEvents } from "../services/message/dialogue-context.ts";
import { plannerToolCall } from "./__tests__/planner-fixtures.ts";
import { runPlannerLoop } from "./planner-loop.ts";

const FULL_HISTORY = "FULL CROSS-ROOM HISTORY BODY";
const MANIFEST = "ROOM MANIFEST WITH READ CONTRACT";

/** The planner context composed from the provider's state result. */
function contextWith(overflowText?: string): ContextObject {
  const events: ContextEvent[] = [];
  appendStateProviderEvents(events, {
    values: {},
    text: "",
    data: {
      providers: {
        "recent-conversations": {
          text: FULL_HISTORY,
          ...(overflowText ? { overflowText } : {}),
        },
      },
    },
  } as unknown as State);
  return { id: "provider-overflow-retry", events } as ContextObject;
}

function lengthRejection(): Error {
  return Object.assign(
    new Error(
      "Please reduce the length of the messages or completion. Current length is 202427 while limit is 131072",
    ),
    { name: "AI_APICallError", statusCode: 400 },
  );
}

async function run(context: ContextObject, rejections: number) {
  const prompts: string[] = [];
  const runtime: PlannerRuntime = {
    useModel: async (_type, params) => {
      prompts.push(JSON.stringify(params));
      if (prompts.length > 3) throw new Error("Unexpected extra model call");
      if (prompts.length <= rejections) throw lengthRejection();
      return plannerToolCall("REPLY", { text: "done." });
    },
  };
  const outcome = runPlannerLoop({
    runtime,
    context,
    executeToolCall: async () => {
      throw new Error("Unexpected effect");
    },
    evaluate: async () => ({
      success: true,
      decision: "FINISH",
      messageToUser: "done.",
    }),
  });
  return { outcome, prompts };
}

describe("planner provider context overflow", () => {
  it("dispatches once more with the provider's retrieval form", async () => {
    const { outcome, prompts } = await run(contextWith(MANIFEST), 1);
    await outcome;
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(FULL_HISTORY);
    expect(prompts[0]).not.toContain(MANIFEST);
    expect(prompts[1]).toContain(MANIFEST);
    expect(prompts[1]).not.toContain(FULL_HISTORY);
  });

  it("keeps a rejection of the substituted input terminal", async () => {
    const { outcome, prompts } = await run(contextWith(MANIFEST), 2);
    await expect(outcome).rejects.toMatchObject({
      code: PROVIDER_CONTEXT_OVERFLOW,
    });
    expect(prompts).toHaveLength(2);
  });

  it("is terminal at once when no provider declares a retrieval form", async () => {
    const { outcome, prompts } = await run(contextWith(), 1);
    await expect(outcome).rejects.toMatchObject({
      code: PROVIDER_CONTEXT_OVERFLOW,
    });
    expect(prompts).toHaveLength(1);
  });
});
