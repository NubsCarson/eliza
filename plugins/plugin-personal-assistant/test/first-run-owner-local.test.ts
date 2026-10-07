/**
 * First-run owner pokes follow the owner's wall clock: the pack anchors gm, gn
 * and check-in to `owner_local`, a boot re-anchors rows seeded with a baked
 * zone, and the scheduler's owner facts resolve that anchor (and the
 * model_moment_check clock) through the configured zone when no owner
 * timezone fact exists.
 *
 * Live 2026-10-07: st_mtauwxwy_bs129dij was seeded {cron "0 6 * * *", tz
 * "UTC"} while TIMEZONE was America/New_York, so "good morning" fired at
 * 06:31Z = 02:31 EDT and its next fire stayed 06:00Z.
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
import {
  createFirstRunStateStore,
  createOwnerFactStore,
  createSeededDefaultsStore,
} from "../src/lifeops/first-run/state.ts";
import { defaultOwnerFactsProvider } from "../src/lifeops/scheduled-task/runtime-wiring.ts";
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

  // The live pack (seeded 2026-08-27) predates the completed-setup gate on
  // boot seeding: its first-run record is still pending.
  it("re-anchors an already-seeded gm baked in UTC on the next boot", async () => {
    const runtime = createMinimalRuntimeStub();
    const stateStore = createFirstRunStateStore(runtime);
    const seededStore = createSeededDefaultsStore(runtime);
    for (const key of Object.values(DEFAULT_PACK_IDEMPOTENCY_KEYS))
      await seededStore.markSeeded(key, "2026-08-27T01:41:25.494Z");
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
      schedule: vi.fn(),
      list: vi.fn(async () => legacy),
      apply: vi.fn(async (taskId: string) => {
        const task = legacy.find((candidate) => candidate.taskId === taskId);
        if (!task) throw new Error(`unknown task ${taskId}`);
        return task;
      }),
    };

    const boot = await new FirstRunService(runtime, {
      stateStore,
      factStore: createOwnerFactStore(runtime),
      seededStore,
      runner,
    }).seedDefaultPackOnBoot();

    expect(boot.seeded).toEqual([]);
    expect(runner.schedule).not.toHaveBeenCalled();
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
  });

  it("resolves owner_local and the moment-check clock through the configured zone", async () => {
    const runtime = createMinimalRuntimeStub({
      agentId: "00000000-0000-4000-8000-0000000000a1" as UUID,
      getSetting: (key: string) =>
        key === "TIMEZONE" ? "America/New_York" : undefined,
    });

    const facts = await defaultOwnerFactsProvider(runtime)();

    expect(facts.timezone).toBe("America/New_York");
  });
});
