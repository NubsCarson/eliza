/** TRIGGER's note about the owner's reminder family, judged by the real role and delivery-audience gates. */
import { randomUUID } from "node:crypto";
import {
  _resetActionRolePolicyCacheForTests,
  type Action,
  attestAuthenticatedApiDeliveryAudience,
  attestDeliveryAudienceFromCanonicalRoom,
  evaluateOwnerExclusiveDisclosure,
  type IAgentRuntime,
  type Memory,
  OWNER_EXCLUSIVE_DISCLOSURE_GATE,
  type UUID,
} from "@elizaos/core";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { triggerAction } from "../src/actions/trigger.ts";
import { seedOwnerWorld } from "./support/owner-world.ts";

const owner = randomUUID() as UUID;
const admin = randomUUID() as UUID;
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
let world: Awaited<ReturnType<typeof seedOwnerWorld>>;

beforeAll(async () => {
  harness = await createTestRuntime({
    characterName: "TriggerOwnerRemindersNote",
    settings: { ELIZA_ADMIN_ENTITY_ID: owner },
  });
  runtime = harness.runtime;
  world = await seedOwnerWorld(runtime, owner, admin);
  runtime.registerAction(ownerReminders);
});
afterAll(async () => {
  await harness?.cleanup();
});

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
    const message = world.messageFrom(owner, world.groupRoomId);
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
  const message = world.messageFrom(owner, world.dmRoomId);
  await attest(message);
  expect(evaluateOwnerExclusiveDisclosure(message).allowed).toBe(true);
  const { list, miss } = await listAndMiss(message);
  for (const text of [list, miss.text]) {
    expect(text).toContain(OTHER_FAMILIES);
    expect(text).not.toContain(DM_POINTER);
  }
});

it("treats triggers as a non-owner's own reminders, with no DM pointer", async () => {
  const { list, miss } = await listAndMiss(
    world.messageFrom(admin, world.groupRoomId),
  );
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
    const { list, miss } = await listAndMiss(
      world.messageFrom(owner, world.groupRoomId),
    );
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
    const { list, miss } = await listAndMiss(
      world.messageFrom(admin, world.groupRoomId),
    );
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
