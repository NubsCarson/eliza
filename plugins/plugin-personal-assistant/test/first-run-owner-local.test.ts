/**
 * First-run owner pokes follow the owner's wall clock: the pack anchors gm, gn
 * and check-in to `owner_local`, a one-time migration re-anchors rows seeded
 * with a fixed zone, and the scheduler's owner facts resolve that anchor (and
 * the model_moment_check clock) through the configured zone when no owner
 * timezone fact exists.
 */

import type { UUID } from "@elizaos/core";
import {
  OWNER_LOCAL_TZ,
  type ScheduledTask,
  type ScheduledTaskInput,
} from "@elizaos/plugin-scheduling";
import { describe, expect, it, vi } from "vitest";
import {
  buildDefaultsPack,
  DEFAULT_PACK_IDEMPOTENCY_KEYS,
} from "../src/lifeops/first-run/defaults.ts";
import { FirstRunService } from "../src/lifeops/first-run/service.ts";
import { createRuntimeScheduledTaskRunner } from "../src/lifeops/scheduled-task/runtime-wiring.ts";
import { createMinimalRuntimeStub } from "./first-run-helpers.ts";

function seededTask(
  taskId: string,
  idempotencyKey: string,
  trigger: ScheduledTaskInput["trigger"],
): ScheduledTask {
  return {
    taskId,
    kind: "reminder",
    promptInstructions: "poke",
    trigger,
    priority: "low",
    respectsGlobalPause: true,
    source: "first_run",
    createdBy: "agent",
    ownerVisible: true,
    idempotencyKey,
    state: { status: "fired", followupCount: 0 },
  } as ScheduledTask;
}

describe("first-run owner pokes follow the owner's local time", () => {
  it("anchors gm, gn and check-in to owner_local instead of the seeding zone", () => {
    const pack = buildDefaultsPack({
      morningWindow: { startLocal: "06:00", endLocal: "11:00" },
      timezone: "UTC",
      agentId: "agent",
    });
    const triggerFor = (key: string) =>
      pack.find((input) => input.idempotencyKey === key)?.trigger;
    expect(triggerFor(DEFAULT_PACK_IDEMPOTENCY_KEYS.gm)).toEqual({
      kind: "cron",
      expression: "0 6 * * *",
      tz: OWNER_LOCAL_TZ,
    });
    expect(triggerFor(DEFAULT_PACK_IDEMPOTENCY_KEYS.gn)).toEqual({
      kind: "cron",
      expression: "0 22 * * *",
      tz: OWNER_LOCAL_TZ,
    });
    expect(triggerFor(DEFAULT_PACK_IDEMPOTENCY_KEYS.checkin)).toEqual({
      kind: "cron",
      expression: "0 9 * * *",
      tz: OWNER_LOCAL_TZ,
    });
    expect(triggerFor(DEFAULT_PACK_IDEMPOTENCY_KEYS.localBackup)).toEqual({
      kind: "cron",
      expression: "0 */6 * * *",
      tz: "UTC",
    });
  });

  it("re-anchors an already-seeded gm fixed in UTC once, and keeps a later edit", async () => {
    const runtime = createMinimalRuntimeStub();
    const legacy = [
      seededTask("st_gm", DEFAULT_PACK_IDEMPOTENCY_KEYS.gm, {
        kind: "cron",
        expression: "0 6 * * *",
        tz: "UTC",
      }),
      seededTask("st_gn", DEFAULT_PACK_IDEMPOTENCY_KEYS.gn, {
        kind: "cron",
        expression: "0 22 * * *",
        tz: OWNER_LOCAL_TZ,
      }),
      seededTask("st_backup", DEFAULT_PACK_IDEMPOTENCY_KEYS.localBackup, {
        kind: "cron",
        expression: "0 */6 * * *",
        tz: "UTC",
      }),
    ];
    const runner = {
      list: vi.fn(async () => legacy),
      apply: vi.fn(async (taskId: string) => {
        const task = legacy.find((candidate) => candidate.taskId === taskId);
        if (!task) throw new Error(`unknown task ${taskId}`);
        return task;
      }),
    };

    await new FirstRunService(runtime).reanchorOwnerLocalDefaults(runner);

    expect(runner.list).toHaveBeenCalledWith({ source: "first_run" });
    expect(runner.apply.mock.calls).toEqual([
      [
        "st_gm",
        "edit",
        {
          trigger: {
            kind: "cron",
            expression: "0 6 * * *",
            tz: OWNER_LOCAL_TZ,
          },
        },
      ],
    ]);

    // The row still carries a fixed zone, as it would after the owner set one
    // again; the next boot leaves it alone.
    await new FirstRunService(runtime).reanchorOwnerLocalDefaults(runner);
    expect(runner.apply).toHaveBeenCalledTimes(1);
  });

  it("resolves owner_local and the moment-check clock through the configured zone", async () => {
    const runtime = createMinimalRuntimeStub({
      agentId: "00000000-0000-4000-8000-0000000000a1" as UUID,
      getSetting: (key: string) =>
        key === "TIMEZONE" ? "Europe/Berlin" : undefined,
    });

    const facts = await createRuntimeScheduledTaskRunner({
      runtime,
      agentId: runtime.agentId,
    }).resolveOwnerFacts();

    expect(facts.timezone).toBe("Europe/Berlin");
  });
});
