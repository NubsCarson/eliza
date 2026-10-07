/** Exercises the registered field's parsed source binding and the real evaluator patch runner. */

import type { CalendarReadBinding } from "@elizaos/contracts";
import {
  AgentRuntime,
  type Memory,
  type MessageHandlerResult,
  promoteSubactionsToActions,
  runResponseHandlerEvaluators,
  stringToUuid,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  calendarActionPromotionOptions,
  calendarAction as ownerCalendarAction,
} from "../../plugin-personal-assistant/src/actions/calendar.ts";
import { calendarPlugin } from "./plugin.js";
import {
  calendarReadBindingEvaluator,
  calendarReadBindingField,
} from "./read-binding.js";

describe("Calendar operation bindings", () => {
  it("does not force a tool requirement for a conditional-only binding", async () => {
    const runtime = new AgentRuntime({
      character: { name: "Conditional binding", bio: [] },
      logLevel: "fatal",
    });
    const message: Memory = {
      id: stringToUuid("conditional"),
      agentId: runtime.agentId,
      roomId: stringToUuid("room"),
      entityId: stringToUuid("owner"),
      createdAt: 1000,
      content: { text: "If I have a note, read my next Calendar event" },
    };
    const handler: MessageHandlerResult = {
      processMessage: "RESPOND",
      thought: "",
      plan: {
        contexts: ["general"],
        requiresTool: false,
        intents: [message.content.text ?? ""],
        calendarReadBindings: [
          {
            intentId: "intent:1",
            operation: "next_event",
            execution: "conditional",
            sourceMessageId: message.id ?? "",
            roomId: message.roomId,
            actorId: message.entityId,
            requestedAt: 1000,
          },
        ],
      },
    };
    await runResponseHandlerEvaluators({
      runtime,
      message,
      state: { values: {}, data: {}, text: "" },
      messageHandler: handler,
      availableContexts: [],
      userRoles: ["OWNER"],
      evaluators: [calendarReadBindingEvaluator],
    });
    expect(handler.plan.requiresTool).toBe(false);
    expect(handler.plan.candidateActions).toEqual(["CALENDAR_NEXT_EVENT"]);
  });
  it("activates on the actual personal-assistant Calendar promotion path, not a bare parent", async () => {
    const runtime = new AgentRuntime({
      character: { name: "Registered Calendar", bio: [] },
      logLevel: "fatal",
    });
    for (const action of calendarPlugin.actions ?? [])
      runtime.registerAction(action);
    const context = {
      runtime,
      message: {
        id: stringToUuid("request"),
        agentId: runtime.agentId,
        entityId: stringToUuid("owner"),
        roomId: stringToUuid("room"),
        createdAt: 1000,
        content: { text: "Read my next Calendar event" },
      },
      state: { values: {}, data: {}, text: "" },
      senderRole: "OWNER" as const,
      turnSignal: new AbortController().signal,
    };
    expect(await calendarReadBindingField.shouldRun?.(context)).toBe(false);
    for (const action of promoteSubactionsToActions(
      ownerCalendarAction,
      calendarActionPromotionOptions,
    ))
      runtime.registerAction(action);
    expect(
      runtime.actions.some((action) => action.name === "CALENDAR_NEXT_EVENT"),
    ).toBe(true);
    expect(await calendarReadBindingField.shouldRun?.(context)).toBe(true);
    expect(
      await calendarReadBindingField.shouldRun?.({
        ...context,
        senderRole: "USER",
      }),
    ).toBe(false);
  });
  it.each([
    {
      text: "Read my next Calendar event",
      operation: "next_event",
      execution: "required",
      action: "CALENDAR_NEXT_EVENT",
    },
    {
      text: "Read my Calendar agenda for next week",
      operation: "feed",
      action: "CALENDAR_FEED",
    },
  ] as const)(
    "preserves the declared $operation rather than a feed heuristic for $text",
    async ({ text, operation, action }) => {
      const runtime = new AgentRuntime({
        character: { name: "Binding", bio: [] },
        logLevel: "fatal",
      });
      const message: Memory = {
        id: stringToUuid("current-request"),
        agentId: runtime.agentId,
        entityId: stringToUuid("owner"),
        roomId: stringToUuid("room"),
        createdAt: 1000,
        content: { text },
      };
      const state = { values: {}, data: {}, text: "" };
      const context = {
        runtime,
        message,
        state,
        senderRole: "OWNER" as const,
        turnSignal: new AbortController().signal,
      };
      const value = calendarReadBindingField.parse?.(
        [{ intentId: "intent:1", operation, execution: "required" }],
        context,
      );
      if (!value) throw new Error("Binding rejected");
      const parsed = { intents: [text], calendarReadBindings: value };
      const effect = await calendarReadBindingField.handle?.({
        ...context,
        parsed,
        value,
      });
      effect?.mutateResult?.(parsed);
      const bindings = parsed.calendarReadBindings as CalendarReadBinding[];
      expect(bindings).toEqual([
        {
          intentId: "intent:1",
          operation,
          execution: "required",
          sourceMessageId: message.id,
          roomId: message.roomId,
          actorId: message.entityId,
          requestedAt: 1000,
        },
      ]);
      const handler: MessageHandlerResult = {
        processMessage: "RESPOND",
        thought: "",
        plan: {
          contexts: ["general"],
          intents: [text],
          candidateActions: ["VIEWS_SHOW", "NOTES_LIST", "CALENDAR_FEED"],
          calendarReadBindings: bindings,
        },
      };
      await runResponseHandlerEvaluators({
        runtime,
        message,
        state,
        messageHandler: handler,
        availableContexts: [],
        userRoles: ["OWNER"],
        evaluators: [calendarReadBindingEvaluator],
      });
      expect(handler.plan.candidateActions).toEqual([
        "VIEWS_SHOW",
        "NOTES_LIST",
        action,
      ]);
      expect(handler.plan.intents).toEqual([text]);
      expect(handler.plan.contexts).toContain("calendar");
    },
  );
  it("tells Stage 1 a change's own lookup, a brief and reminders are not Calendar reads", () => {
    // Live 2026-10-07: 8 of 8 non-empty bindings bound a move/delete/cancel
    // lookup (restating "move the piano tuner thing" as a find), a brief or
    // rundown, or a reminder cancel as a Calendar read.
    const { description } = calendarReadBindingField;
    expect(description).toContain(
      "Finding an event to move, reschedule, rename, update, delete or cancel belongs to that change",
    );
    expect(description).toContain(
      "keep the change as its own intent, never restate it as a search, and use [] for it",
    );
    expect(description).toContain(
      "A brief, rundown or digest and reminders, todos or tasks are not Calendar reads; use [].",
    );
  });
  it("drops a binding that no Stage-1 routed domain serves and keeps routed ones", async () => {
    const runtime = new AgentRuntime({
      character: { name: "Routed binding", bio: [] },
      logLevel: "fatal",
    });
    for (const action of promoteSubactionsToActions(
      ownerCalendarAction,
      calendarActionPromotionOptions,
    ))
      runtime.registerAction(action);
    const message: Memory = {
      id: stringToUuid("bank-reminder"),
      agentId: runtime.agentId,
      entityId: stringToUuid("owner"),
      roomId: stringToUuid("room"),
      createdAt: 1000,
      content: { text: "never mind, cancel the bank one" },
    };
    const state = { values: {}, data: {}, text: "" };
    const context = {
      runtime,
      message,
      state,
      senderRole: "OWNER" as const,
      turnSignal: new AbortController().signal,
    };
    // Stage-1 output of step-1791372682775-lmc2nv, verbatim.
    const intents = [
      "cancel the saved 'call the bank' reminder scheduled for 8:11 am",
    ];
    const value = calendarReadBindingField.parse?.(
      [
        {
          intentId: "intent:1",
          operation: "search_events",
          execution: "required",
        },
      ],
      context,
    );
    if (!value) throw new Error("Binding rejected");
    const bind = async (contexts: string[]) => {
      const parsed = { contexts, intents, calendarReadBindings: value };
      const effect = await calendarReadBindingField.handle?.({
        ...context,
        parsed,
        value,
      });
      effect?.mutateResult?.(parsed);
      return { bindings: parsed.calendarReadBindings, effect };
    };
    const misrouted = await bind(["simple", "todos"]);
    expect(misrouted.bindings).toEqual([]);
    expect(misrouted.effect?.debug).toEqual([
      'Calendar read binding ignored: Stage-1 contexts ["todos"] do not include a context the bound read serves',
    ]);
    const handler: MessageHandlerResult = {
      processMessage: "RESPOND",
      thought: "",
      plan: {
        contexts: ["simple", "todos"],
        intents,
        calendarReadBindings: misrouted.bindings,
      },
    };
    await runResponseHandlerEvaluators({
      runtime,
      message,
      state,
      messageHandler: handler,
      availableContexts: [],
      userRoles: ["OWNER"],
      evaluators: [calendarReadBindingEvaluator],
    });
    expect(handler.plan.candidateActions).toBeUndefined();
    expect(handler.plan.requiresTool).toBeUndefined();
    expect(handler.plan.contexts).toEqual(["simple", "todos"]);
    for (const contexts of [["calendar"], ["general"], ["calendar", "tasks"]]) {
      const routed = await bind(contexts);
      expect(routed.bindings, JSON.stringify(contexts)).toHaveLength(1);
      expect(routed.effect?.debug).toBeUndefined();
    }
  });
  it("rejects caller-provided provenance and duplicate operation rows", () => {
    const context = {} as Parameters<
      NonNullable<typeof calendarReadBindingField.parse>
    >[1];
    expect(
      calendarReadBindingField.parse?.(
        [
          {
            intentId: "intent:1",
            operation: "next_event",
            execution: "required",
            actorId: "invented",
          },
        ],
        context,
      ),
    ).toBeNull();
    expect(
      calendarReadBindingField.parse?.(
        [
          {
            intentId: "intent:1",
            operation: "next_event",
            execution: "required",
          },
          {
            intentId: "intent:1",
            operation: "next_event",
            execution: "required",
          },
        ],
        context,
      ),
    ).toBeNull();
    expect(calendarReadBindingField.parse?.([], context)).toEqual([]);
    expect(calendarReadBindingField.parse?.(undefined, context)).toEqual([]);
  });
});
