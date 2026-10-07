/**
 * The provider caches the planner's tool list as a prompt prefix, and the
 * planner names the first offered tool in every later shared parameter
 * description. Name order put a per-turn tool first, so two turns with
 * different tools shared no cached prefix (live 2026-10-07: 68 of 82 first
 * planner calls read no prompt cache).
 */
import { ChannelType, ModelType, type UUID } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  makeMessage,
  makeRuntime,
  makeState,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";
import { runV5MessageRuntimeStage1 } from "../message.js";

type WireTool = { name: string };

async function firstPlannerTools(actionName: string): Promise<WireTool[]> {
  const handler = vi.fn(async () => ({ success: true, text: "done" }));
  const runtime = makeRuntime([
    stage1Response({
      contexts: ["terminal"],
      candidateActionNames: [actionName],
      intents: ["do the requested work"],
      replyText: "Working on it.",
      extra: { replyEffectStatus: "pending" },
    }),
    {
      text: "",
      toolCalls: [
        {
          id: "work",
          name: actionName,
          arguments: { eliza_turn_scope: "final" },
        },
      ],
    },
    JSON.stringify({
      decision: "FINISH",
      success: true,
      thought: "Work done.",
      messageToUser: "Done.",
    }),
  ]);
  runtime.actions = [
    {
      name: actionName,
      description: `Run ${actionName}.`,
      contexts: ["terminal"],
      similes: [],
      examples: [],
      parameters: [],
      validate: async () => true,
      handler,
    },
  ] as never;
  await runV5MessageRuntimeStage1({
    runtime,
    message: makeMessage({ text: "Do it.", channelType: ChannelType.DM }),
    state: makeState(),
    responseId: "00000000-0000-0000-0000-000000000021" as UUID,
  });
  expect(handler).toHaveBeenCalledTimes(1);
  const planner = useModelCalls(runtime).find(
    ([type]) => type === ModelType.ACTION_PLANNER,
  );
  const params = planner?.[1] as { tools: WireTool[] } | undefined;
  expect(params?.tools).toBeDefined();
  return params?.tools ?? [];
}

/** Characters two serialized tool lists share from the start. */
function sharedPrefixLength(left: string, right: string): number {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index++;
  return index;
}

describe("planner tool order across turns", () => {
  it("leads with the protocol tools so different turns share the tool prefix", async () => {
    // Names that sort before and after the protocol tools.
    const notes = await firstPlannerTools("ALPHA_NOTE_CREATE");
    const events = await firstPlannerTools("ZULU_EVENT_CREATE");
    const head = ["REPLY", "IGNORE", "STOP"];
    expect(notes.slice(0, head.length).map(({ name }) => name)).toEqual(head);
    expect(events.slice(0, head.length).map(({ name }) => name)).toEqual(head);
    // Shared parameter descriptions name the first tool, so the leading
    // definitions are byte-identical across the two turns.
    const notesWire = JSON.stringify(notes);
    const eventsWire = JSON.stringify(events);
    const headWire = JSON.stringify(notes.slice(0, head.length)).slice(0, -1);
    expect(eventsWire.startsWith(headWire)).toBe(true);
    expect(sharedPrefixLength(notesWire, eventsWire)).toBeGreaterThan(
      headWire.length,
    );
    // Turn tools follow the protocol tools.
    expect(notes.findIndex(({ name }) => name === "ALPHA_NOTE_CREATE")).toBe(
      notes.length - 1 - Number(notes.at(-1)?.name === "RESTORE_CONTEXT"),
    );
  });
});
