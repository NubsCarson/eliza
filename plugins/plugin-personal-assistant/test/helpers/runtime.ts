/**
 * Builds LifeOps test runtimes with the production-owned knowledge graph plus honest
 * notification and model collaborators. These registrations mirror the default Eliza
 * host closely enough that passive services cannot degrade while tests appear healthy.
 */

import {
  ChannelType,
  type Memory,
  ModelType,
  type Plugin,
  type UUID,
} from "@elizaos/core";
import {
  KnowledgeGraphService,
  knowledgeGraphSchema,
} from "@elizaos/plugin-relationships";
import {
  createRealTestRuntime,
  type RealTestRuntimeOptions,
  type RealTestRuntimeResult,
} from "../../../../packages/app/test/helpers/real-runtime.ts";
import type { LifeOpsService } from "../../src/lifeops/service.js";

export type { RealTestRuntimeOptions, RealTestRuntimeResult };

export interface RecordedTestNotification {
  title?: string;
  body?: string;
  category?: string;
  priority?: string;
  source?: string;
  groupKey?: string;
  deepLink?: string;
  data?: Record<string, unknown>;
}

interface TestNotificationSink {
  serviceType: "notification";
  capabilityDescription: string;
  recorded: RecordedTestNotification[];
  notify(input: RecordedTestNotification): Promise<{ id: string }>;
  stop(): Promise<void>;
}

const knowledgeGraphPlugin: Plugin = {
  name: "lifeops-test-knowledge-graph",
  description:
    "Runtime-owned entity and relationship graph required by LifeOps services.",
  schema: knowledgeGraphSchema,
  services: [KnowledgeGraphService],
};

/**
 * In-memory notification sink standing in for the production
 * NotificationService (durable inbox). The in_app scheduled-task dispatcher
 * reports honest DispatchResults — with NO surface registered every fire
 * would (correctly) come back `ok:false` and park in the retry path, which
 * is not what production hosts look like. The sink also lets tests assert
 * what was actually delivered via {@link getRecordedTestNotifications}.
 */
function injectNotificationSink(
  runtime: RealTestRuntimeResult["runtime"],
): void {
  if (runtime.getService("notification")) return;
  const sink: TestNotificationSink = {
    serviceType: "notification",
    capabilityDescription: "In-memory notification sink (test helper)",
    recorded: [],
    async notify(input) {
      sink.recorded.push(input);
      return { id: `test-notification-${sink.recorded.length}` };
    },
    async stop() {},
  };
  const services = (runtime as unknown as { services: Map<string, unknown[]> })
    .services;
  const list = services.get("notification") ?? [];
  list.push(sink);
  services.set("notification", list);
}

/** Read back what the in-memory sink accepted during a test run. */
export function getRecordedTestNotifications(
  runtime: RealTestRuntimeResult["runtime"],
): RecordedTestNotification[] {
  const sink = runtime.getService("notification") as {
    recorded?: RecordedTestNotification[];
  } | null;
  return sink?.recorded ?? [];
}

/**
 * Deterministic output of the TEXT_LARGE stand-in registered by
 * {@link createLifeOpsTestRuntime} when no live model is available. The
 * production scheduled-task dispatcher renders `promptInstructions` through
 * the model before any user-visible surface, so dispatched bodies/messages in
 * keyless tests carry exactly this text.
 */
export const TEST_RENDERED_DISPATCH_MESSAGE =
  "Deterministic test-rendered dispatch message.";

/**
 * Register a deterministic TEXT_LARGE handler when none exists (mirrors the
 * notification sink above: production hosts always have a model surface, and
 * without one every model-rendered dispatch would — correctly — fail closed,
 * which is not what production hosts look like). Live-LLM runtimes
 * (`withLLM: true`) keep their real handler.
 */
function injectDeterministicTextModel(
  runtime: RealTestRuntimeResult["runtime"],
): void {
  if (runtime.getModel(ModelType.TEXT_LARGE)) return;
  runtime.registerModel(
    ModelType.TEXT_LARGE,
    async () => TEST_RENDERED_DISPATCH_MESSAGE,
    "lifeops-test-render-stub",
  );
}

export async function createLifeOpsTestRuntime(
  options?: RealTestRuntimeOptions,
): Promise<RealTestRuntimeResult> {
  const previousDisableProactiveAgent =
    process.env.ELIZA_DISABLE_PROACTIVE_AGENT;
  process.env.ELIZA_DISABLE_PROACTIVE_AGENT =
    previousDisableProactiveAgent?.trim() || "1";

  try {
    const { personalAssistantPlugin } = await import("../../src/plugin.js");
    // The ScheduledTaskRunnerService + the generic scheduled-task route now
    // live in the always-loaded @elizaos/plugin-scheduling. Load it alongside
    // PA (as the real runtime does) so PA's injected deps have a runner host.
    // createRealTestRuntime awaits each declared plugin service's load promise
    // after init (its boot barrier), so the runner host is live before this
    // helper returns, so callers can synchronously reach getScheduledTaskRunner.
    const { schedulingPlugin } = await import("@elizaos/plugin-scheduling");
    const result = await createRealTestRuntime({
      ...options,
      plugins: [
        knowledgeGraphPlugin,
        schedulingPlugin,
        personalAssistantPlugin,
        ...(options?.plugins ?? []),
      ],
    });
    injectNotificationSink(result.runtime);
    injectDeterministicTextModel(result.runtime);
    return result;
  } finally {
    if (previousDisableProactiveAgent === undefined) {
      delete process.env.ELIZA_DISABLE_PROACTIVE_AGENT;
    } else {
      process.env.ELIZA_DISABLE_PROACTIVE_AGENT = previousDisableProactiveAgent;
    }
  }
}

/** Saves an OWNER_REMINDERS item, by default a one-off due in an hour, that
 * notifies in the app when due. */
export function seedOwnerReminder(
  service: LifeOpsService,
  title: string,
  definition: Partial<Parameters<LifeOpsService["createDefinition"]>[0]> = {},
) {
  return service.createDefinition({
    title,
    description: "Original reminder description",
    kind: "habit",
    timezone: "UTC",
    priority: 3,
    cadence: {
      kind: "once",
      dueAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    metadata: {
      ownerSurface: "OWNER_REMINDERS",
      nativeProjection: "in_app_only",
    },
    reminderPlan: {
      steps: [{ channel: "in_app", offsetMinutes: 0, label: "Notify" }],
    },
    ...definition,
  });
}

/** Creates the owner's client-chat DM with the agent in a world the owner
 * owns, so owner messages there carry the owner's role and audience. */
export async function createOwnerDmRoom(
  service: LifeOpsService,
): Promise<UUID> {
  const { runtime } = service;
  const ownerId = service.ownerEntityId() as UUID;
  if (!(await runtime.getEntityById(ownerId))) {
    await runtime.createEntity({
      id: ownerId,
      agentId: runtime.agentId,
      names: ["Owner"],
      metadata: {},
    });
  }
  const worldId = crypto.randomUUID() as UUID;
  await runtime.ensureWorldExists({
    id: worldId,
    agentId: runtime.agentId,
    name: "Owner world",
    metadata: { ownership: { ownerId }, roles: { [ownerId]: "OWNER" } },
  });
  const roomId = await runtime.createRoom({
    id: crypto.randomUUID() as UUID,
    worldId,
    source: "client_chat",
    type: ChannelType.DM,
    name: "Owner DM",
  });
  await runtime.createRoomParticipants([ownerId, runtime.agentId], roomId);
  return roomId;
}

/** A client-chat message from the service's owner. */
export function ownerMessage(
  service: LifeOpsService,
  text: string,
  roomId = crypto.randomUUID() as UUID,
): Memory {
  return {
    id: crypto.randomUUID() as UUID,
    agentId: service.agentId() as UUID,
    entityId: service.ownerEntityId() as UUID,
    roomId,
    content: { text, source: "client_chat" },
  };
}
