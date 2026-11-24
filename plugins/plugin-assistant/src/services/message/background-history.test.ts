import {
  type ContextEvent,
  completionContextSources,
  type IAgentRuntime,
  logger,
  type Memory,
} from "@elizaos/core";
import { expect, it, vi } from "vitest";
import { createCalendarActionRunner } from "../../../../plugin-calendar/src/actions/calendar-handler.ts";
import { CalendarService } from "../../../../plugin-calendar/src/service/CalendarService.ts";
import { runEvaluator } from "../../runtime/evaluator.ts";
import {
  applyHistoryRetentionReview,
  HISTORY_CONTINUITY_SOURCE_COUNT,
  HISTORY_TURN_CHAR_BUDGET,
  prepareHistoryRetention,
  visibleHistoryEventIds,
} from "../../runtime/history-retention.ts";
import {
  ACTION_CONTEXT_ARG,
  runPlannerLoop,
} from "../../runtime/planner-loop.ts";
import {
  capturePlannerReplyRecovery,
  parseReplyRecoveryHistorySelection,
} from "./egress-policy.ts";
import {
  historyReferenceNotice,
  historyReferences,
  loadHistoryReferences,
  nativeHistoryReadBinding,
  projectBackgroundHistory,
  projectReviewedHistory,
  readHistoryContextRequests,
  requestedHistory,
  withBackgroundHistory,
} from "./history-discovery.ts";
import { executeV5PlannedToolCall } from "./planned-tool.ts";
import { renderMessageHandlerModelInput } from "./stage1-input.ts";

function fixture(
  owner = "owner",
  count = 30,
  retainFirst = true,
  evidence: ContextEvent[] = [],
) {
  const context = {
    id: "turn",
    metadata: { roomId: "room", messageId: "turn" },
    events: [
      ...Array.from({ length: count }, (_, i) => ({
        id: `history:${i}`,
        type: "segment" as const,
        source: "prior-dialogue",
        segment: {
          id: `history:${i}`,
          label: i % 2 ? "prior_message:agent" : "prior_message:user",
          content: `original-${i}: ${i === 0 ? "Never send mail" : "completed unrelated exchange"}`,
          stable: false,
          metadata: { roomId: "room", entityId: i % 2 ? "agent" : owner },
        },
      })),
      ...evidence,
    ],
  };
  const scope = { agentId: "agent", roomId: "room" };
  const prepared = prepareHistoryRetention(
    context,
    scope,
    null,
    "evidence",
    count,
  );
  const checkpoint = applyHistoryRetentionReview(prepared, {
    sourceSetId: prepared.sourceSetId,
    complete: true,
    retainSourceIds: retainFirst ? ["h1"] : [],
    deferSourceIds: prepared.candidates
      .slice(retainFirst ? 1 : 0)
      .map((s) => s.id),
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  const history = projectReviewedHistory(context, scope, checkpoint);
  if (!history) throw new Error("Missing validated projection");
  return { context, history, checkpoint, scope };
}
it("renders a validated background checkpoint in plain dialogue without a foreground source-selection task", () => {
  const { context, history } = fixture();
  const before = structuredClone(context);
  const input = renderMessageHandlerModelInput(
    { character: { name: "Eliza" } },
    context,
    [],
    { directMessage: true, nativeTools: true, history },
  );
  const text = JSON.stringify(input.messages);
  expect(text).toContain("Never send mail");
  expect(text).not.toContain("original-2:");
  expect(text).toContain("original-29:");
  expect(text).not.toContain("History source map");
  expect(text).toContain("history:all");
  expect(
    requestedHistory(context, history, { replyText: "hello" }, []),
  ).toEqual([]);
  expect(context).toEqual(before);
  expect(completionContextSources(context).sources).toHaveLength(30);
});

it.each([
  null,
  {},
  { mode: "selected", complete: false },
  { mode: "selected", complete: true, sourceSetId: "stale" },
])(
  "restores complete originals for explicit invalid foreground selections: %j",
  (completionContext) => {
    const { context, history } = fixture();
    expect(
      requestedHistory(context, history, { completionContext }, []),
    ).toEqual(["history:all"]);
  },
);

it("retains canonical originals and restores the first planner view without executing companion calls", async () => {
  const { context, history } = fixture();
  const full = withBackgroundHistory(context, history);
  const before = structuredClone(full);
  const calls: unknown[] = [];
  let effects = 0;
  const result = await runPlannerLoop({
    context: full,
    tools: [{ name: "READ", description: "Read a record" }],
    runtime: {
      useModel: async (_type, params) => {
        calls.push(params);
        if (calls.length === 1)
          return {
            text: "",
            toolCalls: [
              {
                id: "restore",
                name: "RESTORE_CONTEXT",
                arguments: {
                  scope: "history",
                  reason: "Need an older referent",
                },
              },
              { id: "blocked", name: "READ", arguments: {} },
            ],
          };
        return {
          text: "",
          toolCalls: [
            { id: "finish", name: "REPLY", arguments: { text: "Restored." } },
          ],
        };
      },
    },
    executeToolCall: async () => {
      effects++;
      throw new Error("Unexpected effect");
    },
    evaluate: async () => ({
      success: true,
      decision: "FINISH",
      messageToUser: "Restored.",
    }),
  });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[0])).not.toContain("original-2:");
  expect(JSON.stringify(calls[1])).toContain("original-2:");
  expect(
    result.trajectory.modelBaseContext?.metadata?.backgroundHistory,
  ).toBeUndefined();
  expect(effects).toBe(0);
  expect(full).toEqual(before);
});

it("keeps explicit foreground full/failure semantics and stale views fail open to originals", () => {
  const { context, history } = fixture();
  const full = withBackgroundHistory(context, history);
  for (const completionContext of [
    null,
    {},
    { mode: "full", complete: true },
    { mode: "selected", complete: false },
  ]) {
    expect(
      projectBackgroundHistory({
        ...full,
        metadata: { ...full.metadata, completionContext },
      }).applied,
    ).toBe(false);
  }
  const changed = structuredClone(full);
  changed.events[0].segment.content += "changed";
  expect(projectBackgroundHistory(changed).applied).toBe(false);
});

it("does not retry a background decision after all deferred originals have been loaded", () => {
  const { context, history } = fixture();
  const loaded = loadHistoryReferences(
    context,
    history,
    completionContextSources(context).sources.map((s) => `history:${s.id}`),
  );
  expect(
    projectBackgroundHistory(withBackgroundHistory(context, loaded.projection))
      .applied,
  ).toBe(false);
  expect(
    requestedHistory(
      context,
      loaded.projection,
      { replyText: "Done reading." },
      [],
    ),
  ).toEqual([]);
});

it("keeps non-dialogue committed effects even when an external event ID collides with deferred history", () => {
  const { context, history } = fixture();
  const effect = {
    id: "history:2",
    type: "segment" as const,
    source: "message-service",
    segment: {
      id: "effect",
      label: "runtime:historical_effects",
      content: "Committed effect must not repeat",
      stable: false,
    },
  };
  const full = withBackgroundHistory(
    { ...context, events: [...context.events, effect] },
    history,
  );
  const projected = projectBackgroundHistory(full);
  expect(projected.applied).toBe(true);
  expect(projected.context.events).toContain(effect);
});

it("keeps a reply's web reads only while that reply is visible", () => {
  const webReads = (reply: number) => ({
    id: `historical-web-reads:${reply}`,
    type: "segment" as const,
    source: "message-service",
    segment: {
      id: `historical-web-reads:${reply}`,
      label: "runtime:historical_web_reads",
      content: JSON.stringify({
        replySourceEventId: `history:${reply}`,
        scope:
          "Web pages fetched and searches made for that earlier reply. Not part of its text.",
        webReads: [{ url: `https://example.com/${reply}` }],
      }),
      stable: false,
    },
  });
  const deferred = webReads(3);
  const visible = webReads(29);
  const { context, history } = fixture("owner", 30, true, [deferred, visible]);
  const projected = projectBackgroundHistory(
    withBackgroundHistory(context, history),
  );
  expect(projected.applied).toBe(true);
  expect(projected.context.events).not.toContain(deferred);
  expect(projected.context.events).toContain(visible);
});

it("restores background originals for the evaluator without releasing a premature reply", async () => {
  const { context, history } = fixture();
  const full = withBackgroundHistory(context, history);
  const before = structuredClone(full);
  const trajectory = {
    context: full,
    modelBaseContext: full,
    steps: [],
    archivedSteps: [],
    plannedQueue: [],
    evaluatorOutputs: [],
  };
  const calls: unknown[] = [];
  let effects = 0;
  await runEvaluator({
    context: full,
    trajectory,
    runtime: {
      useModel: async (_type, params) => {
        calls.push(params);
        return JSON.stringify(
          calls.length === 1
            ? {
                thought: "Need older evidence",
                success: false,
                decision: "CONTINUE",
                contextRequest: "history",
              }
            : {
                thought: "Read originals",
                success: false,
                decision: "CONTINUE",
              },
        );
      },
    },
    effects: {
      messageToUser: async () => {
        effects++;
      },
      copyToClipboard: async () => {
        effects++;
      },
    },
  });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[0])).not.toContain("original-2:");
  expect(JSON.stringify(calls[1])).toContain("original-2:");
  expect(
    trajectory.modelBaseContext.metadata?.backgroundHistory,
  ).toBeUndefined();
  expect(effects).toBe(0);
  expect(full).toEqual(before);
});

it.each([
  "background",
  "null",
  "full",
  "incomplete",
  "stale",
  "wrong-request",
  "restored",
] as const)(
  "passes the authorized history view into real calendar create extraction without writing: %s",
  async (mode) => {
    const owner = "00000000-0000-0000-0000-000000000002";
    const { context, history } = fixture(owner);
    const full = withBackgroundHistory(context, history);
    if (mode === "restored")
      full.metadata = { ...full.metadata, plannerQueryTokensRestored: true };
    const before = structuredClone(full);
    const state = {
      values: { recentMessages: "UNSELECTED_PROVIDER_FALLBACK" },
      data: {},
      text: "other providers",
    };
    const stateBefore = structuredClone(state);
    const prompts: string[] = [];
    let writes = 0;
    const service = {
      getCalendarFeedSnapshot: async () => ({
        feed: {
          state: "complete",
          events: [],
          sources: [
            {
              status: "fresh",
              key: { grantId: "eliza-calendar", calendarId: "primary" },
            },
          ],
          timeMin: "2026-09-25T00:00:00Z",
          timeMax: "2026-10-09T00:00:00Z",
        },
        calendars: [],
      }),
      createCalendarEvent: async () => {
        writes++;
        throw new Error("Forbidden test write");
      },
    };
    const action = createCalendarActionRunner({
      runTextModel: async () => {
        throw new Error("Unexpected text inference");
      },
      runJsonModel: async ({ actionType, prompt }) => {
        expect(actionType).toBe("lifeops.calendar.extract_create_event");
        prompts.push(prompt);
        const evidence = [
          {
            sourceId: `current:${message.id}`,
            quote: String(message.content.text),
          },
        ];
        return {
          rawResponse: "{}",
          parsed: {
            requiresInput: true,
            clarification: "What time?",
            guestIntent: { state: "none", guests: [], evidence },
            noteIntent: {
              state: "none",
              sourceNote: null,
              descriptionMode: "extracted",
              evidence,
            },
          },
        };
      },
      recentConversationTexts: async () => [],
    });
    const runtime = {
      actions: [action],
      agentId: "agent",
      getRoom: async () => ({ id: "room", worldId: "world" }),
      getWorld: async () => ({
        id: "world",
        metadata: {
          ownership: { ownerId: owner },
          roles: { [owner]: "OWNER" },
          roleSources: { [owner]: "owner" },
        },
      }),
      getService: (name: string) =>
        name === CalendarService.serviceType ? service : undefined,
      getSetting: () => undefined,
      reportError: () => {},
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      useModel: async () => {
        throw new Error("No provider calls allowed");
      },
    } as unknown as IAgentRuntime;
    const message = {
      id: "turn",
      roomId: "room",
      entityId: owner,
      agentId: "agent",
      createdAt: Date.parse("2026-09-25T12:00:00Z"),
      content: {
        text: "CURRENT_REQUEST: Create a calendar appointment, but ask me for its time.",
      },
    } as Memory;
    const foreground =
      mode === "null"
        ? null
        : {
            mode: mode === "full" ? "full" : "selected",
            complete: mode !== "incomplete",
            sourceSetId:
              mode === "stale"
                ? "stale"
                : completionContextSources(full).sourceSetId,
            relevantSourceIds: ["h1"],
            constraintSourceIds: [],
            referentSourceIds: [],
            pendingIntentSourceIds: [],
          };
    if (mode === "wrong-request") message.id = "other-turn";
    const result = await executeV5PlannedToolCall({
      runtime,
      plannerRuntime: runtime,
      plannerContext: full,
      toolCall: {
        ...(["null", "full", "incomplete", "stale"].includes(mode)
          ? { completionContext: foreground }
          : {}),
        id: "proposed-create",
        name: "CALENDAR",
        params: {
          subaction: "create_event",
          title: "Appointment",
          details: { timeZone: "UTC" },
        },
      },
      executorCtx: {
        message,
        state,
        userRoles: ["OWNER"],
        activeContexts: ["calendar"],
      },
      executorOptions: { actions: [action] },
    });
    expect(prompts, JSON.stringify(result)).toHaveLength(1);
    if (mode === "wrong-request")
      expect(prompts[0]).not.toContain("Never send mail");
    else expect(prompts[0]).toContain("Never send mail");
    expect(prompts[0]).toContain("CURRENT_REQUEST:");
    if (mode === "wrong-request")
      expect(prompts[0]).not.toContain("original-29:");
    else expect(prompts[0]).toContain("original-29:");
    if (mode === "background" || mode === "wrong-request")
      expect(prompts[0]).not.toContain("original-2:");
    else expect(prompts[0]).toContain("original-2:");
    expect(prompts[0]).not.toContain("UNSELECTED_PROVIDER_FALLBACK");
    expect(result.success).toBe(false);
    expect(result.effectReceipts).toEqual(
      expect.arrayContaining([expect.objectContaining({ outcome: "noop" })]),
    );
    expect(writes).toBe(0);
    expect(full).toEqual(before);
    expect(state).toEqual(stateBefore);
  },
);

it.each([
  null,
  { complete: true, relevantSourceIds: ["h1"] },
  "valid-unoffered",
])(
  "does not certify an unoffered foreground review or reapply background projection: %j",
  async (review) => {
    const { context, history } = fixture();
    const full = withBackgroundHistory(context, history);
    const submittedReview =
      review === "valid-unoffered"
        ? {
            mode: "selected",
            complete: true,
            sourceSetId: completionContextSources(full).sourceSetId,
            // Valid canonical identity, but this hides the retained standing constraint
            // and selects an original absent from the actual partial model input.
            relevantSourceIds: ["h3"],
            constraintSourceIds: [],
            referentSourceIds: [],
            pendingIntentSourceIds: [],
          }
        : review;
    const calls: unknown[] = [];
    const executed: unknown[] = [];
    const result = await runPlannerLoop({
      context: full,
      tools: [{ name: "READ" }],
      runtime: {
        useModel: async (_type, params) => {
          calls.push(params);
          return {
            text: "",
            toolCalls:
              calls.length === 1
                ? [
                    {
                      id: "read",
                      name: "READ",
                      arguments: { [ACTION_CONTEXT_ARG]: submittedReview },
                    },
                  ]
                : [
                    {
                      id: "reply",
                      name: "REPLY",
                      arguments: { text: "Done." },
                    },
                  ],
          };
        },
      },
      executeToolCall: async (call) => {
        executed.push(call);
        return { success: true, text: "Read." };
      },
      evaluate: async () => ({ success: false, decision: "CONTINUE" }),
    });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0])).not.toContain("original-2:");
    expect(JSON.stringify(calls[0])).toContain("Never send mail");
    expect(
      JSON.stringify((calls[0] as { tools: unknown }).tools),
    ).not.toContain(ACTION_CONTEXT_ARG);
    expect(JSON.stringify(calls[1])).toContain("original-2:");
    expect(executed[0]).toMatchObject({ completionContext: null });
    expect(JSON.stringify(calls[1])).toContain("Never send mail");
    expect(
      result.trajectory.modelBaseContext?.metadata?.completionContext,
    ).toBeNull();
    expect(result.trajectory.modelBaseContext?.events).toEqual(full.events);
    expect(
      result.trajectory.modelBaseContext?.metadata?.backgroundHistory,
    ).toBeUndefined();
  },
);

it.each([
  "background",
  "foreground",
  "coding",
  "restored",
  "restored-metadata",
  "restored-split",
  "restored-context-only",
  "null",
  "full",
  "stale",
] as const)(
  "recovery retains source-bound history and complete escape on 440 originals: %s",
  (mode) => {
    const { context, history } = fixture("owner", 440, false);
    const full = withBackgroundHistory(context, history);
    if (mode === "foreground")
      full.metadata = {
        ...full.metadata,
        completionContext: {
          mode: "selected",
          sourceSetId: completionContextSources(full).sourceSetId,
          complete: true,
          relevantSourceIds: Array.from(
            { length: 10 },
            (_, i) => `h${431 + i}`,
          ),
          constraintSourceIds: [],
          referentSourceIds: [],
          pendingIntentSourceIds: [],
        },
      };
    if (mode === "restored-metadata" || mode === "restored-context-only")
      full.metadata = { ...full.metadata, plannerQueryTokensRestored: true };
    if (mode === "null")
      full.metadata = { ...full.metadata, completionContext: null };
    if (mode === "full")
      full.metadata = {
        ...full.metadata,
        completionContext: { mode: "full", complete: true },
      };
    if (mode === "stale") full.events[0].segment.content += " changed";
    if (mode === "restored")
      full.metadata = {
        ...full.metadata,
        backgroundHistory: undefined,
        plannerQueryTokensRestored: true,
      };
    const before = structuredClone(full);
    const current = {
      id: "current-request",
      type: "segment" as const,
      source: "message-service",
      segment: {
        id: "current-request",
        label: "current_request",
        content: "What is in Weekend bag?",
        stable: false,
      },
    };
    full.events.push(current);
    const pending = [{ name: "NOTES_GET", arguments: { id: "note-fixture" } }];
    const evaluatorOutputs = [{ success: false, decision: "CONTINUE" }];
    const recovery = capturePlannerReplyRecovery(
      { character: {}, agentId: "agent" } as IAgentRuntime,
      { id: "turn", roomId: "room", entityId: "owner", content: {} } as Memory,
      {
        context: full,
        modelBaseContext:
          mode === "restored-split"
            ? {
                ...full,
                metadata: {
                  ...full.metadata,
                  backgroundHistory: undefined,
                  plannerQueryTokensRestored: true,
                },
              }
            : mode === "restored-context-only"
              ? {
                  ...full,
                  metadata: {
                    ...full.metadata,
                    plannerQueryTokensRestored: undefined,
                  },
                }
              : full,
        plannedQueue: pending,
        evaluatorOutputs,
        codingMode: mode === "coding",
      } as Parameters<typeof capturePlannerReplyRecovery>[2],
    );
    expect(recovery.context).toContain("original-0:");
    expect(recovery.context).toContain("original-439:");
    expect(recovery.context).toContain("What is in Weekend bag?");
    expect(recovery.pendingToolCalls).toEqual(pending);
    expect(recovery.evaluatorOutputs).toEqual(evaluatorOutputs);
    const selected = parseReplyRecoveryHistorySelection(
      recovery.historySelection,
      recovery.context,
    );
    if (mode === "background" || mode === "foreground") {
      expect(selected).toBeDefined();
      expect(selected?.context).not.toContain("original-0:");
      expect(selected?.context.match(/original-\d+:/g)).toHaveLength(10);
      expect(selected?.context).toContain("What is in Weekend bag?");
      expect(
        parseReplyRecoveryHistorySelection(
          selected,
          recovery.context + " changed",
        ),
      ).toBeUndefined();
    } else expect(selected).toBeUndefined();
    expect(full.events.slice(0, -1)).toEqual(before.events);
    expect(full.metadata).toEqual(before.metadata);
  },
);

it("loads every deferred original for a full read that fits the budget", () => {
  const { context, history } = fixture();
  expect(
    loadHistoryReferences(context, history, ["history:all"]).projection,
  ).toBeUndefined();
});

it("caps a long full read at the newest deferred originals and says what remains", () => {
  const { context, history } = fixture("owner", 1500, false);
  const sources = completionContextSources(context).sources;
  const read = loadHistoryReferences(context, history, ["history:all"]);
  const capped = read.projection?.cappedFullRead;
  expect(capped).toBeDefined();
  expect(capped?.loaded).toBeGreaterThan(0);
  expect(capped?.loaded).toBeLessThan(capped?.total ?? 0);
  const deferred = sources.filter(
    (source) => !history?.visibleEventIds.has(source.event.id),
  );
  expect(read.projection?.loadedSourceIds.has(deferred.at(-1)?.id ?? "")).toBe(
    true,
  );
  expect(read.projection?.loadedSourceIds.has(deferred[0].id)).toBe(false);
  const loadedChars = sources
    .filter((source) => read.projection?.loadedSourceIds.has(source.id))
    .reduce((sum, source) => sum + source.event.segment.content.length, 0);
  expect(loadedChars).toBeLessThanOrEqual(40_000);
  expect(historyReferenceNotice(context, read.projection)).toContain(
    `history_full_read_capped: the full read loaded the newest ${capped?.loaded} of ${capped?.total} earlier originals.`,
  );
});

it("keeps unreviewed originals inline only within the turn budget", () => {
  const { context, scope } = fixture("owner", 1500, false);
  const prepared = prepareHistoryRetention(
    context,
    scope,
    null,
    "evidence",
    100,
  );
  const checkpoint = applyHistoryRetentionReview(prepared, {
    sourceSetId: prepared.sourceSetId,
    complete: true,
    retainSourceIds: [],
    deferSourceIds: prepared.candidates.map((s) => s.id),
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  const sources = completionContextSources(context).sources;
  const visible = visibleHistoryEventIds(context, scope, checkpoint);
  expect(visible?.has(sources.at(-1)?.event.id ?? "")).toBe(true);
  expect(visible?.has(sources[100].event.id)).toBe(false);
  const unreviewedChars = sources
    .slice(100, -HISTORY_CONTINUITY_SOURCE_COUNT)
    .filter((source) => visible?.has(source.event.id))
    .reduce((sum, source) => sum + source.event.segment.content.length, 0);
  expect(unreviewedChars).toBeGreaterThan(0);
  expect(unreviewedChars).toBeLessThanOrEqual(HISTORY_TURN_CHAR_BUDGET);
});

it("stops offering a full read once one was capped", () => {
  const { context, history, scope } = fixture("owner", 1500, false);
  const capped = loadHistoryReferences(context, history, [
    "history:all",
  ]).projection;
  expect(capped?.cappedFullRead).toBeDefined();
  const offered = historyReferences(context, capped);
  expect(offered.has("history:all")).toBe(false);
  expect(offered.has("history:h1")).toBe(true);
  expect(
    nativeHistoryReadBinding(context, capped, offered, scope)?.all,
  ).toBeUndefined();
  expect(historyReferenceNotice(context, capped)).not.toContain(
    "Use history:all",
  );
});

it.each(["history:all", "reread", "search"] as const)(
  "keeps the capped view and ends history reads on a repeated full read: %s",
  (trigger) => {
    const { context, history, scope } = fixture("owner", 1500, false);
    const first = loadHistoryReferences(context, history, ["history:all"]);
    const capped = first.projection;
    if (!capped?.cappedFullRead) throw new Error("expected a capped read");
    const newest = completionContextSources(context)
      .sources.filter((source) => capped.loadedSourceIds.has(source.id))
      .at(-1);
    if (!newest) throw new Error("expected a loaded original");
    // history:all is no longer offered, but it is still accepted.
    const raw = {
      contextRequests: [
        trigger === "history:all"
          ? "history:all"
          : trigger === "reread"
            ? `history:${newest.id}`
            : // Only the already loaded original matches.
              `history:search:${newest.event.segment.content.split(" ")[0]}`,
      ],
    };
    const requested = requestedHistory(
      context,
      capped,
      raw,
      readHistoryContextRequests(
        context,
        capped,
        raw,
        historyReferences(context, capped),
      ),
    );
    const second = loadHistoryReferences(context, capped, requested);
    const none = new Set<string>();
    expect(second.projection?.cappedFullRead).toEqual({
      ...capped.cappedFullRead,
      closed: true,
    });
    expect(second.projection?.loadedSourceIds).toEqual(capped.loadedSourceIds);
    expect(historyReferences(context, second.projection).size).toBe(0);
    expect(
      nativeHistoryReadBinding(context, second.projection, none, scope),
    ).toBeUndefined();
    expect(
      requestedHistory(
        context,
        second.projection,
        { completionContext: {} },
        [],
      ),
    ).toEqual([]);
    expect(() =>
      readHistoryContextRequests(
        context,
        second.projection,
        { contextRequests: ["history:search:original"] },
        none,
      ),
    ).toThrowError(
      expect.objectContaining({ code: "CONTEXT_DISCOVERY_INVALID_REQUEST" }),
    );
    const closed =
      "history reads are closed for this turn; decide from the shown originals.";
    const notice = historyReferenceNotice(context, second.projection);
    expect(notice.endsWith(closed)).toBe(true);
    expect(notice).not.toContain("History index");
    const stage1 = JSON.stringify(
      renderMessageHandlerModelInput(
        { character: { name: "Eliza" } },
        context,
        [],
        { directMessage: true, nativeTools: true, history: second.projection },
      ).messages,
    );
    expect(stage1).toContain(closed);
    expect(stage1).not.toContain("Read missing constraints");
  },
);

it("loads at least one original when the newest alone exceeds the budget", () => {
  const { context, history } = fixture("owner", 1500, false);
  if (!history) throw new Error("expected a history projection");
  const newest = completionContextSources(context)
    .sources.filter((source) => !history.visibleEventIds.has(source.event.id))
    .at(-1);
  if (!newest) throw new Error("expected a deferred original");
  newest.event.segment.content = "x".repeat(40_001);
  // The source set binds content, so rebind the projection to the edit.
  const read = loadHistoryReferences(
    context,
    { ...history, sourceSetId: completionContextSources(context).sourceSetId },
    ["history:all"],
  );
  expect(read.projection?.cappedFullRead?.loaded).toBe(1);
  expect(read.projection?.loadedSourceIds.has(newest.id)).toBe(true);
});

it("names the originals a turn does not show", () => {
  const { context, history } = fixture("owner", 1500, false);
  const sources = completionContextSources(context).sources;
  const hidden = sources.filter(
    (source) => !history?.visibleEventIds.has(source.event.id),
  );
  expect(hidden.length).toBeGreaterThan(0);
  expect(historyReferenceNotice(context, history)).toContain(
    `history_not_shown: ${hidden.length} of ${sources.length} originals, the earliest history:${hidden[0].id}.`,
  );
});

/** fixture() originals, each padded to `chars`, with no review applied yet.
 * fixture()'s own review is discarded; only its context and scope are reused. */
function padded(count: number, chars: number) {
  const { context, scope } = fixture("owner", count, false);
  for (const source of completionContextSources(context).sources)
    source.event.segment.content = source.event.segment.content.padEnd(
      chars,
      ".",
    );
  return {
    context,
    scope,
    prepared: prepareHistoryRetention(context, scope, null, "padded", count),
  };
}

it("rejects a complete review that classifies none of its candidates", () => {
  const { context, scope } = fixture();
  const prepared = prepareHistoryRetention(context, scope, null, "next", 30);
  expect(() =>
    applyHistoryRetentionReview(prepared, {
      sourceSetId: prepared.sourceSetId,
      complete: true,
      retainSourceIds: [],
      deferSourceIds: [],
      uncertainSourceIds: [],
      dependencyGroups: [],
    }),
  ).toThrow("Complete review left its candidates unclassified");
});

it("rejects a review whose omitted originals exceed one turn and keeps accepted omissions retained", () => {
  const { context, scope } = fixture();
  const small = prepareHistoryRetention(context, scope, null, "next", 30);
  expect(
    applyHistoryRetentionReview(small, {
      sourceSetId: small.sourceSetId,
      complete: true,
      retainSourceIds: [],
      deferSourceIds: small.candidates.slice(0, -1).map((s) => s.id),
      uncertainSourceIds: [],
      dependencyGroups: [],
    }).retainedEventIds,
  ).toEqual(["history:29"]);
  const { prepared } = padded(60, 1_000);
  expect(() =>
    applyHistoryRetentionReview(prepared, {
      sourceSetId: prepared.sourceSetId,
      complete: true,
      retainSourceIds: [],
      deferSourceIds: ["h1"],
      uncertainSourceIds: [],
      dependencyGroups: [],
    }),
  ).toThrow("Complete review left its candidates unclassified");
});

it("rejects a review of new sources that keeps more than one turn without deferring any", () => {
  const keepAll = (target: ReturnType<typeof prepareHistoryRetention>) => ({
    sourceSetId: target.sourceSetId,
    complete: true,
    retainSourceIds: target.candidates.map((s) => s.id),
    deferSourceIds: [] as string[],
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  const large = padded(60, 1_000);
  expect(() =>
    applyHistoryRetentionReview(large.prepared, keepAll(large.prepared)),
  ).toThrow("Review kept more than one turn carries without deferring any");
  const { context, scope } = fixture();
  const small = prepareHistoryRetention(context, scope, null, "next", 30);
  expect(
    applyHistoryRetentionReview(small, keepAll(small)).retainedEventIds,
  ).toHaveLength(30);
  // The no-new-source carry-forward keeps a stored set, however large.
  const stored = applyHistoryRetentionReview(large.prepared, {
    ...keepAll(large.prepared),
    retainSourceIds: large.prepared.candidates.slice(1).map((s) => s.id),
    deferSourceIds: ["h1"],
  });
  const carried = prepareHistoryRetention(
    large.context,
    large.scope,
    stored,
    "carry",
    60,
  );
  expect(carried.candidates).toHaveLength(59);
  expect(applyHistoryRetentionReview(carried, keepAll(carried))).toEqual(
    stored,
  );
});

it("shows every retained original even when they exceed the turn budget", () => {
  const { context, scope, prepared } = padded(300, 500);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const checkpoint = applyHistoryRetentionReview(prepared, {
    sourceSetId: prepared.sourceSetId,
    complete: true,
    retainSourceIds: prepared.candidates.slice(1).map((s) => s.id),
    deferSourceIds: ["h1"],
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  const sources = completionContextSources(context).sources;
  const history = projectReviewedHistory(context, scope, checkpoint);
  // The accepted review reports its over-budget retained set once; views do not.
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
  for (const source of sources.slice(1))
    expect(history?.visibleEventIds.has(source.event.id)).toBe(true);
  expect(history?.visibleEventIds.has(sources[0].event.id)).toBe(false);
  expect(historyReferenceNotice(context, history)).toContain(
    "history_not_shown: 1 of 300 originals, the earliest history:h1.",
  );
});

it("shows every retained original and a bounded unreviewed run when both exceed the budget", () => {
  const { context, scope } = padded(300, 500);
  const prepared = prepareHistoryRetention(context, scope, null, "part", 200);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const checkpoint = applyHistoryRetentionReview(prepared, {
    sourceSetId: prepared.sourceSetId,
    complete: true,
    retainSourceIds: prepared.candidates.slice(1).map((s) => s.id),
    deferSourceIds: ["h1"],
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  warn.mockRestore();
  const sources = completionContextSources(context).sources;
  const visible = visibleHistoryEventIds(context, scope, checkpoint);
  for (const source of sources.slice(1, 200))
    expect(visible?.has(source.event.id)).toBe(true);
  // The unreviewed originals outside the continuity floor are one newest run
  // within the budget.
  const unreviewed = sources
    .slice(200, -HISTORY_CONTINUITY_SOURCE_COUNT)
    .map((source) => visible?.has(source.event.id) ?? false);
  const shown = unreviewed.filter(Boolean).length;
  expect(shown).toBeGreaterThan(0);
  expect(unreviewed).toEqual(
    unreviewed.map((_, i) => i >= unreviewed.length - shown),
  );
  expect(shown * 500).toBeLessThanOrEqual(HISTORY_TURN_CHAR_BUDGET);
  expect(unreviewed.length * 500).toBeGreaterThan(HISTORY_TURN_CHAR_BUDGET);
});

it("keeps a retained original visible ahead of an over-budget unreviewed backlog", () => {
  const { context, scope } = fixture("owner", 1500, false);
  const prepared = prepareHistoryRetention(
    context,
    scope,
    null,
    "evidence",
    100,
  );
  const checkpoint = applyHistoryRetentionReview(prepared, {
    sourceSetId: prepared.sourceSetId,
    complete: true,
    retainSourceIds: ["h1"],
    deferSourceIds: prepared.candidates.slice(1).map((s) => s.id),
    uncertainSourceIds: [],
    dependencyGroups: [],
  });
  const sources = completionContextSources(context).sources;
  const visible = visibleHistoryEventIds(context, scope, checkpoint);
  expect(sources[0].event.segment.content).toContain("Never send mail");
  expect(visible?.has(sources[0].event.id)).toBe(true);
  expect(visible?.has(sources[100].event.id)).toBe(false);
  expect(
    visible?.has(
      sources.at(-HISTORY_CONTINUITY_SOURCE_COUNT - 1)?.event.id ?? "",
    ),
  ).toBe(true);
});
