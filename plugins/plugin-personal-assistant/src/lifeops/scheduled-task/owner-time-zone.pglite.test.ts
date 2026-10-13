/** Real PGlite runtime: the dossier writers and the owner-facts provider use the same owner zone as the LifeOps schedule writers. */
import { AgentRuntime, type Character, type UUID } from "@elizaos/core";
import { createLifeOpsSleepEpisode } from "@elizaos/plugin-health";
import {
  getScheduledTaskRunnerDeps,
  type ScheduledTask,
  type ScheduledTaskRunnerDepsBundle,
  SchedulingMigrationService,
} from "@elizaos/plugin-scheduling";
import {
  PGliteClientManager,
  PgliteDatabaseAdapter,
  schema as runtimeSchema,
} from "@elizaos/plugin-sql";
import { afterEach, describe, expect, it } from "vitest";
import {
  activateLifeOpsActivitySignals,
  deactivateLifeOpsActivitySignals,
} from "../activity-signal-lifecycle.js";
import { LifeOpsRepository } from "../repository.js";
import { LifeOpsService } from "../service.js";
import {
  DOSSIER_ACTIVITY_ANCHOR_KEY,
  readDossierActivityState,
} from "./dossier-activity-policy.js";
import { registerLifeOpsScheduledTaskRunnerDeps } from "./runtime-wiring.js";

const TIMEZONE = "Pacific/Kiritimati";

describe("owner time zone without an owner time zone fact", () => {
  let manager: PGliteClientManager;
  let adapter: PgliteDatabaseAdapter;
  let runtime: AgentRuntime;

  async function startRuntime(
    settings: Record<string, string>,
  ): Promise<ScheduledTaskRunnerDepsBundle> {
    const agentId = crypto.randomUUID() as UUID;
    manager = new PGliteClientManager({});
    await manager.initialize();
    adapter = new PgliteDatabaseAdapter(agentId, manager);
    await adapter.init();
    runtime = new AgentRuntime({
      agentId,
      character: { name: "owner-time-zone", settings } as Character,
      adapter,
    });
    await adapter.runPluginMigrations([
      { name: "@elizaos/plugin-sql", schema: runtimeSchema },
    ]);
    await LifeOpsRepository.bootstrapSchema(runtime);
    await SchedulingMigrationService.start(runtime);
    activateLifeOpsActivitySignals(runtime);
    registerLifeOpsScheduledTaskRunnerDeps(runtime);
    const provider = getScheduledTaskRunnerDeps(runtime);
    if (!provider) throw new Error("Expected LifeOps runner deps");
    return provider(runtime, agentId);
  }

  afterEach(async () => {
    deactivateLifeOpsActivitySignals(runtime);
    await adapter.close();
    await manager.close();
  });

  it("keeps an owner admission when the runner reconciles the dossier", async () => {
    const deps = await startRuntime({
      TIMEZONE,
      DEFAULT_TIMEZONE: TIMEZONE,
    });
    const seed: ScheduledTask = {
      taskId: crypto.randomUUID(),
      kind: "recap",
      promptInstructions: "Prepare the daily dossier",
      source: "first_run",
      idempotencyKey: "lifeops:first-run:default:morning-brief",
      trigger: {
        kind: "relative_to_anchor",
        anchorKey: DOSSIER_ACTIVITY_ANCHOR_KEY,
        offsetMinutes: 0,
      },
      state: { status: "scheduled", followupCount: 0 },
      priority: "medium",
      respectsGlobalPause: true,
      createdBy: "agent",
      ownerVisible: true,
    };
    const initialized = await deps.prepareMutation?.({
      previous: null,
      proposed: seed,
      verb: "schedule",
      nowIso: new Date(Date.now() - 60_000).toISOString(),
    });
    if (!initialized) throw new Error("Expected managed dossier state");
    await deps.store.upsert(initialized);
    const ownerId = crypto.randomUUID();
    await new LifeOpsService(runtime).captureActivitySignal(
      { source: "app_lifecycle", platform: "web_app", state: "active" },
      {
        principalId: ownerId,
        ownerPrincipalId: ownerId,
        receivedAtIso: new Date().toISOString(),
      },
    );

    const admitted = await deps.store.get(seed.taskId);
    if (!admitted) throw new Error("Expected the managed dossier");
    await deps.prepareExecution?.({
      task: admitted,
      cause: "automatic",
      nowIso: new Date().toISOString(),
    });

    expect(
      readDossierActivityState((await deps.store.get(seed.taskId))?.metadata),
    ).toMatchObject({
      generation: 1,
      day: { timezone: TIMEZONE },
      admitted: { principalId: ownerId },
    });
  });

  it("reads the baseline sample count that the scheduler tick stores", async () => {
    const deps = await startRuntime({
      TIMEZONE,
      DEFAULT_TIMEZONE: "America/Chicago",
    });
    const repository = new LifeOpsRepository(runtime);
    for (let night = 1; night <= 5; night += 1) {
      const wakeMs = Date.now() - night * 86_400_000;
      await repository.upsertSleepEpisode(
        createLifeOpsSleepEpisode({
          agentId: runtime.agentId,
          startAt: new Date(wakeMs - 8 * 3_600_000).toISOString(),
          endAt: new Date(wakeMs).toISOString(),
          source: "health",
          confidence: 0.9,
          cycleType: "overnight",
          sealed: true,
          evidence: [],
        }),
      );
    }
    await new LifeOpsService(runtime).processScheduledWork();

    expect((await deps.ownerFacts()).personalBaseline).toEqual({
      sampleCount: 5,
      windowDays: 28,
    });
  });
});
