/** Owner clock times through the real executor, service and PGlite store. */

import type { LifeOpsCadence, LifeOpsWindowPolicy } from "@elizaos/contracts";
import {
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  executePlannedToolCall,
  type Memory,
  type State,
  TaskService,
  type UUID,
} from "@elizaos/core";
import * as assistant from "@elizaos/plugin-assistant";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  createLifeOpsTestRuntime,
  ownerMessage,
} from "../../test/helpers/runtime.js";
import { LifeOpsService } from "../lifeops/service.js";
import { writeDeferredLifeDraftCache } from "./lib/lifeops-deferred-draft.js";
import { runLifeOperationHandler } from "./life.js";

const ZONE = "America/Los_Angeles";
// 20:02 PDT on Oct 13.
const EVENING = "2026-10-14T03:02:00.000Z";

let fixture: Awaited<ReturnType<typeof createLifeOpsTestRuntime>>;
let service: LifeOpsService;
let roomId: UUID;
beforeAll(async () => {
  vi.setSystemTime(new Date(EVENING));
  vi.stubEnv("ELIZA_DISABLE_LIFEOPS_SCHEDULER", "1");
  fixture = await createLifeOpsTestRuntime({ withLLM: false });
  await TaskService.stop(fixture.runtime);
  service = new LifeOpsService(fixture.runtime);
  const ownerId = service.ownerEntityId() as UUID;
  if (!(await fixture.runtime.getEntityById(ownerId))) {
    await fixture.runtime.createEntity({
      id: ownerId,
      agentId: fixture.runtime.agentId,
      names: ["Clock fixture owner"],
      metadata: {},
    });
  }
  const worldId = crypto.randomUUID() as UUID;
  await fixture.runtime.ensureWorldExists({
    id: worldId,
    agentId: fixture.runtime.agentId,
    name: "Clock owner world",
    metadata: { ownership: { ownerId }, roles: { [ownerId]: "OWNER" } },
  });
  roomId = await fixture.runtime.createRoom({
    id: crypto.randomUUID() as UUID,
    worldId,
    source: "client_chat",
    type: ChannelType.DM,
    name: "Clock owner DM",
  });
  await fixture.runtime.createRoomParticipants(
    [ownerId, fixture.runtime.agentId],
    roomId,
  );
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  vi.setSystemTime(new Date(EVENING));
  for (const record of await service.listDefinitions())
    await service.deleteDefinition(record.definition.id);
});
afterAll(async () => {
  await fixture?.cleanup();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function invoke(
  params: Record<string, unknown>,
  message: Memory,
  state?: State,
) {
  await attestDeliveryAudienceFromCanonicalRoom(fixture.runtime, message);
  return executePlannedToolCall(
    fixture.runtime,
    {
      message,
      state,
      userRoles: ["OWNER"],
      activeContexts: ["general", "tasks"],
      replyOwner: "planner",
    },
    { name: "OWNER_REMINDERS", params },
  );
}

function seedReminder(
  title: string,
  cadence: LifeOpsCadence,
  windowPolicy?: LifeOpsWindowPolicy,
) {
  return service.createDefinition({
    title,
    kind: "habit",
    timezone: ZONE,
    priority: 3,
    cadence,
    windowPolicy,
    metadata: {
      ownerSurface: "OWNER_REMINDERS",
      nativeProjection: "in_app_only",
    },
    reminderPlan: {
      steps: [{ channel: "in_app", offsetMinutes: 0, label: "Notify" }],
    },
  });
}

/** The update extractor returns this time. */
function extractorReturns(timeOfDay: string) {
  return vi.spyOn(fixture.runtime, "useModel").mockResolvedValue(
    JSON.stringify({
      title: null,
      cadenceKind: null,
      windows: null,
      weekdays: null,
      timeOfDay,
      everyMinutes: null,
      priority: null,
      description: null,
      dueDate: null,
      dueInDays: null,
      dueWeekday: null,
      dueInMinutes: null,
    }),
  );
}

const CAR = "Move car for street sweeping";
// 20:42 PDT on Oct 13, with a 10-minute early-visibility lead.
const seedCar = (dueAt = "2026-10-14T03:42:01.907Z") =>
  seedReminder(CAR, { kind: "once", dueAt, visibilityLeadMinutes: 10 });

it("moves a one-off to the planner's structured time, keeps its lead and states the saved time", async () => {
  const car = await seedCar();
  const useModel = extractorReturns("09:15");
  const render = vi.spyOn(assistant, "renderGroundedActionReply");
  const result = await invoke(
    { action: "update", target: CAR, timeOfDay: "21:15" },
    ownerMessage(service, "actually move the car reminder to 9:15", roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).toHaveBeenCalledOnce();
  expect(
    (await service.getDefinition(car.definition.id)).definition.cadence,
  ).toEqual({
    kind: "once",
    dueAt: "2026-10-14T04:15:00.000Z",
    visibilityLeadMinutes: 10,
  });
  const reply = render.mock.calls[0]?.[0];
  expect(reply?.fallback).toContain("Oct 13, 9:15 PM");
  expect(reply?.context).toMatchObject({
    updated: { schedule: "once on Oct 13, 9:15 PM" },
  });
});

it("moves an overdue one-off to that time today", async () => {
  // Due 10:00 PDT on Oct 12, a day before now.
  const car = await seedCar("2026-10-12T17:00:00.000Z");
  extractorReturns("21:15");
  const result = await invoke(
    { action: "update", target: CAR },
    ownerMessage(service, "move the car reminder to 9:15 tonight", roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(
    (await service.getDefinition(car.definition.id)).definition.cadence,
  ).toMatchObject({ kind: "once", dueAt: "2026-10-14T04:15:00.000Z" });
});

const PASSED =
  "Tuesday 2026-10-13 09:15 (America/Los_Angeles) is 647 minutes before the current local time Tuesday 2026-10-13 20:02 (America/Los_Angeles). Nothing was saved.";

it("returns the planner's passed move time as its timeOfDay argument and saves nothing", async () => {
  const car = await seedCar();
  extractorReturns("21:15");
  const result = await invoke(
    { action: "update", target: CAR, timeOfDay: "09:15" },
    ownerMessage(service, "move the car reminder to 9:15", roomId),
  );
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({
    error: "LIFEOPS_TIME_PASSED",
    coachingFailure: true,
    parameterErrors: [{ path: "timeOfDay", message: PASSED }],
    invalidParameterNames: ["timeOfDay"],
  });
  expect((await service.getDefinition(car.definition.id)).definition).toEqual(
    car.definition,
  );
});

it("names no planner argument for a passed move time the extractor read", async () => {
  const car = await seedCar();
  extractorReturns("09:15");
  const result = await invoke(
    { action: "update", target: CAR },
    ownerMessage(service, "move the car reminder to 9:15", roomId),
  );
  expect(result.success).toBe(false);
  expect(result.text).toBe(PASSED);
  expect(result.data).toMatchObject({
    error: "LIFEOPS_TIME_PASSED",
    coachingFailure: true,
  });
  expect(result.data).not.toHaveProperty("parameterErrors");
  expect(result.data).not.toHaveProperty("invalidParameterNames");
  expect((await service.getDefinition(car.definition.id)).definition).toEqual(
    car.definition,
  );
});

function reminderPlan(fields: Record<string, unknown>) {
  return {
    action: "create",
    kind: "definition",
    confirmed: true,
    createPlan: {
      mode: "create",
      requestKind: "reminder",
      nativeProjection: "in_app_only",
      title: "Call dentist back",
      description: null,
      cadenceKind: "once",
      timeZone: ZONE,
      dueDate: null,
      dueInDays: null,
      dueWeekday: null,
      dueInMinutes: null,
      multiStep: false,
      ...fields,
    },
  };
}

async function savedDueAts(): Promise<string[]> {
  return (await service.listDefinitions())
    .map((record) =>
      record.definition.cadence.kind === "once"
        ? record.definition.cadence.dueAt
        : record.definition.cadence.kind,
    )
    .sort();
}

it("returns a create for a passed time today to the planner and saves nothing", async () => {
  const useModel = vi.spyOn(fixture.runtime, "useModel");
  const result = await invoke(
    reminderPlan({ dueInDays: 0, timeOfDay: "09:15" }),
    ownerMessage(
      service,
      "remind me today at 9:15 to call the dentist",
      roomId,
    ),
  );
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({
    error: "LIFEOPS_TIME_PASSED",
    coachingFailure: true,
    parameterErrors: [{ path: "createPlan", message: PASSED }],
    invalidParameterNames: ["createPlan"],
  });
  expect(useModel).not.toHaveBeenCalled();
  expect(await savedDueAts()).toEqual([]);
});

it("states a created one-off's time from the saved schedule", async () => {
  const render = vi.spyOn(assistant, "renderGroundedActionReply");
  const result = await invoke(
    reminderPlan({ dueInDays: 1, timeOfDay: "10:00" }),
    ownerMessage(
      service,
      "remind me tomorrow at 10am to call the dentist",
      roomId,
    ),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(await savedDueAts()).toEqual(["2026-10-14T17:00:00.000Z"]);
  expect(render.mock.calls[0]?.[0]?.context).toMatchObject({
    created: { schedule: "once on Oct 14, 10:00 AM" },
  });
});

it("saves a new reminder without asking a model about an expired draft", async () => {
  const message = ownerMessage(
    service,
    "ok, remind me tomorrow at 10am to check the fern",
    roomId,
  );
  await writeDeferredLifeDraftCache(fixture.runtime, message, {
    intent: "remind me tomorrow at 10am to water the plants",
    operation: "create_definition",
    createdAt: Date.parse(EVENING) - 30 * 60_000,
    sourceMessageId: crypto.randomUUID(),
    request: {
      kind: "habit",
      title: "Water the plants",
      timezone: ZONE,
      cadence: { kind: "once", dueAt: "2026-10-14T16:00:00.000Z" },
    },
  });
  const useModel = vi.spyOn(fixture.runtime, "useModel");
  const result = await invoke(
    reminderPlan({ title: "Check the fern", dueInDays: 1, timeOfDay: "10:00" }),
    message,
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).not.toHaveBeenCalled();
  expect(await savedDueAts()).toEqual(["2026-10-14T17:00:00.000Z"]);
});

const OLD_ROW = "OLD_ROW: book the vet";
const PREVIEW =
  "assistant: PREVIEW Call dentist back today at 9:15 PM. Save it?";
const ROOM_LOG = [OLD_ROW, "RENDERED_ROOM", "COMPOSED_PROVIDERS"];

/** A long room and a composed state carrying its full render. A planned
 * action also gets the planner's selection, which holds only the preview. */
async function roomWithHistory(planned: boolean): Promise<State> {
  for (let index = 0; index < 30; index++)
    await fixture.runtime.createMemory(
      {
        ...ownerMessage(service, `${OLD_ROW} ${index}`, roomId),
        createdAt: Date.parse(EVENING) - 60 * 60_000 + index,
      },
      "messages",
    );
  return {
    values: {
      recentMessages: "RENDERED_ROOM",
      ...(planned && {
        selectedActionConversation: JSON.stringify([
          {
            id: "history:preview",
            type: "segment",
            source: "prior-dialogue",
            segment: {
              id: "history:preview",
              label: "prior_message:agent",
              content: PREVIEW,
            },
          },
        ]),
      }),
    },
    data: {},
    text: "COMPOSED_PROVIDERS",
  };
}

it("routes a request with no operation on the planner's selection, not the room log", async () => {
  const state = await roomWithHistory(true);
  const useModel = vi
    .spyOn(fixture.runtime, "useModel")
    .mockResolvedValue("{}");
  // Owner surfaces always pass an operation; only a direct call routes.
  await runLifeOperationHandler(
    fixture.runtime,
    ownerMessage(service, "and one for the fern", roomId),
    state,
    { parameters: {} },
  );
  const prompts = JSON.stringify(useModel.mock.calls);
  expect(prompts).toContain("Pick the correct action value");
  expect(prompts).toContain("Plan the LifeOps response");
  expect(prompts).toContain(PREVIEW);
  for (const marker of ROOM_LOG) expect(prompts).not.toContain(marker);
});

it.each([
  ["the planner's selection in a planned action", true],
  ["the whole room outside a planned action", false],
])("classifies a follow-up to a live draft from %s", async (_case, planned) => {
  const state = await roomWithHistory(planned);
  const message = ownerMessage(service, "yes save it but at 9pm", roomId);
  await writeDeferredLifeDraftCache(fixture.runtime, message, {
    intent: "remind me today at 9:15 to call the dentist back",
    operation: "create_definition",
    createdAt: Date.parse(EVENING) - 60_000,
    sourceMessageId: crypto.randomUUID(),
    request: {
      kind: "habit",
      title: "Call dentist back",
      timezone: ZONE,
      cadence: { kind: "once", dueAt: "2026-10-14T04:15:00.000Z" },
    },
  });
  const useModel = vi
    .spyOn(fixture.runtime, "useModel")
    .mockResolvedValue(JSON.stringify({ mode: "cancel" }));
  const result = await invoke({ action: "create" }, message, state);
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).toHaveBeenCalledOnce();
  const prompt = JSON.stringify(useModel.mock.calls);
  expect(prompt).toContain("Current user message: yes save it but at 9pm");
  expect(prompt.includes(PREVIEW)).toBe(planned);
  for (const marker of ROOM_LOG) expect(prompt.includes(marker)).toBe(!planned);
});
