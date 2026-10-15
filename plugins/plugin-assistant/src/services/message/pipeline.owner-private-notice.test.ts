/** The planner sees core's owner-private access notice for the surfaces this turn withheld. */
import type { Action, IAgentRuntime, Memory, Room } from "@elizaos/core";
import {
  attestAuthenticatedApiDeliveryAudience,
  attestDeliveryAudienceFromCanonicalRoom,
  OWNER_EXCLUSIVE_DISCLOSURE_GATE,
} from "@elizaos/core";
import { ChannelType, ModelType, type UUID } from "@elizaos/core/protocol";
import { describe, expect, it } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";

const NOTICE = "# Owner-private access notice";
const GUEST_ID = "00000000-0000-0000-0000-0000000000c2" as UUID;

function reminderAction(name: string, gated: boolean): Action {
  return {
    name,
    description: `${name} reminders.`,
    contexts: ["general"],
    ...(gated ? { disclosureGate: OWNER_EXCLUSIVE_DISCLOSURE_GATE } : {}),
    validate: async () => true,
    handler: async () => ({ success: true, text: "No reminders." }),
  };
}

// Stage 1 names the owner-private reminder family beside TRIGGER, the
// group-channel reminder store, so the turn plans instead of short-circuiting
// to the privacy denial. No planner response is queued: the turn stops at the
// first planner call, whose input is what this test reads.
async function plannerInput(
  channelType: ChannelType,
  attest?: (runtime: IAgentRuntime, message: Memory) => Promise<unknown>,
): Promise<string> {
  const message = makeMessage({
    text: "what reminders do i have tomorrow",
    channelType,
  });
  const runtime = makeRuntime(
    [
      stage1Response({
        contexts: ["general"],
        intents: ["list tomorrow's reminders"],
        candidateActionNames: ["OWNER_REMINDERS", "TRIGGER"],
        extra: { requiresTool: true },
      }),
    ],
    { ELIZA_ADMIN_ENTITY_ID: message.entityId },
  );
  runtime.actions = [
    reminderAction("OWNER_REMINDERS", true),
    reminderAction("TRIGGER", false),
  ];
  const participants =
    channelType === ChannelType.GROUP
      ? [message.entityId, runtime.agentId, GUEST_ID]
      : [message.entityId, runtime.agentId];
  Object.assign(runtime, {
    getRoom: async () =>
      ({
        id: message.roomId,
        agentId: runtime.agentId,
        source: "test",
        type: channelType,
      }) as Room,
    getParticipantsForRoom: async () => participants,
  });
  await attest?.(runtime, message);

  await expect(runStage1({ runtime, message })).rejects.toThrow(
    "Unexpected useModel call",
  );
  const plannerCall = useModelCalls(runtime).find(
    ([type]) => type === ModelType.ACTION_PLANNER,
  );
  expect(plannerCall).toBeDefined();
  return JSON.stringify(plannerCall?.[1]);
}

describe("owner-private access notice in the planner context", () => {
  it("tells the planner that a group turn withheld the owner-private candidate", async () => {
    const input = await plannerInput(
      ChannelType.GROUP,
      attestDeliveryAudienceFromCanonicalRoom,
    );
    expect(input).toContain(NOTICE);
  });

  it("adds no notice to an attested owner DM", async () => {
    const input = await plannerInput(
      ChannelType.DM,
      attestDeliveryAudienceFromCanonicalRoom,
    );
    expect(input).not.toContain(NOTICE);
  });

  it("adds no notice to the owner API room", async () => {
    const input = await plannerInput(ChannelType.API, (runtime, message) =>
      attestAuthenticatedApiDeliveryAudience(runtime, message, {
        kind: "owner_session",
        principalId: "owner-session",
      }),
    );
    expect(input).not.toContain(NOTICE);
  });
});
