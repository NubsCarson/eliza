/** Trigger and todo misses name the owner family holding that title, through the real lookup service and PGlite stores. */
import { type Memory, TaskService, type UUID } from "@elizaos/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { triggerAction } from "../../../../packages/agent/src/actions/trigger.ts";
import { todoAction } from "../../../plugin-todos/src/actions/todo.ts";
import { todosRuntimePlugin } from "../../../plugin-todos/src/plugin.ts";
import { createLifeOpsTestRuntime } from "../../test/helpers/runtime.js";
import { LifeOpsService } from "./service.js";

let fixture: Awaited<ReturnType<typeof createLifeOpsTestRuntime>>;
let service: LifeOpsService;
beforeAll(async () => {
  vi.stubEnv("ELIZA_DISABLE_LIFEOPS_SCHEDULER", "1");
  fixture = await createLifeOpsTestRuntime({
    withLLM: false,
    plugins: [todosRuntimePlugin],
  });
  await TaskService.stop(fixture.runtime);
  service = new LifeOpsService(fixture.runtime);
}, 120_000);
afterAll(async () => {
  await fixture?.cleanup();
  vi.unstubAllEnvs();
});

async function saveOwnerReminder(title: string): Promise<void> {
  await service.createDefinition({
    title,
    description: "",
    kind: "habit",
    timezone: "UTC",
    priority: 3,
    cadence: {
      kind: "once",
      dueAt: new Date(Date.now() + 1_200_000).toISOString(),
    },
    metadata: {
      ownerSurface: "OWNER_REMINDERS",
      nativeProjection: "in_app_only",
    },
    reminderPlan: {
      steps: [{ channel: "in_app", offsetMinutes: 0, label: "Notify" }],
    },
  });
}

function ownerMessage(text: string): Memory {
  return {
    id: crypto.randomUUID() as UUID,
    agentId: fixture.runtime.agentId,
    entityId: service.ownerEntityId() as UUID,
    roomId: crypto.randomUUID() as UUID,
    content: { text },
  } as Memory;
}

// Live battery 2026-10-07 P5c2 (step-1791366166432-2urc1s): OWNER_REMINDERS
// saved "Pay the electric bill", then "never mind, cancel the electric one"
// reached TRIGGER_DELETE, whose miss said "You don't have any reminders set".
// The reply claimed the reminder would not go off, and it fired later.
it("names the owner reminder that a TRIGGER_DELETE miss was looking for", async () => {
  await saveOwnerReminder("Pay the electric bill");
  const result = await triggerAction.handler(
    fixture.runtime,
    ownerMessage("never mind, cancel the electric one"),
    undefined,
    {
      parameters: { action: "delete", displayName: "pay the electric bill" },
    },
  );
  expect(result).toMatchObject({
    success: false,
    error: "TRIGGER_NOT_FOUND",
    data: {
      readOnlyOperation: true,
      ownerItems: [
        { family: "OWNER_REMINDERS", title: "Pay the electric bill" },
      ],
    },
  });
  expect(result?.text).toContain(
    'OWNER_REMINDERS item "Pay the electric bill"',
  );
  expect(result?.userFacingText).toBeUndefined();
});

// Live 2026-10-07 (step-1791372682775-lmc2nv): OWNER_REMINDERS saved "call the
// bank", then "never mind, cancel the bank one" reached TODO delete "call the
// bank" against the real todos store. Its bare not_found became "it may not
// have stuck", and the reminder stayed active.
it("names the owner reminder that a TODO delete miss was looking for", async () => {
  await saveOwnerReminder("call the bank");
  const result = await todoAction.handler(
    fixture.runtime,
    ownerMessage("never mind, cancel the bank one"),
    undefined,
    { parameters: { action: "delete", target: "call the bank" } },
  );
  expect(result).toMatchObject({
    success: false,
    data: {
      readOnlyOperation: true,
      ownerItems: [{ family: "OWNER_REMINDERS", title: "call the bank" }],
    },
  });
  expect(result?.text).toContain("not_found");
  expect(result?.text).toContain('OWNER_REMINDERS item "call the bank"');
});
