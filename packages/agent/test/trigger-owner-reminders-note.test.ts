/** TRIGGER's note about the owner's reminder family, judged by the real role and delivery-audience gates. */
import { randomUUID } from "node:crypto";
import {
  _resetActionRolePolicyCacheForTests,
  type Action,
  attestAuthenticatedApiDeliveryAudience,
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  evaluateOwnerExclusiveDisclosure,
  type IAgentRuntime,
  type Memory,
  OWNER_EXCLUSIVE_DISCLOSURE_GATE,
  type UUID,
} from "@elizaos/core";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { triggerAction } from "../src/actions/trigger.ts";

const owner = randomUUID() as UUID;
const admin = randomUUID() as UUID;
const groupRoomId = randomUUID() as UUID;
const dmRoomId = randomUUID() as UUID;
const OTHER_FAMILIES = "separate families this read does not see";
const DM_POINTER = "ask for them in a DM";
const ownerReminders: Action = {
  name: "OWNER_REMINDERS",
  description: "Owner reminders.",
  roleGate: { minRole: "OWNER" },
  disclosureGate: OWNER_EXCLUSIVE_DISCLOSURE_GATE,
  validate: async () => true,
  handler: async () => ({ success: true }),
};

let harness: Awaited<ReturnType<typeof createTestRuntime>>;
let runtime: IAgentRuntime;

beforeAll(async () => {
  harness = await createTestRuntime({
    characterName: "TriggerOwnerRemindersNote",
    settings: { ELIZA_ADMIN_ENTITY_ID: owner },
  });
  runtime = harness.runtime;
  const worldId = randomUUID() as UUID;
  await runtime.createWorld({
    id: worldId,
    agentId: runtime.agentId,
    name: "Owner world",
    metadata: {
      roles: { [owner]: "OWNER", [admin]: "ADMIN" },
      ownership: { ownerId: owner },
    },
  });
  await runtime.createEntities([
    { id: owner, agentId: runtime.agentId, names: ["Owner"] },
    { id: admin, agentId: runtime.agentId, names: ["Admin"] },
  ]);
  await runtime.createRooms([
    {
      id: groupRoomId,
      agentId: runtime.agentId,
      worldId,
      type: ChannelType.GROUP,
      source: "test",
    },
    {
      id: dmRoomId,
      agentId: runtime.agentId,
      worldId,
      type: ChannelType.DM,
      source: "test",
    },
  ]);
  for (const entityId of [owner, admin, runtime.agentId]) {
    await runtime.addParticipant(entityId, groupRoomId);
  }
  for (const entityId of [owner, runtime.agentId]) {
    await runtime.addParticipant(entityId, dmRoomId);
  }
  runtime.registerAction(ownerReminders);
});
afterAll(async () => {
  await harness?.cleanup();
});

function messageFrom(entityId: UUID, roomId: UUID): Memory {
  return {
    id: randomUUID() as UUID,
    entityId,
    agentId: runtime.agentId,
    roomId,
    content: { text: "what reminders do i have tomorrow" },
  };
}

async function listAndMiss(message: Memory) {
  const list = await triggerAction.handler(runtime, message, undefined, {
    parameters: { action: "list" },
  });
  const miss = await triggerAction.handler(runtime, message, undefined, {
    parameters: { action: "delete", displayName: "dentist" },
  });
  expect(list).toMatchObject({ success: true });
  expect(miss).toMatchObject({ success: false, error: "TRIGGER_NOT_FOUND" });
  return { list: list.text ?? "", miss };
}

it.each([
  ["without audience evidence", async () => {}],
  [
    "with its attested group audience",
    (message: Memory) =>
      attestDeliveryAudienceFromCanonicalRoom(runtime, message),
  ],
])(
  "tells the owner in a shared channel %s that their reminders are private here",
  async (_evidence, attest) => {
    const message = messageFrom(owner, groupRoomId);
    await attest(message);
    const { list, miss } = await listAndMiss(message);
    for (const text of [list, miss.text]) {
      expect(text).toContain(DM_POINTER);
      expect(text).not.toContain(OTHER_FAMILIES);
    }
  },
);

it.each([
  [
    "owner DM",
    (message: Memory) =>
      attestDeliveryAudienceFromCanonicalRoom(runtime, message),
  ],
  [
    "owner API room",
    (message: Memory) =>
      attestAuthenticatedApiDeliveryAudience(runtime, message, {
        kind: "owner_session",
        principalId: "owner-session",
      }),
  ],
])("keeps the separate-family note on the %s", async (_surface, attest) => {
  const message = messageFrom(owner, dmRoomId);
  await attest(message);
  expect(evaluateOwnerExclusiveDisclosure(message).allowed).toBe(true);
  const { list, miss } = await listAndMiss(message);
  for (const text of [list, miss.text]) {
    expect(text).toContain(OTHER_FAMILIES);
    expect(text).not.toContain(DM_POINTER);
  }
});

it("treats triggers as a non-owner's own reminders, with no DM pointer", async () => {
  const { list, miss } = await listAndMiss(messageFrom(admin, groupRoomId));
  expect(list).toBe("No reminders or scheduled triggers are set.");
  expect(miss.text).not.toContain(DM_POINTER);
  expect(miss.text).not.toContain(OTHER_FAMILIES);
  expect(miss.userFacingText).toBe(
    "You don't have any reminders set right now.",
  );
});

it("keeps the reminder wording when OWNER_REMINDERS is not registered", async () => {
  const index = runtime.actions.indexOf(ownerReminders);
  runtime.actions.splice(index, 1);
  try {
    const { list, miss } = await listAndMiss(messageFrom(owner, groupRoomId));
    expect(list).toBe("No reminders or scheduled triggers are set.");
    expect(miss.userFacingText).toBe(
      "You don't have any reminders set right now.",
    );
  } finally {
    runtime.actions.splice(index, 0, ownerReminders);
  }
});

it("judges the sender's role by the operator's ACTION_ROLE_POLICY", async () => {
  // Without a disclosure gate, the role gate alone decides whose family it is.
  const index = runtime.actions.indexOf(ownerReminders);
  runtime.actions.splice(index, 1, {
    ...ownerReminders,
    disclosureGate: undefined,
  });
  vi.stubEnv(
    "ACTION_ROLE_POLICY",
    JSON.stringify({ OWNER_REMINDERS: "ADMIN" }),
  );
  _resetActionRolePolicyCacheForTests();
  try {
    const { list, miss } = await listAndMiss(messageFrom(admin, groupRoomId));
    for (const text of [list, miss.text]) {
      expect(text).toContain(OTHER_FAMILIES);
    }
    expect(miss.userFacingText).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    _resetActionRolePolicyCacheForTests();
    runtime.actions.splice(index, 1, ownerReminders);
  }
});
