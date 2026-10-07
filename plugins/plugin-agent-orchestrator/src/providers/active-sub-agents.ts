/**
 * Provider context for active coding sub-agents, their readiness, and cap
 * pressure. The planner consumes this structural snapshot to decide whether a
 * turn should start a new session, reuse an idle worker, or wait for a stalled,
 * spend-capped, or round-trip-capped session to resolve.
 */

import {
  type IAgentRuntime,
  type Memory,
  type Provider,
  type Service,
  type State,
  toWellFormedUnicode,
} from "@elizaos/core";
import { getAcpService } from "../actions/common.js";
import { TASK_WATCHDOG_SERVICE_TYPE } from "../services/task-watchdog-service.js";
import {
  type AcpCapacity,
  type SessionInfo,
  TERMINAL_SESSION_STATUSES,
} from "../services/types.js";

/** Structural shape the provider needs from the orchestrator task service to
 * surface the admission queue. Read by serviceType to avoid a hard import of
 * OrchestratorTaskService (which would pull the whole service graph into the
 * provider bundle). */
interface AdmissionSnapshotService {
  getAdmissionSnapshot?(): Promise<{
    queueDepth: number;
    queuedTaskIds: string[];
  }>;
}

const ORCHESTRATOR_TASK_SERVICE_TYPE = "ORCHESTRATOR_TASK_SERVICE";
const WAVE_SUPERVISOR_SERVICE_TYPE = "ORCHESTRATOR_WAVE_SUPERVISOR";

interface WaveStatusSnapshot {
  waveId: string;
  totalLanes: number;
  activeLanes: number;
  terminalLanes: number;
  queuedLanes: number;
  concurrencyCap: number;
  refillCount: number;
  salvageCount: number;
  collisionCount: number;
}

type ApproachingCapKind = "round-trip" | "spend";

/** Read the watchdog's current stalled-session set (empty when unavailable). */
function stalledSessionIds(runtime: IAgentRuntime): Set<string> {
  const watchdog = runtime.getService<
    Service & { getStalledSessionIds?: () => string[] }
  >(TASK_WATCHDOG_SERVICE_TYPE);
  if (!watchdog || typeof watchdog.getStalledSessionIds !== "function") {
    return new Set();
  }
  try {
    return new Set(watchdog.getStalledSessionIds());
  } catch {
    // error-policy:J4 watchdog is optional; an unavailable getter degrades to no stalled set (a supplementary planner signal, not the session list itself)
    return new Set();
  }
}

/** Read the watchdog's approaching-cap sessions (empty when unavailable).
 * round-trip wins over spend when a session crosses both — it is the
 * runaway-loop signal the planner should act on first. */
function approachingCapBySession(
  runtime: IAgentRuntime,
): Map<string, ApproachingCapKind> {
  const map = new Map<string, ApproachingCapKind>();
  const watchdog = runtime.getService<
    Service & {
      getApproachingCapSessionIds?: () => Array<{
        id: string;
        kind: ApproachingCapKind;
      }>;
    }
  >(TASK_WATCHDOG_SERVICE_TYPE);
  if (!watchdog || typeof watchdog.getApproachingCapSessionIds !== "function") {
    return map;
  }
  try {
    for (const { id, kind } of watchdog.getApproachingCapSessionIds()) {
      if (!map.has(id) || kind === "round-trip") map.set(id, kind);
    }
  } catch {
    // error-policy:J4 watchdog is optional; an unavailable getter degrades to no approaching-cap set (a supplementary planner signal, not the session list itself)
    return new Map();
  }
  return map;
}

// Transient statuses that bucket together as "active" for the planner-visible
// view. We do NOT distinguish ready vs busy vs tool_running vs running vs
// authenticating because that distinction would invalidate the cached
// provider segment on every tool call. The planner only needs to know:
// "is this session active and addressable, or is it blocked-and-waiting".
const ACTIVE_STATUS_BUCKET = new Set([
  "ready",
  "running",
  "busy",
  "tool_running",
  "authenticating",
]);

function bucketStatus(status: string): string {
  if (ACTIVE_STATUS_BUCKET.has(status)) return "active";
  if (status === "blocked") return "blocked";
  return status;
}

const PROVIDER_NAME = "ACTIVE_SUB_AGENTS";

/** Bound on this provider's ACP reads (session list, capacity, live output)
 * in one compose. The provider composes on every planner turn, and the session
 * list and capacity are session-store queries; with no bound a stalled backend
 * held every turn's compose. Past the bound the session list reads as
 * unavailable with the in-flight task headers (and their running-session
 * counts) still listed, and capacity and live output degrade as they do on a
 * read error. */
const ACP_READ_BUDGET_MS = 1_000;

const TIMED_OUT = Symbol("timed-out");

/** Settle `read`, or TIMED_OUT once `deadline` passes. The read keeps running;
 * only this compose stops waiting for it. A rejection passes through. */
async function beforeDeadline<T>(
  read: () => T | Promise<T>,
  deadline: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(
          () => resolve(TIMED_OUT),
          Math.max(0, deadline - Date.now()),
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Stable view of active ACPX sub-agent sessions, sorted by sessionId so the
 * provider text is deterministic across turns. Only sessions that carry
 * origin metadata (i.e. were spawned by CREATE_TASK with a roomId/userId
 * to route back to) are included — these are the sessions the SubAgentRouter
 * will post messages from.
 *
 * Cache strategy: the discovery text carries structural state only (id,
 * label, agentType, status, workdir, live-output size). Each session's
 * complete captured output stays in the full provider reference, read on
 * demand, so a growing buffer neither inflates nor invalidates every
 * planner/evaluator prompt.
 */
export const activeSubAgentsProvider: Provider = {
  name: PROVIDER_NAME,
  description:
    "Active ACPX sub-agent sessions the main agent can reply to via SEND_TO_AGENT or terminate via STOP_AGENT, plus non-terminal durable tasks.",
  // Ambient, not dynamic: a dynamic provider only composes when a turn
  // explicitly requests it, so status-shaped asks ("is my build done?")
  // never saw this state and answered from chat impressions (observed live:
  // a `validating` task described as "stopped before shipping" while its
  // deliverable was live). The section is empty-text when nothing is in
  // flight and cache-stable otherwise, so ambient inclusion costs nothing
  // on idle turns.
  dynamic: false,
  // Explicit contexts beat the catalog's ["code","automation"] pin: task-status
  // turns route through "general"/"tasks" (and promoted simple turns), so the
  // narrow pin excluded this state from exactly the turns that ask about it.
  contexts: ["general", "tasks", "code", "automation"],
  position: 0,
  get: async (runtime: IAgentRuntime, message: Memory, _state: State) => {
    const waves = readWaveStatuses(runtime);
    const inFlightTaskLines = await readInFlightTaskLines(
      runtime,
      message?.roomId,
    );
    const service = getAcpService(runtime);
    if (!service || typeof service.listSessions !== "function") {
      return emptyResult(null, null, waves, inFlightTaskLines);
    }
    const deadline = Date.now() + ACP_READ_BUDGET_MS;
    let all: SessionInfo[] | typeof TIMED_OUT;
    try {
      all = await beforeDeadline(() => service.listSessions(), deadline);
    } catch (error) {
      // error-policy:J4 the session list is the ground truth the planner reads
      // to decide spawn-vs-reuse-vs-wait; a failed load must NOT read as "no
      // sub-agents" (that would let the planner spawn a duplicate over a
      // still-running worker). Surface it observably via reportError and
      // degrade to an explicit "temporarily unavailable" note.
      runtime.reportError(PROVIDER_NAME, error, { operation: "listSessions" });
      return unavailableResult(inFlightTaskLines);
    }
    if (all === TIMED_OUT) {
      // A slow read is not a failure: warn rather than reportError, whose
      // repeats escalate to the owner.
      runtime.logger.warn(
        `[${PROVIDER_NAME}] session list did not load within ${ACP_READ_BUDGET_MS} ms; listing in-flight task headers only`,
      );
      return unavailableResult(inFlightTaskLines);
    }
    // Provider surfaces ONLY active sessions — the sub-agent currently
    // running is the ground truth. Past sessions (any terminal status,
    // including errored) are intentionally excluded: surfacing them mixes
    // historical noise with current state and lets the planner LLM
    // generalize past failures as predictors for new spawns. If the user
    // asks about history, the planner must call TASKS_HISTORY explicitly.
    // Cap pressure (worker capacity + admission queue depth) is planner-relevant
    // even when zero ORIGIN-routed sessions are listed: non-routed workers can
    // pin every slot while tasks wait. Read it up front so the empty-routed path
    // can still surface it.
    const capacity = await readCapacity(service, deadline);
    const admission = await readAdmissionSnapshot(runtime);

    const routed = (Array.isArray(all) ? all : [])
      .filter(hasOrigin)
      .filter((s) => !TERMINAL_SESSION_STATUSES.has(s.status));
    if (routed.length === 0)
      return emptyResult(capacity, admission, waves, inFlightTaskLines);

    routed.sort((a, b) => a.id.localeCompare(b.id));

    // Surface the watchdog's stalled set (#8901) so the planner can see which
    // sessions have gone quiet and decide whether to prod or stop them, plus the
    // approaching-cap set so it can stop/redirect before the loop guard force-stops.
    const stalled = stalledSessionIds(runtime);
    const approaching = approachingCapBySession(runtime);

    // Pull complete live activity for each session so the
    // planner can answer "where are you" with concrete detail instead of
    // just `status=busy`. The buffer mixes message chunks and captured tool
    // output; preserving it avoids status decisions based on a misleading tail.
    const liveByName = new Map<string, string>();
    if (typeof service.getSessionOutput === "function") {
      await Promise.all(
        routed.map(async (session) => {
          try {
            const raw = await beforeDeadline(
              () => service.getSessionOutput?.(session.id),
              deadline,
            );
            if (typeof raw !== "string") return;
            const completeOutput = toWellFormedUnicode(raw.trim());
            if (completeOutput) liveByName.set(session.id, completeOutput);
          } catch {
            // error-policy:J4 live-tail is per-session enrichment; unavailable output degrades to structural status only
            // ignore — fall back to structural status only
          }
        }),
      );
    }

    const lines = [
      "## Active sub-agent sessions",
      "Each line is a live sub-agent. Reply to one with SEND_TO_AGENT { sessionId, text }; terminate with STOP_AGENT { sessionId }. Replying to the user uses the standard REPLY action; you may do both in one turn.",
      "The sub-agent's task_complete event is the ground truth for outcomes. For history about past sub-agents, call TASKS_HISTORY explicitly.",
    ];
    const capacityLine = formatCapacityLine(capacity, admission);
    if (capacityLine) lines.push(capacityLine);
    lines.push(...formatWaveLines(waves));
    const discoveryLines = [...lines];
    for (const session of routed) {
      const live = liveByName.get(session.id);
      const isStalled = stalled.has(session.id);
      const cap = approaching.get(session.id);
      lines.push(formatLine(session, live, isStalled, cap));
      discoveryLines.push(
        formatLine(session, undefined, isStalled, cap) +
          (live ? ` liveOutputChars=${live.length}` : ""),
      );
    }
    lines.push(...inFlightTaskLines);
    const text = lines.join("\n");
    // Live buffers grow without bound (live: an idle session's 21K-char
    // directory listing and page source rode every planner and evaluator
    // call). The structural lines stay inline; the complete output is one
    // provider read away.
    if (liveByName.size > 0)
      discoveryLines.push(
        "Each session's complete captured output (liveOutputChars) is available through the ACTIVE_SUB_AGENTS provider reference. Read that reference when a progress answer or a send/stop decision needs the latest activity; omitted output is not empty or unavailable.",
      );
    discoveryLines.push(...inFlightTaskLines);

    return {
      text,
      ...(liveByName.size > 0
        ? { discoveryText: discoveryLines.join("\n") }
        : {}),
      values: { activeSubAgents: text },
      data: {
        sessions: routed.map((s) => ({
          sessionId: s.id,
          label: labelOf(s),
          agentType: s.agentType,
          status: s.status,
          stalled: stalled.has(s.id),
          approachingCap: approaching.get(s.id) ?? null,
          workdir: s.workdir,
          workdirTail: workdirTail(s.workdir),
          originRoomId: (s.metadata as Record<string, unknown> | undefined)
            ?.roomId,
          originUserId: (s.metadata as Record<string, unknown> | undefined)
            ?.userId,
        })),
        capacity: capacityData(capacity, admission),
        waves,
      },
    };
  },
};

/** The cache-stable capacity payload: counts + queued taskIds only, NEVER
 * timestamps, so this provider segment's prefix cache survives turn over turn.
 * Null when capacity is unavailable (the ACP service lacks getCapacity). */
function capacityData(
  capacity: AcpCapacity | null,
  admission: AdmissionSnapshot | null,
): Record<string, unknown> | null {
  if (!capacity) return null;
  return {
    maxSessions: capacity.maxSessions,
    systemHeadroom: capacity.systemHeadroom,
    activeWorkers: capacity.activeWorkers,
    activeSystem: capacity.activeSystem,
    freeWorkerSlots: capacity.freeWorkerSlots,
    freeSystemSlots: capacity.freeSystemSlots,
    queueDepth: admission?.queueDepth ?? 0,
    queuedTaskIds: admission?.queuedTaskIds ?? [],
  };
}

interface AdmissionSnapshot {
  queueDepth: number;
  queuedTaskIds: string[];
}

/** Structural task rows the provider needs from the orchestrator task service
 * for the in-flight section. Read by serviceType like the admission snapshot. */
interface InFlightTaskService {
  listTaskHeaders?(filter: { statuses: readonly string[] }): Promise<
    Array<{
      id: string;
      title: string;
      status: string;
      activeSessionCount: number;
      lastActivityAt?: number | null;
      roomId?: string | null;
      taskRoomId?: string | null;
    }>
  >;
}

/** Task statuses that are CURRENT state even with no live session attached:
 * the work exists and has not reached a terminal verdict. Excluding these made
 * "is my build done?" turns answer from chat vibes (observed live: a task
 * parked `validating` was described as "stopped before shipping" while its
 * deliverable was live), because nothing in stage-1's context carried the
 * store's ground truth. */
const IN_FLIGHT_TASK_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "active",
  "validating",
  "waiting_on_user",
  "blocked",
]);

/** Statuses parked on a person rather than on running work. */
const PARKED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "waiting_on_user",
  "blocked",
]);

/** A task parked longer than this is history, not in-flight context; live
 * 2026-10-07 a 13-hour-old waiting_on_user task rode every planner prompt.
 * TASKS_HISTORY still reports it. */
const PARKED_TASK_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Non-terminal tasks of this room as compact structural lines (title —
 * status — id). A task belongs to the room it was requested in (or its swarm
 * task room); other rooms, group rooms included, never see it. The rows are
 * in-flight task headers in one indexed query: the unfiltered list parsed
 * every non-archived task document on each planner turn (live 2026-10-07:
 * 199 tasks, 32 MB, with the provider at 3.5 s), and per-status document
 * lists still parsed an active build's whole document. No timestamps in the
 * text, so the provider segment stays cache-stable turn over turn. */
async function readInFlightTaskLines(
  runtime: IAgentRuntime,
  roomId: string | undefined,
): Promise<string[]> {
  const orchestrator = runtime.getService<Service & InFlightTaskService>(
    ORCHESTRATOR_TASK_SERVICE_TYPE,
  );
  if (
    !roomId ||
    !orchestrator ||
    typeof orchestrator.listTaskHeaders !== "function"
  ) {
    return [];
  }
  try {
    const now = Date.now();
    const tasks = await orchestrator.listTaskHeaders({
      statuses: [...IN_FLIGHT_TASK_STATUSES],
    });
    const inFlight = tasks
      .filter((task) => IN_FLIGHT_TASK_STATUSES.has(task.status))
      .filter((task) => task.roomId === roomId || task.taskRoomId === roomId)
      .filter(
        (task) =>
          !PARKED_TASK_STATUSES.has(task.status) ||
          typeof task.lastActivityAt !== "number" ||
          now - task.lastActivityAt < PARKED_TASK_MAX_AGE_MS,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    if (inFlight.length === 0) return [];
    return [
      "## In-flight tasks (durable store — ground truth for task status)",
      "A `validating` task finished its work and awaits completion verification; it is NOT failed and NOT still running. Answer task-status questions from these rows, or call TASKS_HISTORY for detail — never from chat impressions.",
      ...inFlight.map(
        (task) =>
          `- "${task.title}" — status=${task.status} taskId=${task.id}${
            task.activeSessionCount > 0
              ? ` (sessions running: ${task.activeSessionCount})`
              : ""
          }`,
      ),
    ];
  } catch {
    // error-policy:J4 the in-flight section is supplementary grounding; an
    // unavailable store degrades to no section, never a fabricated one.
    return [];
  }
}

async function readCapacity(
  service: {
    getCapacity?: () => Promise<AcpCapacity>;
  },
  deadline: number,
): Promise<AcpCapacity | null> {
  const getCapacity = service.getCapacity;
  if (typeof getCapacity !== "function") return null;
  try {
    const capacity = await beforeDeadline(
      () => getCapacity.call(service),
      deadline,
    );
    return capacity === TIMED_OUT ? null : capacity;
  } catch {
    // error-policy:J4 capacity is a supplementary planner header; an unavailable
    // getter degrades to no capacity line, never a fabricated count.
    return null;
  }
}

async function readAdmissionSnapshot(
  runtime: IAgentRuntime,
): Promise<AdmissionSnapshot | null> {
  const orchestrator = runtime.getService<Service & AdmissionSnapshotService>(
    ORCHESTRATOR_TASK_SERVICE_TYPE,
  );
  if (
    !orchestrator ||
    typeof orchestrator.getAdmissionSnapshot !== "function"
  ) {
    return null;
  }
  try {
    return await orchestrator.getAdmissionSnapshot();
  } catch {
    // error-policy:J4 the admission snapshot is a supplementary planner header;
    // an unavailable getter degrades to no queue depth, never a fabricated one.
    return null;
  }
}

/** One-line worker-capacity + queue-depth summary for the planner, or empty
 * when capacity is unavailable. Counts + a next-queued label only — no
 * timestamps — to hold the provider's cache-stability contract. */
function formatCapacityLine(
  capacity: AcpCapacity | null,
  admission: AdmissionSnapshot | null,
): string {
  if (!capacity) return "";
  const depth = admission?.queueDepth ?? 0;
  const base = `capacity: ${capacity.activeWorkers}/${capacity.maxSessions} worker sessions; queued: ${depth}`;
  const nextTaskId = admission?.queuedTaskIds[0];
  return nextTaskId ? `${base}; next queued: task ${nextTaskId}` : base;
}

function readWaveStatuses(runtime: IAgentRuntime): WaveStatusSnapshot[] {
  const supervisor = runtime.getService<
    Service & { getWaveStatuses?: () => WaveStatusSnapshot[] }
  >(WAVE_SUPERVISOR_SERVICE_TYPE);
  if (!supervisor || typeof supervisor.getWaveStatuses !== "function")
    return [];
  try {
    return supervisor.getWaveStatuses();
  } catch {
    return [];
  }
}

function formatWaveLines(waves: readonly WaveStatusSnapshot[]): string[] {
  return waves.map(
    (wave) =>
      `wave ${wave.waveId}: ${wave.activeLanes}/${wave.concurrencyCap} active, ${wave.queuedLanes} queued, ${wave.terminalLanes}/${wave.totalLanes} terminal, ${wave.refillCount} refills, ${wave.salvageCount} salvages, ${wave.collisionCount} collisions`,
  );
}

function emptyResult(
  capacity: AcpCapacity | null = null,
  admission: AdmissionSnapshot | null = null,
  waves: WaveStatusSnapshot[] = [],
  inFlightTaskLines: string[] = [],
) {
  const lines = [
    formatCapacityLine(capacity, admission),
    ...formatWaveLines(waves),
  ].filter(Boolean);
  const sections = [
    lines.length > 0 ? `## Active sub-agent sessions\n${lines.join("\n")}` : "",
    inFlightTaskLines.join("\n"),
  ].filter(Boolean);
  const text = sections.join("\n");
  return {
    text,
    values: { activeSubAgents: text },
    data: {
      sessions: [],
      capacity: capacityData(capacity, admission),
      waves,
    },
  };
}

// Distinct from emptyResult: the load failed, so the planner must NOT treat the
// absence of listed sessions as "no active sub-agents". The note keeps the
// failure visible in-context (a failed read is also surfaced via RECENT_ERRORS)
// so a duplicate spawn over a live worker is avoided. The in-flight task rows
// come from the task store, not the session list, so they still ground status.
function unavailableResult(inFlightTaskLines: string[] = []) {
  const text = [
    "## Active sub-agent sessions\nSub-agent session state is temporarily unavailable (failed to load). Do not assume there are no active sub-agents — retry before spawning a new one.",
    ...inFlightTaskLines,
  ].join("\n");
  return {
    text,
    values: { activeSubAgents: text },
    data: { sessions: [], unavailable: true },
  };
}

function hasOrigin(session: SessionInfo): boolean {
  const meta = session.metadata as Record<string, unknown> | undefined;
  if (!meta) return false;
  const roomId = meta.roomId;
  return typeof roomId === "string" && roomId.length > 0;
}

function formatLine(
  session: SessionInfo,
  live?: string,
  stalled?: boolean,
  approachingCap?: ApproachingCapKind,
): string {
  const label = labelOf(session);
  const bucket = stalled ? "stalled" : bucketStatus(session.status);
  const cap = approachingCap ? ` approachingCap=${approachingCap}` : "";
  const base = `- [${label}] sessionId=${session.id} agentType=${session.agentType} status=${bucket}${cap} workdir=${session.workdir}`;
  return live ? `${base} live="${live}"` : base;
}

function labelOf(session: SessionInfo): string {
  const meta = session.metadata as Record<string, unknown> | undefined;
  if (meta && typeof meta.label === "string" && meta.label.trim()) {
    return meta.label;
  }
  return session.name || session.id;
}

/** Compatibility display field; planner text and `workdir` retain the full path. */
function workdirTail(workdir: string): string {
  if (!workdir) return "";
  const parts = workdir.split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}
