/** The planner hears which Stage-1 operations it already holds, so it does not spend a round loading them. */
import { ChannelType, ModelType } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";

const toolCall = (name: string, args: Record<string, string>) => ({
  text: "",
  toolCalls: [
    { id: name, name, arguments: { ...args, eliza_turn_scope: "final" } },
  ],
});
const readsTheNote = [
  toolCall("NOTE_READ", { title: "bike lights" }),
  JSON.stringify({
    decision: "FINISH",
    success: true,
    thought: "Note read.",
    messageToUser: "The note says to buy bike lights on Saturday.",
  }),
];

describe("Stage-1 operations already on the planner wire", () => {
  async function plannerRequest(
    candidateActionNames: string[],
    plannerTurn: unknown[],
  ) {
    const runtime = makeRuntime([
      stage1Response({
        contexts: ["general"],
        intents: ["read the bike lights note"],
        candidateActionNames,
        extra: { replyEffectStatus: "pending" },
      }),
      ...plannerTurn,
    ]);
    runtime.actions = [
      {
        name: "NOTE_READ",
        similes: ["NOTES"],
        description: "Read a saved note.",
        contexts: ["general"],
        parameters: [{ name: "title", schema: { type: "string" } }],
        validate: async () => true,
        handler: vi.fn(async () => ({
          success: true,
          text: "Buy bike lights on Saturday.",
        })),
      },
    ] as never;
    await runStage1({
      runtime,
      message: makeMessage({
        text: "what does my bike lights note say?",
        channelType: ChannelType.DM,
      }),
    });
    const planner = useModelCalls(runtime).find(
      ([type]) => type === ModelType.ACTION_PLANNER,
    );
    expect(planner).toBeDefined();
    return JSON.stringify(planner?.[1]);
  }

  it.each([["NOTE_READ"], ["NOTES"]])(
    "names the held operation for a %s hint",
    async (hint) => {
      expect(await plannerRequest([hint], readsTheNote)).toContain(
        "Already in your tool list with complete schemas: NOTE_READ.",
      );
    },
  );

  it("adds nothing when Stage 1 named no held operation", async () => {
    expect(
      await plannerRequest(
        ["CALENDAR_CREATE_EVENT"],
        [toolCall("REPLY", { text: "I have no tool that reads notes." })],
      ),
    ).not.toContain("Already in your tool list");
  });
});
