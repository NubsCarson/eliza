/**
 * Verifies activeSubAgentsProvider.
 * Deterministic unit test with a stubbed runtime; no live model.
 */
import type { IAgentRuntime } from "@elizaos/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeSubAgentsProvider } from "../../src/providers/active-sub-agents.js";
import { TASK_WATCHDOG_SERVICE_TYPE } from "../../src/services/task-watchdog-service.js";
import type { SessionInfo } from "../../src/services/types.js";
import {
  memory,
  runtimeWith,
  serviceMock,
  state,
} from "../../src/test-utils/action-test-utils.js";

const ROOM = "11111111-2222-3333-4444-555555555555";
const USER = "ffffffff-1111-2222-3333-444444444444";

function sub(overrides: Partial<SessionInfo> = {}): SessionInfo {
  const now = new Date("2026-05-07T12:00:00.000Z");
  return {
    id: "01234567-89ab-cdef-0123-456789abcdef",
    name: "demo",
    agentType: "codex",
    workdir: "/Users/x/work/repo",
    status: "ready",
    approvalPreset: "standard",
    createdAt: now,
    lastActivityAt: now,
    metadata: { label: "demo", roomId: ROOM, userId: USER },
    ...overrides,
  };
}

describe("activeSubAgentsProvider", () => {
  it("returns empty when service is missing", async () => {
    const runtime = runtimeWith(undefined);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toBe("");
    expect((result.data as { sessions: unknown[] }).sessions).toEqual([]);
  });

  it("includes only sessions with origin metadata", async () => {
    const sessions = [
      sub({ id: "00000000-aaaa-bbbb-cccc-000000000001", status: "ready" }),
      sub({
        id: "00000000-aaaa-bbbb-cccc-000000000002",
        status: "ready",
        metadata: { label: "no-origin" },
      }),
    ];
    const service = serviceMock({
      listSessions: () => sessions,
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("00000000-aaaa-bbbb-cccc-000000000001");
    expect(result.text).not.toContain("00000000-aaaa-bbbb-cccc-000000000002");
    expect(
      (result.data as { sessions: { sessionId: string }[] }).sessions,
    ).toHaveLength(1);
  });

  it("filters out terminal sessions", async () => {
    const sessions = [
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000001", status: "completed" }),
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000002", status: "stopped" }),
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000003", status: "error" }),
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000004", status: "errored" }),
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000005", status: "cancelled" }),
      sub({ id: "11111111-aaaa-bbbb-cccc-000000000006", status: "ready" }),
    ];
    const service = serviceMock({
      listSessions: () => sessions,
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("11111111-aaaa-bbbb-cccc-000000000006");
    expect(result.text).not.toContain("000000000001");
    expect(result.text).not.toContain("000000000005");
  });

  it("sorts deterministically by sessionId for cache stability", async () => {
    const sessions = [
      sub({ id: "00000000-bbbb-bbbb-bbbb-000000000003", status: "ready" }),
      sub({ id: "00000000-bbbb-bbbb-bbbb-000000000001", status: "ready" }),
      sub({ id: "00000000-bbbb-bbbb-bbbb-000000000002", status: "ready" }),
    ];
    const service = serviceMock({
      listSessions: () => sessions,
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    const text = result.text ?? "";
    const i1 = text.indexOf("000000000001");
    const i2 = text.indexOf("000000000002");
    const i3 = text.indexOf("000000000003");
    expect(i1).toBeGreaterThan(-1);
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
  });

  it("excludes volatile fields (timestamps) for cache stability", async () => {
    const sessions = [sub({ status: "ready" })];
    const service = serviceMock({
      listSessions: () => sessions,
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(result.text).not.toMatch(/lastActivity/i);
  });

  it("instructs the model on the action choices", async () => {
    const sessions = [sub({ status: "blocked" })];
    const service = serviceMock({
      listSessions: () => sessions,
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("SEND_TO_AGENT");
    expect(result.text).toContain("STOP_AGENT");
    expect(result.text).toContain("REPLY");
  });

  it("preserves complete session output and workdir in planner context", async () => {
    const completeOutput = Array.from(
      { length: 25 },
      (_, index) => `event-${index}`,
    ).join("\n");
    const getSessionOutput = vi.fn(async () => completeOutput);
    const service = serviceMock({
      listSessions: () => [sub({ status: "running" })],
      getSessionOutput,
    });
    const runtime = runtimeWith(service);

    const result = await activeSubAgentsProvider.get(runtime, memory(), state);

    expect(getSessionOutput).toHaveBeenCalledWith(
      "01234567-89ab-cdef-0123-456789abcdef",
    );
    expect(result.text).toContain("event-0");
    expect(result.text).toContain("event-24");
    expect(result.text).toContain("workdir=/Users/x/work/repo");
    expect(
      (result.data as { sessions: Array<{ workdir: string }> }).sessions[0]
        ?.workdir,
    ).toBe("/Users/x/work/repo");
  });

  it("references live output from the discovery text instead of inlining it", async () => {
    const completeOutput = `[tool output: $ ls data/apps/]\n${Array.from(
      { length: 400 },
      (_, index) => `app-${index}`,
    ).join("\n")}\n<!DOCTYPE html><html>...</html>`;
    const service = serviceMock({
      listSessions: () => [
        sub({ status: "ready" }),
        sub({ id: "01234567-89ab-cdef-0123-000000000002", status: "ready" }),
      ],
      getSessionOutput: vi.fn(async (id: string) =>
        id === "01234567-89ab-cdef-0123-456789abcdef" ? completeOutput : "",
      ),
    });
    const runtime = runtimeWith(service);

    const result = await activeSubAgentsProvider.get(runtime, memory(), state);

    // The complete reference keeps every byte; discovery keeps every session.
    expect(result.text).toContain(completeOutput);
    const discovery = result.discoveryText ?? "";
    expect(discovery).not.toContain("app-0");
    expect(discovery).toContain(
      `sessionId=01234567-89ab-cdef-0123-456789abcdef agentType=codex status=active workdir=/Users/x/work/repo liveOutputChars=${completeOutput.length}`,
    );
    expect(discovery).toMatch(
      /sessionId=01234567-89ab-cdef-0123-000000000002 agentType=codex status=active workdir=\/Users\/x\/work\/repo$/m,
    );
    expect(discovery).toContain("ACTIVE_SUB_AGENTS provider reference");
    expect(discovery).toContain("SEND_TO_AGENT");
    expect(discovery.length).toBeLessThan((result.text ?? "").length);
  });

  it("publishes no discovery text when no session has output", async () => {
    const service = serviceMock({
      listSessions: () => [sub({ status: "ready" })],
      getSessionOutput: vi.fn(async () => "  "),
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("status=active");
    expect(result.discoveryText).toBeUndefined();
  });

  it("buckets transient statuses into 'active' for cache stability", async () => {
    const transient = [
      "ready",
      "running",
      "busy",
      "tool_running",
      "authenticating",
    ];
    for (const status of transient) {
      const service = serviceMock({
        listSessions: () => [sub({ status })],
      });
      const runtime = runtimeWith(service);
      const result = await activeSubAgentsProvider.get(
        runtime,
        memory(),
        state,
      );
      expect(result.text).toContain("status=active");
      expect(result.text).not.toContain(`status=${status}`);
    }
  });

  it("preserves 'blocked' status (distinct from 'active' for the planner)", async () => {
    const service = serviceMock({
      listSessions: () => [sub({ status: "blocked" })],
    });
    const runtime = runtimeWith(service);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("status=blocked");
  });

  it("renders identical text when only transient status flips occur", async () => {
    const sessionA = sub({ status: "ready" });
    const sessionB = sub({ status: "tool_running" });
    const sessionC = sub({ status: "busy" });
    const runs = [sessionA, sessionB, sessionC].map(async (s) => {
      const service = serviceMock({ listSessions: () => [s] });
      const runtime = runtimeWith(service);
      const result = await activeSubAgentsProvider.get(
        runtime,
        memory(),
        state,
      );
      return result.text;
    });
    const texts = await Promise.all(runs);
    expect(texts[0]).toBe(texts[1]);
    expect(texts[1]).toBe(texts[2]);
  });

  it("surfaces approachingCap from the watchdog alongside stalled (#8901)", async () => {
    const hot = sub({
      id: "00000000-cccc-bbbb-aaaa-000000000010",
      status: "running",
    });
    const quiet = sub({
      id: "00000000-cccc-bbbb-aaaa-000000000011",
      status: "running",
    });
    const acpService = serviceMock({ listSessions: () => [hot, quiet] });
    const watchdog = {
      getStalledSessionIds: () => [quiet.id],
      getApproachingCapSessionIds: () => [{ id: hot.id, kind: "round-trip" }],
    };
    const runtime = {
      getService: vi.fn((t: string) =>
        t === "ACP_SERVICE" || t === "ACP_SUBPROCESS_SERVICE"
          ? acpService
          : t === TASK_WATCHDOG_SERVICE_TYPE
            ? watchdog
            : null,
      ),
      hasService: vi.fn(() => true),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as never as IAgentRuntime;

    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("approachingCap=round-trip");

    const data = result.data as {
      sessions: Array<{
        sessionId: string;
        stalled: boolean;
        approachingCap: string | null;
      }>;
    };
    const hotRow = data.sessions.find((s) => s.sessionId === hot.id);
    const quietRow = data.sessions.find((s) => s.sessionId === quiet.id);
    expect(hotRow?.approachingCap).toBe("round-trip");
    expect(hotRow?.stalled).toBe(false);
    expect(quietRow?.stalled).toBe(true);
    expect(quietRow?.approachingCap).toBeNull();
  });
});

describe("activeSubAgentsProvider in-flight tasks (live 2026-10-07)", () => {
  const HOUR = 60 * 60 * 1000;
  function task(
    id: string,
    status: string,
    roomId: string,
    ageMs: number,
  ): Record<string, unknown> {
    return {
      id,
      title: `task ${id}`,
      status,
      activeSessionCount: 0,
      lastActivityAt: Date.now() - ageMs,
      roomId,
    };
  }

  function providerRuntime(tasks: Record<string, unknown>[]) {
    const listTaskHeaders = vi.fn(
      async (filter: { statuses: readonly string[] }) =>
        tasks.filter((entry) => filter.statuses.includes(String(entry.status))),
    );
    const listTasks = vi.fn(async () => {
      throw new Error("the provider must not read whole task documents");
    });
    const service = serviceMock({
      listSessions: () => [],
      listTaskHeaders,
      listTasks,
    });
    return { runtime: runtimeWith(service), listTaskHeaders, listTasks };
  }

  it("lists only this room's tasks and drops a long-parked one", async () => {
    // memory() is in room1. c95e3aff-style: a 13-hour-old waiting_on_user
    // task rode every planner prompt in every room, group rooms included.
    const { runtime } = providerRuntime([
      task("t-here", "validating", "room1", 60_000),
      task("t-parked-old", "waiting_on_user", "room1", 13 * HOUR),
      task("t-parked-new", "waiting_on_user", "room1", 10 * 60_000),
      task("t-other-room", "active", "room-group", 60_000),
    ]);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(result.text).toContain("taskId=t-here");
    expect(result.text).toContain("taskId=t-parked-new");
    expect(result.text).not.toContain("t-parked-old");
    expect(result.text).not.toContain("t-other-room");
  });

  it("reads in-flight task headers in one status-filtered call, never task documents", async () => {
    // Per-status document lists still parsed an active build's whole
    // document (16.7 MB on bubble-pop) on every planner turn.
    const { runtime, listTaskHeaders, listTasks } = providerRuntime([
      { ...task("t-here", "active", "room1", 60_000), activeSessionCount: 1 },
    ]);
    const result = await activeSubAgentsProvider.get(runtime, memory(), state);
    expect(listTaskHeaders).toHaveBeenCalledTimes(1);
    expect(listTaskHeaders).toHaveBeenCalledWith({
      statuses: ["open", "active", "validating", "waiting_on_user", "blocked"],
    });
    expect(listTasks).not.toHaveBeenCalled();
    expect(result.text).toContain(
      '- "task t-here" — status=active taskId=t-here (sessions running: 1)',
    );
  });
});

describe("activeSubAgentsProvider ACP read budget", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const never = () => new Promise<never>(() => {});

  /** Advance well past the provider's read budget and report whether the
   * compose settled; with no budget a stalled read holds it forever. */
  async function composeWithStalledReads(service: Record<string, unknown>) {
    const runtime = runtimeWith(serviceMock(service));
    const settled: {
      result?: Awaited<ReturnType<typeof activeSubAgentsProvider.get>>;
    } = {};
    void activeSubAgentsProvider
      .get(runtime, memory(), state)
      .then((result) => {
        settled.result = result;
      });
    await vi.advanceTimersByTimeAsync(5_000);
    if (!settled.result) throw new Error("the compose did not settle");
    return { runtime, result: settled.result };
  }

  it("lists the in-flight task headers when the session list stalls", async () => {
    vi.useFakeTimers();
    const { runtime, result } = await composeWithStalledReads({
      listSessions: never,
      listTaskHeaders: vi.fn(async () => [
        {
          id: "t-build",
          title: "lava lamp page",
          status: "active",
          activeSessionCount: 1,
          lastActivityAt: Date.now(),
          roomId: "room1",
        },
      ]),
    });
    expect(result.text).toContain("temporarily unavailable");
    expect(result.text).toContain(
      '- "lava lamp page" — status=active taskId=t-build (sessions running: 1)',
    );
    expect((result.data as { unavailable?: boolean }).unavailable).toBe(true);
    // A slow read is logged, not reported: repeated reports escalate to the owner.
    expect(runtime.reportError).not.toHaveBeenCalled();
    expect(runtime.logger.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps listed sessions when capacity and live output stall", async () => {
    vi.useFakeTimers();
    const { result } = await composeWithStalledReads({
      listSessions: () => [sub({ status: "running" })],
      getCapacity: never,
      getSessionOutput: never,
    });
    expect(result.text).toContain(
      "sessionId=01234567-89ab-cdef-0123-456789abcdef agentType=codex status=active",
    );
    expect(result.text).not.toContain("capacity:");
    expect(result.text).not.toContain("live=");
  });
});
