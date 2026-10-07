/**
 * Verifies subAgentFailureResponseEvaluator.
 * Deterministic unit test of pure helpers; no runtime, no live model.
 */
import type {
  Memory,
  MessageHandlerResult,
  ResponseHandlerEvaluatorContext,
} from "@elizaos/core";
import { SIMPLE_CONTEXT_ID } from "@elizaos/plugin-assistant";
import { describe, expect, it } from "vitest";
import { subAgentFailureResponseEvaluator } from "../../src/evaluators/sub-agent-failure.js";

function makeContext(overrides: {
  text?: string;
  source?: string;
  metadata?: Record<string, unknown>;
  messageHandler?: Partial<MessageHandlerResult>;
}): ResponseHandlerEvaluatorContext {
  const messageHandler: MessageHandlerResult = {
    processMessage: "RESPOND",
    thought: "",
    plan: {
      contexts: ["general"],
      reply: "",
      requiresTool: true,
      ...overrides.messageHandler?.plan,
    },
    ...overrides.messageHandler,
  };
  const message = {
    id: "00000000-0000-0000-0000-000000000001",
    entityId: "00000000-0000-0000-0000-000000000002",
    agentId: "00000000-0000-0000-0000-000000000003",
    roomId: "00000000-0000-0000-0000-000000000004",
    content: {
      text:
        overrides.text ??
        "[sub-agent: text-my-ex (claude) — error]\nACP session failed: registration request timed out.",
      source: overrides.source ?? "sub_agent",
      metadata: {
        subAgent: true,
        subAgentEvent: "error",
        subAgentLabel: "text-my-ex",
        ...overrides.metadata,
      },
    },
  } as Memory;
  return {
    runtime: {} as never,
    message,
    state: {} as never,
    messageHandler,
    availableContexts: [{ id: SIMPLE_CONTEXT_ID, description: "simple" }],
  };
}

describe("subAgentFailureResponseEvaluator", () => {
  it("ships the model's own failure reply instead of a canned retry offer", () => {
    // Live 2026-10-07: "Couldn't finish the "haiku wall web app" task —
    // Authentication required. Want me to retry?" replaced the model's reply.
    const modelReply =
      "the haiku wall didn't build: codex's login on the box expired. run codex login --device-auth and i'll pick it back up.";
    const context = makeContext({
      messageHandler: {
        plan: { contexts: ["general"], reply: modelReply, requiresTool: true },
      } as Partial<MessageHandlerResult>,
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
    const result = subAgentFailureResponseEvaluator.evaluate(context);
    expect(result.reply).toBeUndefined();
    expect(result.clearReply).toBeUndefined();
    expect(result.processMessage).toBe("RESPOND");
    expect(result.requiresTool).toBe(false);
    expect(result.setContexts).toEqual([SIMPLE_CONTEXT_ID]);
    expect(result.clearCandidateActions).toBe(true);
    expect(result.clearParentActionHints).toBe(true);
  });

  it("lets the planner phrase the failure when Stage 1 chose silence", () => {
    // Live 2026-10-07: Stage 1 answered the first auth error with IGNORE.
    const context = makeContext({
      messageHandler: { processMessage: "IGNORE" },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
    const result = subAgentFailureResponseEvaluator.evaluate(context);
    expect(result.reply).toBeUndefined();
    expect(result.processMessage).toBe("RESPOND");
    expect(result.requiresTool).toBe(false);
    expect(result.setContexts).toEqual(["general"]);
    expect(result.clearCandidateActions).toBe(true);
  });

  it("also fires for state_lost_exhausted and round_trip_cap_exceeded", () => {
    for (const subAgentEvent of [
      "state_lost_exhausted",
      "round_trip_cap_exceeded",
    ]) {
      const context = makeContext({ metadata: { subAgentEvent } });
      expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
    }
  });

  it("lets the model phrase a genuine stop the router relayed as facts", () => {
    // The fixed "<label> — stopped before completion." synthesis line is
    // replaced by a router-relayed stop; the planner phrases it.
    const context = makeContext({
      text: "[sub-agent: bubble pop toy web app (claude) — stopped]\nThe sub-agent session stopped before it reported a result for this task (exit code 137); no completion or failure was delivered for it.",
      metadata: {
        subAgentEvent: "stopped",
        subAgentLabel: "bubble pop toy web app",
      },
      messageHandler: { processMessage: "IGNORE" },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
    const result = subAgentFailureResponseEvaluator.evaluate(context);
    expect(result.reply).toBeUndefined();
    expect(result.processMessage).toBe("RESPOND");
    expect(result.setContexts).toEqual(["general"]);
  });

  it("does NOT fire for a clean task_complete (that is the completion evaluator's job)", () => {
    const context = makeContext({
      metadata: { subAgentEvent: "task_complete" },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(false);
  });

  it("fires for a verify-failed task_complete with no URL that probed live", () => {
    // The completion evaluator's gate steps aside for this shape (it requires
    // at least one live URL to relay a caveated deliverable), so without the
    // failure twin the outcome rides on the planner volunteering a reply.
    const context = makeContext({
      text: "[sub-agent: bean-bar (claude) — task_complete]\nBuild finished.\n[verification: the following URL(s) the sub-agent referenced are NOT reachable — do NOT tell the user the app is live]\n  - https://example.org/apps/bean-bar/ → HTTP 404",
      metadata: { subAgentEvent: "task_complete", subAgentLabel: "bean-bar" },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
    const result = subAgentFailureResponseEvaluator.evaluate(context);
    expect(result.reply).toBeUndefined();
  });

  it("does NOT fire for a verify-failed task_complete that still has a live URL", () => {
    // A caveated deliverable exists — the completion evaluator owns that turn.
    const context = makeContext({
      text: "[sub-agent: bean-bar (claude) — task_complete]\nBuild finished.\n[verification: the following URL(s) the sub-agent referenced are NOT reachable — do NOT tell the user the app is live]\n  - https://example.org/apps/bean-bar/style.css → HTTP 404",
      metadata: {
        subAgentEvent: "task_complete",
        subAgentLabel: "bean-bar",
        subAgentVerifiedUrls: ["https://example.org/apps/bean-bar/"],
      },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(false);
  });

  it("fires when every metadata-verified URL is in the completion's dead list", () => {
    // Route-alias expansion can stamp a public URL as "verified" even though
    // its direct probe was dead; a dead-listed URL is not a deliverable.
    const context = makeContext({
      text: "[sub-agent: bean-bar (claude) — task_complete]\nBuild finished.\n[verification: the following URL(s) the sub-agent referenced are NOT reachable — do NOT tell the user the app is live]\n  - https://example.org/apps/bean-bar/ → HTTP 404",
      metadata: {
        subAgentEvent: "task_complete",
        subAgentLabel: "bean-bar",
        subAgentVerifiedUrls: ["https://example.org/apps/bean-bar/"],
      },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
  });

  it("does NOT fire for non sub-agent messages", () => {
    const context = makeContext({
      source: "discord",
      metadata: { subAgent: false },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(false);
  });

  it("defers to the planner when it is taking a concrete follow-up action", () => {
    const context = makeContext({
      messageHandler: {
        plan: {
          contexts: ["general"],
          reply: "",
          requiresTool: true,
          candidateActions: ["TASKS_SEND_TO_AGENT"],
        },
      } as Partial<MessageHandlerResult>,
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(false);
  });

  it.each([
    ["candidate TASKS", { candidateActions: ["TASKS"] }],
    [
      "candidate TASKS_SPAWN_AGENT",
      { candidateActions: ["TASKS_SPAWN_AGENT"] },
    ],
    ["parent TASKS", { parentActionHints: ["TASKS"] }],
  ])("ignores stale generic task hints: %s", (_label, plan) => {
    const context = makeContext({
      messageHandler: {
        plan: {
          contexts: ["general"],
          reply: "",
          requiresTool: true,
          ...plan,
        },
      } as Partial<MessageHandlerResult>,
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(true);
  });

  it("does NOT fire when the turn is already STOP", () => {
    const context = makeContext({
      messageHandler: { processMessage: "STOP" },
    });
    expect(subAgentFailureResponseEvaluator.shouldRun(context)).toBe(false);
  });
});
