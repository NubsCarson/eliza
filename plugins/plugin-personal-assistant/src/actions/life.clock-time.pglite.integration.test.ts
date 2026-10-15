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
import { resolveDefaultWindowPolicy } from "../lifeops/defaults.js";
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
const seedCar = () =>
  seedReminder(CAR, {
    kind: "once",
    dueAt: "2026-10-14T03:42:01.907Z",
    visibilityLeadMinutes: 0,
  });

it("moves an evening one-off to the planner's 9:15 PM over the extractor's 09:15 and states that time", async () => {
  const car = await seedCar();
  const useModel = extractorReturns("09:15");
  const render = vi.spyOn(assistant, "renderGroundedActionReply");
  const result = await invoke(
    {
      action: "update",
      target: CAR,
      details: { time: "9:15 PM today (October 13, 2026)", recurrence: "none" },
    },
    ownerMessage(service, "actually move the car reminder to 9:15", roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).toHaveBeenCalledOnce();
  expect(
    (await service.getDefinition(car.definition.id)).definition.cadence,
  ).toEqual({
    kind: "once",
    dueAt: "2026-10-14T04:15:00.000Z",
    visibilityLeadMinutes: 0,
  });
  const reply = render.mock.calls[0]?.[0];
  expect(reply?.fallback).toContain("Oct 13, 9:15 PM");
  expect(reply?.context).toMatchObject({
    updated: { schedule: "once on Oct 13, 9:15 PM" },
  });
});

it.each([
  ["a bare 9:15", "move the car reminder to 9:15"],
  ["9:15pm read as 09:15", "move the car reminder to 9:15pm"],
])("moves an evening one-off to 9:15 tonight from %s", async (_case, text) => {
  const car = await seedCar();
  extractorReturns("09:15");
  const result = await invoke(
    { action: "update", target: CAR },
    ownerMessage(service, text, roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(
    (await service.getDefinition(car.definition.id)).definition.cadence,
  ).toMatchObject({ kind: "once", dueAt: "2026-10-14T04:15:00.000Z" });
});

it("reads a bare 9:15 said at 7 AM as 9:15 that morning", async () => {
  vi.setSystemTime(new Date("2026-10-14T14:00:00.000Z"));
  const car = await seedReminder(CAR, {
    kind: "once",
    dueAt: "2026-10-14T15:30:00.000Z",
  });
  extractorReturns("09:15");
  const result = await invoke(
    { action: "update", target: CAR },
    ownerMessage(service, "move the car reminder to 9:15", roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(
    (await service.getDefinition(car.definition.id)).definition.cadence,
  ).toMatchObject({ kind: "once", dueAt: "2026-10-14T16:15:00.000Z" });
});

it("refuses to move a one-off to an explicit time that has already passed", async () => {
  const car = await seedCar();
  extractorReturns("09:15");
  const result = await invoke(
    { action: "update", target: CAR },
    ownerMessage(service, "move the car reminder to 9:15am", roomId),
  );
  expect(result.success).toBe(false);
  expect(result.text).toContain("9:15am already passed today");
  expect((await service.getDefinition(car.definition.id)).definition).toEqual(
    car.definition,
  );
});

it.each<[string, LifeOpsCadence, LifeOpsWindowPolicy | undefined, object]>([
  [
    "daily",
    {
      kind: "times_per_day",
      slots: [
        {
          key: "time-1260",
          label: "9pm",
          minuteOfDay: 1260,
          durationMinutes: 45,
        },
      ],
    },
    undefined,
    {
      cadence: {
        kind: "times_per_day",
        slots: [expect.objectContaining({ minuteOfDay: 9 * 60 })],
      },
    },
  ],
  [
    "weekly",
    { kind: "weekly", weekdays: [1], windows: ["custom"] },
    {
      timezone: ZONE,
      windows: [
        ...resolveDefaultWindowPolicy(ZONE).windows,
        { name: "custom", label: "9pm", startMinute: 1260, endMinute: 1261 },
      ],
    },
    {
      windowPolicy: {
        windows: expect.arrayContaining([
          expect.objectContaining({ name: "custom", startMinute: 9 * 60 }),
        ]),
      },
    },
  ],
])(
  "moves a %s 9pm reminder named by its time to 9:00",
  async (_case, cadence, windowPolicy, moved) => {
    const vitamins = await seedReminder("Take vitamins", cadence, windowPolicy);
    extractorReturns("09:00");
    const result = await invoke(
      { action: "update", target: "Take vitamins" },
      ownerMessage(service, "move my 9pm vitamins reminder to 9", roomId),
    );
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(
      (await service.getDefinition(vitamins.definition.id)).definition,
    ).toMatchObject(moved);
  },
);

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

it.each([
  [
    "takes 9:15 tonight for today's 9:15 said at 8:02 PM",
    EVENING,
    "remind me today at 9:15 to call the dentist back",
    { dueInDays: 0, timeOfDay: "09:15" },
    "2026-10-14T04:15:00.000Z",
  ],
  [
    "keeps a 7:00 wake-up said at 2 PM for tomorrow morning",
    "2026-10-13T21:00:00.000Z",
    "wake me up at 7",
    { title: "Wake up", timeOfDay: "07:00" },
    "2026-10-14T14:00:00.000Z",
  ],
  [
    "keeps 09:15 said at 10 AM for tomorrow morning",
    "2026-10-13T17:00:00.000Z",
    "remind me at 09:15 to call the dentist back",
    { timeOfDay: "09:15" },
    "2026-10-14T16:15:00.000Z",
  ],
  [
    "keeps tonight for a 9pm reminder about tomorrow said at 6 PM",
    "2026-10-14T01:00:00.000Z",
    "remind me at 9pm to set an alarm for tomorrow",
    {
      title: "Set an alarm for tomorrow",
      timeOfDay: "21:00",
      dueDate: "2026-10-13",
    },
    "2026-10-14T04:00:00.000Z",
  ],
  [
    "keeps today for a 5pm reminder about tomorrow said at 9 AM",
    "2026-10-13T16:00:00.000Z",
    "remind me at 5pm to pack for tomorrow's trip",
    {
      title: "Pack for tomorrow's trip",
      timeOfDay: "17:00",
      dueDate: "2026-10-13",
    },
    "2026-10-14T00:00:00.000Z",
  ],
])("%s", async (_case, now, text, fields, dueAt) => {
  vi.setSystemTime(new Date(now));
  const useModel = vi.spyOn(fixture.runtime, "useModel");
  const result = await invoke(
    reminderPlan(fields),
    ownerMessage(service, text, roomId),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).not.toHaveBeenCalled();
  expect(await savedDueAts()).toEqual([dueAt]);
});

it("takes the planner's details time when its create plan has none", async () => {
  vi.setSystemTime(new Date("2026-10-14T06:27:46.000Z"));
  const result = await invoke(
    {
      ...reminderPlan({ title: "Water the plants", dueInDays: 1 }),
      details: { timeOfDay: "10:00" },
    },
    ownerMessage(
      service,
      "remind me tomorrow at 10am to water the plants",
      roomId,
    ),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(await savedDueAts()).toEqual(["2026-10-14T17:00:00.000Z"]);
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

it("reads a stated time the planner's one-off plan left out", async () => {
  vi.setSystemTime(new Date("2026-10-14T06:27:46.000Z"));
  const useModel = vi.spyOn(fixture.runtime, "useModel").mockResolvedValue(
    JSON.stringify({
      mode: "create",
      requestKind: "reminder",
      nativeProjection: null,
      title: "Water the plants",
      description: null,
      cadenceKind: "once",
      timeOfDay: "10:00",
      timeZone: null,
      dueDate: null,
      dueInDays: 1,
      dueWeekday: null,
      dueInMinutes: null,
      multiStep: false,
    }),
  );
  const result = await invoke(
    reminderPlan({ title: "Water the plants", dueInDays: 1 }),
    ownerMessage(
      service,
      "remind me tomorrow at 10am to water the plants",
      roomId,
    ),
  );
  expect(result.success, JSON.stringify(result)).toBe(true);
  expect(useModel).toHaveBeenCalledOnce();
  expect(await savedDueAts()).toEqual(["2026-10-14T17:00:00.000Z"]);
});
