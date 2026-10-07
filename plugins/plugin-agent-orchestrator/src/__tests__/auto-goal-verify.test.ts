/**
 * Verifies the auto-goal-verification pipeline end to end against the REAL
 * service + store: the deterministic residuals gate (real temp git workspaces,
 * no mocked git), the envelope gate, the independent verifier, the text judge,
 * reflexion persistence, and the validateTask/humanOverride transition rules.
 * Deterministic — the only stub is the judge model response.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AcpService } from "../services/acp-service.js";
import { deriveChildTerminalResult } from "../services/child-terminal-result.js";
import {
  buildAutoVerifyCorrection,
  MAX_AUTO_VERIFY_ATTEMPTS,
  shouldAutoVerifyGoal,
} from "../services/goal-llm-verifier.js";
import { VERIFICATION_BOUNDARY } from "../services/goal-prompt.js";
import { OrchestratorTaskService } from "../services/orchestrator-task-service.js";
import { OrchestratorTaskStore } from "../services/orchestrator-task-store.js";
import type { AttemptReflection } from "../services/orchestrator-task-types.js";
import { getVerifierProcessScope } from "../services/verifier-process-owner.js";

const testServices = new Set<OrchestratorTaskService>();
function createService(
  ...args: ConstructorParameters<typeof OrchestratorTaskService>
): OrchestratorTaskService {
  const service = new OrchestratorTaskService(...args);
  testServices.add(service);
  return service;
}

afterEach(async () => {
  await Promise.all([...testServices].map((service) => service.stop()));
  testServices.clear();
});

describe("shouldAutoVerifyGoal", () => {
  const prev = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  afterEach(() => {
    if (prev === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = prev;
  });

  it("defaults on", () => {
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    expect(shouldAutoVerifyGoal()).toBe(true);
  });

  it("disables on explicit 0", () => {
    process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = "0";
    expect(shouldAutoVerifyGoal()).toBe(false);
  });

  it("stays on for any other value", () => {
    process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = "1";
    expect(shouldAutoVerifyGoal()).toBe(true);
  });
});

describe("buildAutoVerifyCorrection", () => {
  it("lists each unmet criterion, names the proof to produce, and asks to re-report with it", () => {
    const msg = buildAutoVerifyCorrection(["tests pass", "no console usage"]);
    expect(msg).toContain("- tests pass");
    expect(msg).toContain("- no console usage");
    // Strengthened contract: demand concrete proof per criterion and a
    // re-report that INCLUDES it (issue: evidence-demanding critic).
    expect(msg).toMatch(/proof to produce:/);
    expect(msg).toMatch(/report complete AGAIN/i);
    expect(msg).toMatch(/INCLUDE that proof inline/i);
  });
});

/**
 * Drive the service through a fake ACP so the private auto-verify hook fires
 * off a real `task_complete` session event.
 */
type EventHandler = (sessionId: string, event: string, data: unknown) => void;

function makeFakeAcp() {
  let handler: EventHandler | undefined;
  const sent: Array<{ sessionId: string; text: string }> = [];
  const service = {
    onSessionEvent(cb: EventHandler) {
      handler = cb;
      return () => {
        handler = undefined;
      };
    },
    sendToSession: vi.fn(async (sessionId: string, text: string) => {
      sent.push({ sessionId, text });
      return { stopReason: "end_turn", finalText: "ok" };
    }),
    stopSession: vi.fn(async () => undefined),
    // The residuals gate consults the live orchestrator-owned-artifact
    // ledger before falling back to session metadata; these sessions own
    // no scaffolded artifacts, so the live ledger is empty.
    getOrchestratorOwnedArtifacts: vi.fn(() => []),
  };
  return {
    service,
    sent,
    emit: (sessionId: string, event: string, data: unknown) =>
      handler?.(sessionId, event, data),
  };
}

function makeRuntime(
  acp: ReturnType<typeof makeFakeAcp>["service"],
  modelResponse: () => string,
): Record<string, unknown> {
  return {
    character: { name: "Tester" },
    databaseAdapter: undefined,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getSetting: () => undefined,
    useModel: vi.fn(async () => modelResponse()),
    getService: (type: string) =>
      type === AcpService.serviceType ? acp : undefined,
  };
}

// The shared test setup defaults the residuals gate OFF for legacy
// event-bridge suites; this file seeds REAL git workspaces, so run with the
// production default (gate ON) — a promotion to `done` here proves the gate
// passed, not that it was skipped.
const PREV_RESIDUALS_GATE = process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE;
beforeAll(() => {
  process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE = "1";
});
afterAll(() => {
  if (PREV_RESIDUALS_GATE === undefined)
    delete process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE;
  else process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE = PREV_RESIDUALS_GATE;
});

// ---- real git workspaces for the deterministic residuals gate --------------
// Every seeded session points at a REAL temp git repo (clean + pushed to a
// local bare upstream by default) so a promotion to `done` in these tests
// proves the residuals gate actually ran and passed — not that it was skipped.

const gitRoots: string[] = [];
afterAll(() => {
  for (const root of gitRoots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Auto Verify Test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdio: "ignore" },
  );
}

function makeCleanWorkdir(): string {
  const root = mkdtempSync(join(tmpdir(), "orch-auto-verify-"));
  gitRoots.push(root);
  const workdir = join(root, "work");
  git(root, "init", "-q", "-b", "main", workdir);
  writeFileSync(join(workdir, "README.md"), "seed\n");
  git(workdir, "add", ".");
  git(workdir, "commit", "-q", "-m", "seed");
  const bare = join(root, "origin.git");
  git(root, "init", "-q", "--bare", bare);
  git(workdir, "remote", "add", "origin", bare);
  git(workdir, "push", "-q", "-u", "origin", "main");
  return workdir;
}

function dirtyWorkdir(workdir: string): void {
  writeFileSync(join(workdir, "leftover.ts"), "// uncommitted\n");
}

async function seedTaskWithSession(
  store: OrchestratorTaskStore,
  acceptanceCriteria: string[],
  opts: { workdir?: string; repo?: string } = {},
): Promise<{ taskId: string; sessionId: string; workdir: string }> {
  const detail = await store.createTask({
    title: "t",
    goal: "do the thing",
    acceptanceCriteria,
  });
  const taskId = detail.task.id;
  const sessionId = "sess-1";
  const workdir = opts.workdir ?? makeCleanWorkdir();
  const now = Date.now();
  await store.addSession({
    id: "row-1",
    taskId,
    sessionId,
    framework: "opencode",
    label: "Ada",
    originalTask: "do the thing",
    ...(opts.repo ? { repo: opts.repo } : {}),
    workdir,
    status: "ready",
    decisionCount: 0,
    autoResolvedCount: 0,
    registeredAt: now,
    lastActivityAt: now,
    idleCheckCount: 0,
    taskDelivered: false,
    lastSeenDecisionIndex: 0,
    spawnedAt: now,
    retryCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheTokens: 0,
    costUsd: 0,
    usageState: "unavailable",
    metadata: {},
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  // Move the task to active so advanceTaskStatus → validating is allowed.
  await store.updateTask(taskId, { status: "active" });
  return { taskId, sessionId, workdir };
}

describe("auto goal verification on task_complete", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
  ] as const)(
    "shutdown waits for admitted completion verification (model entered=%s, outage=%s)",
    async (waitForModel, modelOutage) => {
      const expectedStatus = modelOutage ? "active" : "done";
      const fake = makeFakeAcp();
      const store = new OrchestratorTaskStore({ backend: "memory" });
      const { taskId, sessionId } = await seedTaskWithSession(store, [
        "tests pass",
      ]);
      const runtime = makeRuntime(fake.service, () => "");
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      runtime.useModel.mockImplementation(async () => {
        entered = true;
        await barrier;
        if (modelOutage)
          throw new Error("verifier unavailable during shutdown");
        return JSON.stringify({
          passed: true,
          summary: "verified",
          missing: [],
        });
      });
      const service = createService(runtime as never, { store });
      await service.start();
      fake.emit(sessionId, "task_complete", { response: "done, tests pass" });
      let stopped = false;
      let stopping: Promise<void> | undefined;
      try {
        if (waitForModel) await vi.waitFor(() => expect(entered).toBe(true));
        stopping = service.stop().then(() => {
          stopped = true;
        });
        await vi.waitFor(() => expect(entered).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(stopped).toBe(false);
        release();
        await stopping;
        expect((await store.getTask(taskId))?.task.status).toBe(expectedStatus);
        if (modelOutage) {
          expect(
            (await store.getTask(taskId))?.task.metadata.autoVerifyAttempts,
          ).toBeUndefined();
          expect(
            (await store.getTask(taskId))?.events.some(
              (event) => event.eventType === "goal_verify_inconclusive",
            ),
          ).toBe(true);
        }
      } finally {
        release();
        await stopping;
        await vi.waitFor(async () =>
          expect((await store.getTask(taskId))?.task.status).toBe(
            expectedStatus,
          ),
        );
      }
    },
  );

  it("marks the task done when the small model confirms all criteria", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "all good", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done, tests pass" });
    await vi.waitFor(async () => {
      const doc = await store.getTask(taskId);
      expect(doc?.task.status).toBe("done");
    });
    expect(fake.sent).toHaveLength(0);
  });

  it("sends a corrective follow-up citing missing criteria on failure", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
      "no console usage",
    ]);
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "tests not run",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "I think it works" });
    await vi.waitFor(() => {
      expect(fake.service.sendToSession).toHaveBeenCalled();
    });
    const lastSent = fake.sent.at(-1);
    expect(lastSent?.text).toContain("tests pass");
    // First failure → attempt 1 → collegial phrasing + evidence checklist.
    expect(lastSent?.text).toMatch(/did not confirm the task is complete/);
    expect(lastSent?.text).toMatch(/Evidence checklist/i);
    expect(lastSent?.text).not.toMatch(/FINAL ATTEMPT/);
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(1);
    expect(doc?.task.status).not.toBe("done");
  });

  it("escalates the corrective tone on the second failure (attempt 2)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    // One prior failed attempt already recorded, so the next correction is
    // attempt 2 — the call site must pass attempts + 1 to the grill builder.
    await store.updateTask(taskId, { metadata: { autoVerifyAttempts: 1 } });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "still no proof",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "trust me it works" });
    await vi.waitFor(() => {
      expect(fake.service.sendToSession).toHaveBeenCalled();
    });
    const lastSent = fake.sent.at(-1);
    // Pointed/socratic attempt-2 wording, not the attempt-1 collegial message.
    expect(lastSent?.text).toMatch(/attempt 2/);
    expect(lastSent?.text).toMatch(/ALREADY FAILED/);
    expect(lastSent?.text).toMatch(/Exactly which command did you run/);
    expect(lastSent?.text).toMatch(/Evidence checklist/i);
    const doc = await store.getTask(taskId);
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(2);
  });

  it("escalates to waiting_on_user after the attempt cap", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    // Pre-load the counter at the cap so the next failure escalates.
    await store.updateTask(taskId, {
      metadata: { autoVerifyAttempts: MAX_AUTO_VERIFY_ATTEMPTS },
    });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "nope",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "still broken" });
    await vi.waitFor(async () => {
      const doc = await store.getTask(taskId);
      expect(doc?.task.status).toBe("waiting_on_user");
    });
    expect(fake.service.sendToSession).not.toHaveBeenCalled();
  });

  it("completes a criteria-free task after deterministic gates pass", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, []);
    const useModel = vi.fn(async () => "{}");
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getSetting: () => undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done" });
    await until(async () => {
      const task = await store.getTask(taskId);
      return task?.task.status === "done";
    });
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("done");
    expect(
      doc?.events.some(
        (event) =>
          event.eventType === "validation_passed" &&
          event.data?.verifier === "criteria-free-completion-gate",
      ),
    ).toBe(true);
    expect(useModel).not.toHaveBeenCalled();
    expect(fake.service.sendToSession).not.toHaveBeenCalled();
  });

  it("does not auto-verify when the flag is disabled", async () => {
    process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = "0";
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () => "{}");
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getSetting: () => undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done" });
    await until(async () => {
      const task = await store.getTask(taskId);
      return task?.task.status === "validating";
    });
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("validating");
    expect(useModel).not.toHaveBeenCalled();
  });
});

/** Runner-agnostic poll (Bun's vitest shim lacks `vi.waitFor`). */
async function until(
  predicate: () => boolean | Promise<boolean>,
  {
    timeoutMs = 3000,
    stepMs = 10,
  }: { timeoutMs?: number; stepMs?: number } = {},
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error("until: condition not met within timeout");
}

/** A runtime whose `useModel` spy is exposed so tests can assert call count and
 *  inspect the prompt the text judge received. */
function makeSpyRuntime(
  acp: ReturnType<typeof makeFakeAcp>["service"],
  modelResponse: () => string,
): {
  runtime: Record<string, unknown>;
  useModel: ReturnType<typeof vi.fn>;
} {
  const useModel = vi.fn(async () => modelResponse());
  return {
    runtime: {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getSetting: () => undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? acp : undefined,
    },
    useModel,
  };
}

const VALID_ENVELOPE = JSON.stringify(
  {
    diffSummary: "added the feature",
    filesChanged: ["src/x.ts"],
    testResults: [{ command: "bun test", exitCode: 0, summary: "all green" }],
    screenshotPaths: [],
    acceptanceCriteriaStatus: [
      { criterion: "tests pass", met: true, evidence: "bun test exit 0" },
    ],
    residualRisks: [],
  },
  null,
  2,
);

// Missing `testResults` → present-but-malformed.
const MALFORMED_ENVELOPE = JSON.stringify(
  {
    diffSummary: "added the feature",
    filesChanged: ["src/x.ts"],
    screenshotPaths: [],
    acceptanceCriteriaStatus: [
      { criterion: "tests pass", met: true, evidence: "x" },
    ],
    residualRisks: [],
  },
  null,
  2,
);

const fence = (json: string): string => `done.\n\n\`\`\`json\n${json}\n\`\`\``;

describe("completion envelope gate (#8895)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it("valid fenced envelope → metadata.completionEnvelope populated + judge grills the contract", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    const doc = await store.getTask(taskId);
    const envelope = doc?.task.metadata.completionEnvelope as
      | { filesChanged: string[]; testResults: unknown[] }
      | undefined;
    expect(envelope?.filesChanged).toEqual(["src/x.ts"]);
    expect(envelope?.testResults).toHaveLength(1);
    // The judge received a summarizeEnvelope-grounded evidence string, not prose.
    const judgePrompt = useModel.mock.calls[0]?.[1] as
      | { prompt?: string }
      | undefined;
    expect(judgePrompt?.prompt).toContain("criteria: 1/1 met");
  });

  it("malformed envelope → structural block BEFORE the judge + re-prompt", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "n/a", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", {
      response: fence(MALFORMED_ENVELOPE),
    });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    // The model judge was never consulted — the structural gate ran first.
    expect(useModel).not.toHaveBeenCalled();
    const doc = await store.getTask(taskId);
    expect(doc?.events.some((e) => e.eventType === "envelope_invalid")).toBe(
      true,
    );
    const lastSent = fake.sent.at(-1);
    expect(lastSent?.text).toContain(
      "did not include a valid CompletionEnvelope",
    );
    expect(lastSent?.text).toContain("testResults must be an array");
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(1);
  });

  it("absent envelope → back-compat fallback to the text judge", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", {
      response: "I finished the work and all tests pass.",
    });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    // No envelope present → the existing text-judge path still runs.
    expect(useModel).toHaveBeenCalledTimes(1);
    const doc = await store.getTask(taskId);
    expect(doc?.task.metadata.completionEnvelope).toBeUndefined();
  });

  it("malformed envelope at the attempt cap → parks waiting_on_user (no infinite loop)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    await store.updateTask(taskId, {
      metadata: { autoVerifyAttempts: MAX_AUTO_VERIFY_ATTEMPTS },
    });
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "n/a", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", {
      response: fence(MALFORMED_ENVELOPE),
    });
    await until(
      async () =>
        (await store.getTask(taskId))?.task.status === "waiting_on_user",
    );

    expect(fake.service.sendToSession).not.toHaveBeenCalled();
    expect(useModel).not.toHaveBeenCalled();
  });
});

describe("claimed-file ledger cross-check (#16523)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  async function addToolEvent(
    store: OrchestratorTaskStore,
    taskId: string,
    sessionId: string,
    toolCall: Record<string, unknown>,
  ): Promise<void> {
    await store.addEvent({
      id: `evt-${Math.random().toString(36).slice(2)}`,
      taskId,
      sessionId,
      eventType: "tool_running",
      summary: "tool",
      data: { toolCall },
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });
  }

  it("a claimed file whose write the tool layer rejected is flagged fail-closed, not relayed as Created", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    // The issue's trace shape: the only writer of the claimed path was
    // terminally rejected (the stale-write guard's invalid_param).
    await addToolEvent(store, taskId, sessionId, {
      id: "w1",
      kind: "write",
      rawInput: { file_path: "src/x.ts", content: "v1" },
      status: "failed",
    });
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    // Flag-don't-rewrite: the worker's fields are intact, and the
    // deterministic markers ride the envelope's existing fields.
    const doc = await store.getTask(taskId);
    const envelope = doc?.task.metadata.completionEnvelope as
      | {
          filesChanged: string[];
          artifactsVerified?: boolean;
          missingArtifacts?: string[];
        }
      | undefined;
    expect(envelope?.filesChanged).toEqual(["src/x.ts"]);
    expect(envelope?.artifactsVerified).toBe(false);
    expect(envelope?.missingArtifacts).toContain("src/x.ts");
    // The judge saw the fail-closed section, not a bare "Created" claim.
    const judgePrompt = useModel.mock.calls[0]?.[1] as
      | { prompt?: string }
      | undefined;
    expect(judgePrompt?.prompt).toContain("UNVERIFIED FILE CLAIMS");
    expect(judgePrompt?.prompt).toContain("REJECTED");
  });

  it("a claim backed by a successful ledger write gets no markers", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    await addToolEvent(store, taskId, sessionId, {
      id: "w1",
      kind: "write",
      rawInput: { file_path: "src/x.ts", content: "v1" },
      status: "completed",
    });
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    const doc = await store.getTask(taskId);
    const envelope = doc?.task.metadata.completionEnvelope as
      | { artifactsVerified?: boolean; missingArtifacts?: string[] }
      | undefined;
    expect(envelope?.artifactsVerified).toBeUndefined();
    expect(envelope?.missingArtifacts).toBeUndefined();
    const judgePrompt = useModel.mock.calls[0]?.[1] as
      | { prompt?: string }
      | undefined;
    expect(judgePrompt?.prompt).not.toContain("UNVERIFIED FILE CLAIMS");
  });

  it("a session with no structured tool ledger is never false-flagged (legacy adapters)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    const doc = await store.getTask(taskId);
    const envelope = doc?.task.metadata.completionEnvelope as
      | { artifactsVerified?: boolean }
      | undefined;
    expect(envelope?.artifactsVerified).toBeUndefined();
    const judgePrompt = useModel.mock.calls[0]?.[1] as
      | { prompt?: string }
      | undefined;
    expect(judgePrompt?.prompt).not.toContain("UNVERIFIED FILE CLAIMS");
  });
});

/**
 * A richer fake ACP for the #8898 independent verifier: supports multiple event
 * subscribers, records spawnSession calls, and pushes a configurable verifier
 * `task_complete` for any session spawned with `metadata.source` of
 * `independent-verifier`.
 */
function makeVerifierAcp(verifierResponse: () => string) {
  type Handler = (sessionId: string, event: string, data: unknown) => void;
  const handlers = new Set<Handler>();
  const sent: Array<{ sessionId: string; text: string }> = [];
  const spawned: Array<{
    approvalPreset?: string;
    metadata?: Record<string, unknown>;
    workdir?: string;
  }> = [];
  const stopped: string[] = [];
  let counter = 0;
  const emit = (sessionId: string, event: string, data: unknown) => {
    for (const handler of [...handlers]) handler(sessionId, event, data);
  };
  const service = {
    onSessionEvent(cb: Handler) {
      handlers.add(cb);
      return () => {
        handlers.delete(cb);
      };
    },
    sendToSession: vi.fn(async (sessionId: string, text: string) => {
      sent.push({ sessionId, text });
      return { stopReason: "end_turn", finalText: "ok" };
    }),
    stopSession: vi.fn(async (sessionId: string) => {
      stopped.push(sessionId);
    }),
    getSession: vi.fn(async () => undefined),
    // Residuals gate: no orchestrator-scaffolded artifacts in these repos.
    getOrchestratorOwnedArtifacts: vi.fn(() => []),
    spawnSession: vi.fn(
      async (opts: {
        approvalPreset?: string;
        metadata?: Record<string, unknown>;
        workdir?: string;
        initialTask?: string;
      }) => {
        spawned.push({
          approvalPreset: opts.approvalPreset,
          metadata: opts.metadata,
          workdir: opts.workdir,
        });
        counter += 1;
        const sessionId = `verifier-${counter}`;
        if (opts.metadata?.source === "independent-verifier") {
          // Emit AFTER spawnSession resolves and the caller subscribes.
          setTimeout(() => {
            emit(sessionId, "task_complete", { response: verifierResponse() });
          }, 0);
        }
        return { sessionId, workdir: opts.workdir ?? "/tmp/x" };
      },
    ),
  };
  return { service, sent, spawned, stopped, emit };
}

const CHANGE_SET = {
  changedFiles: ["src/x.ts"],
  diffStat: "1 file changed",
  diff: "diff --git a/src/x.ts b/src/x.ts",
  truncated: false,
  capturedAt: Date.now(),
};

async function seedCodeChangeTask(
  store: OrchestratorTaskStore,
  acceptanceCriteria: string[],
): Promise<{ taskId: string; sessionId: string }> {
  const seeded = await seedTaskWithSession(store, acceptanceCriteria);
  // A real change set on the reporting session makes hasCodeChanges true so the
  // independent verifier is gated ON.
  await store.updateSession(seeded.sessionId, {
    metadata: { lastChangeSet: CHANGE_SET },
  });
  return seeded;
}

const FAILING_VERIFIER_ENVELOPE = `verified.\n\n\`\`\`json\n${JSON.stringify({
  diffSummary: "re-ran",
  filesChanged: [],
  testResults: [{ command: "bun test", exitCode: 1, summary: "2 failed" }],
  screenshotPaths: [],
  acceptanceCriteriaStatus: [
    { criterion: "tests pass", met: false, evidence: "2 failed" },
  ],
  residualRisks: [],
})}\n\`\`\``;

const INCONCLUSIVE_VERIFIER_ENVELOPE = `verified.\n\n\`\`\`json\n${JSON.stringify(
  {
    diffSummary: "could not confirm",
    filesChanged: [],
    testResults: [],
    screenshotPaths: [],
    acceptanceCriteriaStatus: [],
    residualRisks: [],
  },
)}\n\`\`\``;

describe("independent read-only verifier (#8898)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it("spawns a read-only verifier with approvalPreset 'verifier'; a falsely-green completion is BLOCKED", async () => {
    const fake = makeVerifierAcp(() => FAILING_VERIFIER_ENVELOPE);
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedCodeChangeTask(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () =>
      JSON.stringify({ passed: true, summary: "should not be reached" }),
    );
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // #20794: the verifier spawn is capability-gated; these tests exercise
      // the verifier itself, so configure an envelope-capable backend.
      getSetting: (key: string) =>
        key === "ELIZA_ACP_DEFAULT_AGENT" ? "claude" : undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    // Worker falsely claims green via a valid envelope.
    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    // AC1: the verifier was spawned read-only, ephemeral, and torn down.
    expect(fake.spawned).toHaveLength(1);
    expect(fake.spawned[0]?.approvalPreset).toBe("verifier");
    expect(fake.spawned[0]?.metadata?.source).toBe("independent-verifier");
    expect(fake.spawned[0]?.metadata?.keepAliveAfterComplete).toBe(false);
    expect(fake.stopped).toContain("verifier-1");

    // AC2/AC3: execution disproved the claim → blocked with distinct provenance.
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).not.toBe("done");
    const failure = doc?.events.find(
      (e) => e.eventType === "validation_failed",
    );
    expect(failure?.data?.verifier).toBe("independent-acp-verifier");
    // The cheap text judge was never reached — execution verdict is authoritative.
    expect(useModel).not.toHaveBeenCalled();
  });

  it("an inconclusive verifier verdict is retryable without consuming a worker attempt", async () => {
    const fake = makeVerifierAcp(() => INCONCLUSIVE_VERIFIER_ENVELOPE);
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedCodeChangeTask(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () =>
      JSON.stringify({ passed: true, summary: "should not be reached" }),
    );
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // #20794: the verifier spawn is capability-gated; these tests exercise
      // the verifier itself, so configure an envelope-capable backend.
      getSetting: (key: string) =>
        key === "ELIZA_ACP_DEFAULT_AGENT" ? "claude" : undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await until(
      async () =>
        (await store.getTask(taskId))?.events.some(
          (e) => e.eventType === "independent_verify_inconclusive",
        ) === true,
    );

    const doc = await store.getTask(taskId);
    // Re-engage contract: an inconclusive verdict re-prompts the kept-alive
    // worker under the bounded attempt cap (never a silent park, never a
    // promotion) — so the task returns to `active`, not `done`.
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.status).not.toBe("done");
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    expect(doc?.task.metadata.attemptReflections).toBeUndefined();
    expect(useModel).not.toHaveBeenCalled();
    // #20794: the worker is an `opencode` session, which never emits a
    // CompletionEnvelope — the correction must demand producible evidence,
    // not the envelope contract.
    const correction = fake.service.sendToSession.mock.calls.at(-1)?.[1] ?? "";
    expect(correction).toContain("concrete evidence");
    expect(correction).not.toContain("CompletionEnvelope");
  });

  it("does NOT spawn a verifier for a task with no code changes (gated)", async () => {
    const fake = makeVerifierAcp(() => FAILING_VERIFIER_ENVELOPE);
    const store = new OrchestratorTaskStore({ backend: "memory" });
    // No lastChangeSet seeded → hasCodeChanges false → verifier gated off.
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // #20794: the verifier spawn is capability-gated; these tests exercise
      // the verifier itself, so configure an envelope-capable backend.
      getSetting: (key: string) =>
        key === "ELIZA_ACP_DEFAULT_AGENT" ? "claude" : undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done, all tests pass" });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    expect(fake.spawned).toHaveLength(0);
    expect(useModel).toHaveBeenCalledTimes(1);
  });
});

/**
 * Reflexion persistence (#8899): drive the REAL `autoVerifyCompletion` append
 * path (orchestrator-task-service.ts) so each failed verdict writes a
 * `{attempt, missing, summary}` post-mortem into `metadata.attemptReflections`,
 * prior post-mortems remain complete, and malformed persisted entries are
 * sanitized by `readAttemptReflections`. The
 * shipped render leaf is already covered by goal-prompt.test.ts; this exercises
 * the stateful loop end to end with no hand-injected reflection array.
 */
describe("attempt reflection persistence (#8899)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  /**
   * Seed a task (optionally with prior metadata), wire a fake ACP whose verifier
   * model always returns `verdict`, then fire a single `task_complete` so the
   * real auto-verify hook runs. Returns the store + ids so the caller can poll
   * the persisted `metadata.attemptReflections`.
   */
  async function driveOneVerify(opts: {
    acceptanceCriteria: string[];
    seedMetadata?: Record<string, unknown>;
    verdict: { passed: boolean; summary: string; missing: string[] };
  }): Promise<{ store: OrchestratorTaskStore; taskId: string }> {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(
      store,
      opts.acceptanceCriteria,
    );
    if (opts.seedMetadata) {
      await store.updateTask(taskId, { metadata: opts.seedMetadata });
    }
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify(opts.verdict),
    );
    const service = createService(runtime as never, { store });
    await service.start();
    fake.emit(sessionId, "task_complete", { response: "I think it works" });
    return { store, taskId };
  }

  async function reflectionsOf(
    store: OrchestratorTaskStore,
    taskId: string,
  ): Promise<AttemptReflection[]> {
    const doc = await store.getTask(taskId);
    const raw = doc?.task.metadata?.attemptReflections;
    return Array.isArray(raw) ? (raw as AttemptReflection[]) : [];
  }

  it("records a post-mortem for the first failed verification", async () => {
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      verdict: {
        passed: false,
        summary: "tests not run",
        missing: ["tests pass"],
      },
    });
    await vi.waitFor(async () => {
      expect(await reflectionsOf(store, taskId)).toEqual([
        { attempt: 1, summary: "tests not run", missing: ["tests pass"] },
      ]);
    });
  });

  it("accumulates a second post-mortem in attempt order", async () => {
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      seedMetadata: {
        autoVerifyAttempts: 1,
        attemptReflections: [
          { attempt: 1, summary: "first failure", missing: ["tests pass"] },
        ],
      },
      verdict: {
        passed: false,
        summary: "second failure",
        missing: ["tests pass"],
      },
    });
    await vi.waitFor(async () => {
      expect(await reflectionsOf(store, taskId)).toEqual([
        { attempt: 1, summary: "first failure", missing: ["tests pass"] },
        { attempt: 2, summary: "second failure", missing: ["tests pass"] },
      ]);
    });
  });

  it("retains every prior reflection when appending a new one", async () => {
    const seeded: AttemptReflection[] = Array.from(
      { length: 5 },
      (_, index) => ({
        attempt: index + 1,
        summary: `reflection-${index + 1}`,
        missing: ["tests pass"],
      }),
    );
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      // Under the auto-verify attempt cap so the append branch (not the
      // waiting_on_user escalation) runs.
      seedMetadata: { autoVerifyAttempts: 1, attemptReflections: seeded },
      verdict: {
        passed: false,
        summary: "reflection-new",
        missing: ["tests pass"],
      },
    });
    await vi.waitFor(async () => {
      const reflections = await reflectionsOf(store, taskId);
      expect(reflections).toHaveLength(6);
      expect(reflections.map((r) => r.summary)).toEqual([
        "reflection-1",
        "reflection-2",
        "reflection-3",
        "reflection-4",
        "reflection-5",
        "reflection-new",
      ]);
    });
  });

  it("sanitizes malformed persisted reflections through the real append", async () => {
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      seedMetadata: {
        autoVerifyAttempts: 1,
        attemptReflections: [
          { bad: true },
          "garbage",
          { attempt: "x", summary: 1 },
          { attempt: 1, summary: "real prior", missing: ["a", 2] },
        ],
      },
      verdict: {
        passed: false,
        summary: "new failure",
        missing: ["tests pass"],
      },
    });
    await vi.waitFor(async () => {
      expect(await reflectionsOf(store, taskId)).toEqual([
        // Malformed rows dropped; the non-string missing entry (2) filtered out.
        { attempt: 1, summary: "real prior", missing: ["a"] },
        { attempt: 2, summary: "new failure", missing: ["tests pass"] },
      ]);
    });
  });

  it("does not record a reflection when verification passes", async () => {
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      verdict: { passed: true, summary: "all good", missing: [] },
    });
    await vi.waitFor(async () => {
      const doc = await store.getTask(taskId);
      expect(doc?.task.status).toBe("done");
    });
    expect(await reflectionsOf(store, taskId)).toEqual([]);
  });

  it("does not append a reflection past the attempt cap (escalation)", async () => {
    const seeded: AttemptReflection[] = [
      { attempt: 1, summary: "first", missing: ["tests pass"] },
      { attempt: 2, summary: "second", missing: ["tests pass"] },
    ];
    const { store, taskId } = await driveOneVerify({
      acceptanceCriteria: ["tests pass"],
      seedMetadata: {
        autoVerifyAttempts: MAX_AUTO_VERIFY_ATTEMPTS,
        attemptReflections: seeded,
      },
      verdict: { passed: false, summary: "nope", missing: ["tests pass"] },
    });
    await vi.waitFor(async () => {
      const doc = await store.getTask(taskId);
      expect(doc?.task.status).toBe("waiting_on_user");
    });
    // The escalation branch parks for a human and leaves the buffer untouched.
    expect(await reflectionsOf(store, taskId)).toEqual(seeded);
  });
});

/**
 * Deterministic residuals gate (#B1/#B4): real git workspaces drive the
 * task_complete pipeline through the REAL service + store; the gate must block
 * promotion on uncommitted/unpushed/self-reported residuals BEFORE any model
 * spend, including for criteria-free tasks.
 */
describe("deterministic completion-residuals gate", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it("blocks promotion and re-engages on uncommitted changes, before any model spend", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId, workdir } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    dirtyWorkdir(workdir);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "would pass", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "all done, promise" });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    // The judge was never consulted — the deterministic gate ran first.
    expect(useModel).not.toHaveBeenCalled();
    const correction = fake.sent.at(-1);
    expect(correction?.text).toContain("NOT done");
    expect(correction?.text).toContain("leftover.ts");

    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.status).not.toBe("done");
    expect(doc?.events.some((e) => e.eventType === "residuals_found")).toBe(
      true,
    );
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string; residuals: Array<{ kind: string }> }
      | undefined;
    expect(snapshot?.status).toBe("residuals");
    expect(snapshot?.residuals.map((r) => r.kind)).toContain(
      "uncommitted_changes",
    );
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(1);
  });

  it("blocks promotion on committed-but-unpushed work", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId, workdir } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    writeFileSync(join(workdir, "feature.ts"), "export const x = 1;\n");
    git(workdir, "add", ".");
    git(workdir, "commit", "-q", "-m", "unpushed");
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "would pass", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done and pushed" });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    expect(useModel).not.toHaveBeenCalled();
    expect(fake.sent.at(-1)?.text).toContain("not pushed");
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    const snapshot = doc?.task.metadata.completionResiduals as
      | { residuals: Array<{ kind: string }> }
      | undefined;
    expect(snapshot?.residuals.map((r) => r.kind)).toContain(
      "unpushed_commits",
    );
  }, 15_000);

  it("blocks a CRITERIA-FREE task with a dirty workspace (no trivial fast-pass)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId, workdir } = await seedTaskWithSession(store, []);
    dirtyWorkdir(workdir);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () => "{}");
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "trivially done" });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    expect(useModel).not.toHaveBeenCalled();
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.events.some((e) => e.eventType === "residuals_found")).toBe(
      true,
    );
  });

  it("a criteria-free CLEAN workspace completes without model spend", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, []);
    const { runtime, useModel } = makeSpyRuntime(fake.service, () => "{}");
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done" });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("done");
    expect(useModel).not.toHaveBeenCalled();
    expect(fake.service.sendToSession).not.toHaveBeenCalled();
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string }
      | undefined;
    expect(snapshot?.status).toBe("clean");
  });

  it("a verifier-model outage reopens retryably without consuming a worker attempt", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () => {
      throw new Error("provider temporarily unavailable");
    });
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getSetting: () => undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done with evidence" });
    await until(
      async () =>
        (await store.getTask(taskId))?.events.some(
          (event) => event.eventType === "goal_verify_inconclusive",
        ) === true,
    );

    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    expect(doc?.task.metadata.attemptReflections).toBeUndefined();
    expect(
      doc?.events.find(
        (event) => event.eventType === "goal_verify_inconclusive",
      )?.data,
    ).toMatchObject({ retryable: true, verifier: "llm-goal-verifier" });
    expect(fake.sent.at(-1)?.text).toContain("not counted as a failed attempt");
  });

  // Live 2026-10-07 cat-dice: the judge prompt carried the whole 1,065,026-char
  // turn transcript (three screenshot reads), Cerebras rejected it at 733,225
  // tokens against a 131,000-token limit, and the inconclusive retry
  // re-engaged the worker to re-report the same evidence.
  it("a provider context-length rejection parks the task without re-engaging the worker", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const useModel = vi.fn(async () => {
      throw Object.assign(
        new Error(
          "Bad Request: Please reduce the length of the messages or completion. Current length is 733225 while limit is 131000",
        ),
        { statusCode: 400 },
      );
    });
    const runtime = {
      ...makeRuntime(fake.service, () => ""),
      useModel,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done with evidence" });
    await vi.waitFor(async () => {
      expect((await store.getTask(taskId))?.task.status).toBe(
        "waiting_on_user",
      );
    });

    const doc = await store.getTask(taskId);
    const overflow = doc?.events.find(
      (event) => event.eventType === "goal_verify_context_overflow",
    );
    expect(overflow?.data).toMatchObject({
      verifier: "llm-goal-verifier",
      retryable: false,
      promptChars: expect.any(Number),
    });
    expect(overflow?.summary).toContain("limit is 131000");
    expect(
      doc?.events.some(
        (event) => event.eventType === "goal_verify_inconclusive",
      ),
    ).toBe(false);
    expect(useModel).toHaveBeenCalledTimes(1);
    expect(fake.service.sendToSession).not.toHaveBeenCalled();
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
  });

  it("the judge prompt carries a transcript's tool outputs as bounded excerpts", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "verified", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    const screenshot = `[{"type":"content","content":{"type":"image","data":"${"iVBORw0KGgo".repeat(52_000)}","mimeType":"image/png"}}]`;
    const report = "All done: Test Files 3 passed (3).";
    fake.emit(sessionId, "task_complete", {
      response: `Checking the render.\n[tool output: Read shot.png]\n${screenshot}\n[/tool output]\n${report}`,
    });
    await vi.waitFor(async () => {
      expect((await store.getTask(taskId))?.task.status).toBe("done");
    });

    const [, params] = (
      runtime.useModel as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1) as [unknown, { prompt: string }];
    expect(params.prompt.length).toBeLessThan(12_000);
    expect(params.prompt).toContain(report);
    expect(params.prompt).toContain("[tool output: Read shot.png]");
    expect(params.prompt).toMatch(
      new RegExp(
        `\\[omitted ${screenshot.length + 2 - 2_000} of ${screenshot.length + 2} chars here; complete text: the task_complete event`,
      ),
    );
  });

  it("an unexpected auto-verifier exception cannot leave the task validating", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    let failSettingRead = true;
    const reportError = vi.fn();
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      getSetting: (key: string) => {
        if (
          failSettingRead &&
          key === "ELIZA_ORCHESTRATOR_GROUND_TRUTH_EVIDENCE"
        ) {
          failSettingRead = false;
          throw new Error("settings backend offline");
        }
        return undefined;
      },
      useModel: vi.fn(async () =>
        JSON.stringify({ passed: true, summary: "not reached", missing: [] }),
      ),
      reportError,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done with evidence" });
    await until(
      async () =>
        (await store.getTask(taskId))?.events.some(
          (event) => event.eventType === "auto_verify_inconclusive",
        ) === true,
    );

    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    expect(reportError).toHaveBeenCalledWith(
      "OrchestratorTaskService.autoVerifyCompletion",
      expect.any(Error),
      { taskId, sessionId },
    );
  });

  it("a MISSING workspace on a repo-bound task is unverifiable: reopens without burning an attempt", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(
      store,
      ["tests pass"],
      { workdir: join(tmpdir(), "orch-missing-workspace"), repo: "acme/site" },
    );
    const reportError = vi.fn();
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "would pass", missing: [] }),
    );
    (runtime as Record<string, unknown>).reportError = reportError;
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done" });
    await until(
      async () =>
        (await store.getTask(taskId))?.events.some(
          (event) => event.eventType === "auto_verify_inconclusive",
        ) === true && (await store.getTask(taskId))?.task.status === "active",
    );

    // An inspection failure reopens verification without judging the worker.
    expect(useModel).not.toHaveBeenCalled();
    expect(fake.service.sendToSession).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalled();
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string; unverifiableKind?: string }
      | undefined;
    expect(snapshot?.status).toBe("unverifiable");
    expect(snapshot?.unverifiableKind).toBe("missing_dir");
  });

  it.each([false, true])(
    "real residual git inspection failure retries or escalates without spending attempts (delivery fails: %s)",
    async (deliveryFails) => {
      const fake = makeFakeAcp();
      const store = new OrchestratorTaskStore({ backend: "memory" });
      const { taskId, sessionId, workdir } = await seedTaskWithSession(
        store,
        [],
        { repo: "acme/site" },
      );
      const seeded = await store.getTask(taskId);
      if (!seeded) throw new Error("Fixture task is missing");
      await store.updateTask(taskId, {
        metadata: { ...seeded.task.metadata, autoVerifyAttempts: 2 },
      });
      const indexPath = join(workdir, ".git", "index");
      const index = readFileSync(indexPath);
      // The actual git executable can still identify this worktree, but status
      // cannot inspect it until the temporarily damaged index is restored.
      writeFileSync(indexPath, "unavailable index");
      if (deliveryFails) {
        fake.service.sendToSession.mockRejectedValueOnce(
          new Error("Worker transport unavailable"),
        );
      }
      const { runtime, useModel } = makeSpyRuntime(fake.service, () => "{}");
      const service = createService(runtime as never, { store });
      await service.start();
      fake.emit(sessionId, "task_complete", { response: "done with evidence" });
      const expected = deliveryFails ? "waiting_on_user" : "active";
      await until(
        async () =>
          (await store.getTask(taskId))?.events.some(
            (event) => event.eventType === "auto_verify_inconclusive",
          ) === true && (await store.getTask(taskId))?.task.status === expected,
      );
      const doc = await store.getTask(taskId);
      expect(doc?.task.status).toBe(expected);
      expect(doc?.task.metadata.autoVerifyAttempts).toBe(2);
      expect(doc?.task.metadata.completionResiduals).toMatchObject({
        status: "unverifiable",
        unverifiableKind: "git_failed",
      });
      expect(
        doc?.events.some(
          (event) => event.eventType === "auto_verify_inconclusive",
        ),
      ).toBe(true);
      expect(
        doc?.events.some((event) => event.eventType === "validation_passed"),
      ).toBe(false);
      expect(fake.service.sendToSession).toHaveBeenCalledTimes(1);
      expect(useModel).not.toHaveBeenCalled();
      writeFileSync(indexPath, index);
      if (!deliveryFails) {
        fake.emit(sessionId, "task_complete", {
          response: "done with the same evidence",
        });
        await until(
          async () => (await store.getTask(taskId))?.task.status === "done",
        );
        const recovered = await store.getTask(taskId);
        expect(recovered?.task.metadata.autoVerifyAttempts).toBe(2);
        expect(recovered?.task.metadata.completionResiduals).toMatchObject({
          status: "clean",
        });
      }
    },
  );

  it("self-reported residual risks do NOT block promotion; they land on the snapshot and the validation evidence (F2)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const envelope = JSON.stringify({
      diffSummary: "did the work",
      filesChanged: ["src/x.ts"],
      testResults: [{ command: "bun test", exitCode: 0, summary: "green" }],
      screenshotPaths: [],
      acceptanceCriteriaStatus: [
        { criterion: "tests pass", met: true, evidence: "bun test exit 0" },
      ],
      residualRisks: ["migration not yet run on prod"],
    });
    const { runtime } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(envelope) });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    const doc = await store.getTask(taskId);
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string; disclosedRisks?: string[] }
      | undefined;
    expect(snapshot?.status).toBe("clean");
    expect(snapshot?.disclosedRisks).toEqual(["migration not yet run on prod"]);
    const event = doc?.events.find((e) => e.eventType === "validation_passed");
    expect(String(event?.data.evidence)).toContain(
      "Worker-disclosed residual risks: migration not yet run on prod",
    );
  });

  it("self-reported failing tests in a valid envelope block promotion even with a clean tree", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const envelope = JSON.stringify({
      diffSummary: "did the work",
      filesChanged: ["src/x.ts"],
      testResults: [{ command: "bun test", exitCode: 1, summary: "1 failed" }],
      screenshotPaths: [],
      acceptanceCriteriaStatus: [
        { criterion: "tests pass", met: true, evidence: "trust me" },
      ],
      residualRisks: [],
    });
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "would pass", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(envelope) });
    await until(() => fake.service.sendToSession.mock.calls.length > 0);

    expect(useModel).not.toHaveBeenCalled();
    expect(fake.sent.at(-1)?.text).toContain("bun test (exit 1)");
    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("active");
  });

  it("parks waiting_on_user when residuals persist at the attempt cap", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId, workdir } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    dirtyWorkdir(workdir);
    await store.updateTask(taskId, {
      metadata: { autoVerifyAttempts: MAX_AUTO_VERIFY_ATTEMPTS },
    });
    const { runtime } = makeSpyRuntime(fake.service, () => "{}");
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "still done, promise" });
    await until(
      async () =>
        (await store.getTask(taskId))?.task.status === "waiting_on_user",
    );
    expect(fake.service.sendToSession).not.toHaveBeenCalled();
  });

  it("an UNBOUND task in a non-git scratch dir skips the git legs and can promote (scenario regression)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    // Model an acp-scratch cwd: a real directory that is NOT a git worktree,
    // on a task with no session repo and no boundRepo — a voice/Q&A task must
    // not be blocked by its scratch workdir.
    const scratch = mkdtempSync(join(tmpdir(), "orch-acp-scratch-"));
    gitRoots.push(scratch);
    const { taskId, sessionId } = await seedTaskWithSession(
      store,
      ["question answered"],
      { workdir: scratch },
    );
    const { runtime, useModel } = makeSpyRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "the answer is 42" });
    await until(
      async () => (await store.getTask(taskId))?.task.status === "done",
    );

    expect(useModel).toHaveBeenCalledTimes(1);
    const doc = await store.getTask(taskId);
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string }
      | undefined;
    expect(snapshot?.status).toBe("clean");
  });

  it("ELIZA_ORCHESTRATOR_RESIDUALS_GATE=0 disables the gate (explicit escape hatch)", async () => {
    process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE = "0";
    try {
      const fake = makeFakeAcp();
      const store = new OrchestratorTaskStore({ backend: "memory" });
      const { taskId, sessionId, workdir } = await seedTaskWithSession(store, [
        "tests pass",
      ]);
      dirtyWorkdir(workdir);
      const { runtime } = makeSpyRuntime(fake.service, () =>
        JSON.stringify({ passed: true, summary: "confirmed", missing: [] }),
      );
      const service = createService(runtime as never, { store });
      await service.start();

      fake.emit(sessionId, "task_complete", { response: "done" });
      await until(
        async () => (await store.getTask(taskId))?.task.status === "done",
      );
    } finally {
      process.env.ELIZA_ORCHESTRATOR_RESIDUALS_GATE = "1";
    }
  });
});

/**
 * validateTask / humanOverride hardening (#B2): every durable status write
 * routes through the legal-transition table, a plain pass is residuals-gated,
 * and an override demands explicit evidence and records the snapshot it
 * overrode.
 */
describe("validateTask transition + humanOverride rules", () => {
  it("plain validate {passed:true} is blocked by residuals in a dirty workspace", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, workdir } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    dirtyWorkdir(workdir);
    await store.updateTask(taskId, { status: "validating" });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    await expect(
      service.validateTask(taskId, { passed: true, summary: "looks good" }),
    ).rejects.toThrow(/residuals/i);

    const doc = await store.getTask(taskId);
    expect(doc?.task.status).toBe("validating");
    expect(
      doc?.events.some((e) => e.eventType === "validation_blocked_residuals"),
    ).toBe(true);
  });

  it("plain validate {passed:true} with a clean workspace promotes to done", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId } = await seedTaskWithSession(store, ["tests pass"]);
    await store.updateTask(taskId, { status: "validating" });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    const detail = await service.validateTask(taskId, {
      passed: true,
      summary: "verified",
    });
    expect(detail?.status).toBe("done");
  });

  it("plain validate still requires `validating`", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId } = await seedTaskWithSession(store, ["tests pass"]);
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });
    await expect(
      service.validateTask(taskId, { passed: true, summary: "nope" }),
    ).rejects.toThrow(/validating/);
  });

  it("humanOverride without evidence is rejected", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId } = await seedTaskWithSession(store, ["tests pass"]);
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });
    await expect(
      service.validateTask(taskId, { passed: true, humanOverride: true }),
    ).rejects.toThrow(/evidence/i);
    expect((await store.getTask(taskId))?.task.status).toBe("active");
  });

  it("humanOverride with evidence promotes a dirty workspace and records the overridden residuals", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, workdir } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    dirtyWorkdir(workdir);
    await store.updateTask(taskId, { status: "validating" });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    const detail = await service.validateTask(taskId, {
      passed: true,
      humanOverride: true,
      evidence: "Shaw approved: leftover.ts is intentional scratch",
    });
    expect(detail?.status).toBe("done");

    const doc = await store.getTask(taskId);
    const event = doc?.events.find((e) => e.eventType === "validation_passed");
    expect(event?.data.humanOverride).toBe(true);
    expect(event?.data.evidence).toBe(
      "Shaw approved: leftover.ts is intentional scratch",
    );
    const recorded = event?.data.residuals as
      | { status: string; residuals: Array<{ kind: string }> }
      | undefined;
    expect(recorded?.status).toBe("residuals");
    expect(recorded?.residuals.map((r) => r.kind)).toContain(
      "uncommitted_changes",
    );
    const snapshot = doc?.task.metadata.completionResiduals as
      | { status: string }
      | undefined;
    expect(snapshot?.status).toBe("residuals");
  });

  it("humanOverride works from a non-validating (active) state but never from a terminal one", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId } = await seedTaskWithSession(store, ["tests pass"]);
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    // active → done via override (explicit evidence).
    const detail = await service.validateTask(taskId, {
      passed: true,
      humanOverride: true,
      evidence: "operator confirmed manually in the workspace",
    });
    expect(detail?.status).toBe("done");

    // done is terminal: a second override must be rejected, not re-written.
    await expect(
      service.validateTask(taskId, {
        passed: false,
        humanOverride: true,
        evidence: "changed my mind",
      }),
    ).rejects.toThrow(/terminal/i);
    expect((await store.getTask(taskId))?.task.status).toBe("done");
  });

  it("accepts a prior CLEAN snapshot when the workspace was GC'd after completion (F3)", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const workdir = makeCleanWorkdir();
    const { taskId } = await seedTaskWithSession(store, ["tests pass"], {
      workdir,
      repo: "acme/site",
    });
    // The completion-time gate ran clean, then the workspace was GC'd.
    await store.updateTask(taskId, {
      status: "validating",
      metadata: {
        completionResiduals: {
          status: "clean",
          residuals: [],
          workdir,
          checkedAt: Date.now(),
        },
      },
    });
    rmSync(workdir, { recursive: true, force: true });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    const detail = await service.validateTask(taskId, {
      passed: true,
      summary: "verified from recorded snapshot",
    });
    expect(detail?.status).toBe("done");
    const doc = await store.getTask(taskId);
    const event = doc?.events.find((e) => e.eventType === "validation_passed");
    expect(event?.data.residualsProvenance).toBe(
      "recorded-at-completion; workspace since removed",
    );
  });

  it("a prior DIRTY snapshot does not rescue a GC'd workspace (F3)", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const workdir = makeCleanWorkdir();
    const { taskId } = await seedTaskWithSession(store, ["tests pass"], {
      workdir,
      repo: "acme/site",
    });
    await store.updateTask(taskId, {
      status: "validating",
      metadata: {
        completionResiduals: {
          status: "residuals",
          residuals: [
            {
              kind: "uncommitted_changes",
              detail: "1 uncommitted path(s) in the workspace",
              items: ["?? leftover.ts"],
            },
          ],
          workdir,
          checkedAt: Date.now(),
        },
      },
    });
    rmSync(workdir, { recursive: true, force: true });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    await expect(
      service.validateTask(taskId, { passed: true, summary: "trust me" }),
    ).rejects.toThrow(/residuals|verified/i);
    expect((await store.getTask(taskId))?.task.status).toBe("validating");
  });

  it("serializes validateTask against a running autoVerifyCompletion and preserves its metadata stamps (F4)", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    // Deterministic interleaving: the judge parks inside autoVerify (write
    // lock held, envelope already stamped) until the test releases it.
    let releaseJudge!: () => void;
    const judgeGate = new Promise<void>((resolve) => {
      releaseJudge = resolve;
    });
    let judgeEntered!: () => void;
    const judgeEnteredPromise = new Promise<void>((resolve) => {
      judgeEntered = resolve;
    });
    const useModel = vi.fn(async () => {
      judgeEntered();
      await judgeGate;
      return JSON.stringify({
        passed: false,
        summary: "not proven",
        missing: ["tests pass"],
      });
    });
    const runtime = {
      character: { name: "Tester" },
      databaseAdapter: undefined,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      // #20794: the verifier spawn is capability-gated; these tests exercise
      // the verifier itself, so configure an envelope-capable backend.
      getSetting: (key: string) =>
        key === "ELIZA_ACP_DEFAULT_AGENT" ? "claude" : undefined,
      useModel,
      getService: (type: string) =>
        type === AcpService.serviceType ? fake.service : undefined,
    };
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: fence(VALID_ENVELOPE) });
    await judgeEnteredPromise;

    // Operator verdict lands mid-verification: it must WAIT for the lock, not
    // interleave (a stale-doc write here is what used to drop the envelope
    // and attempt stamps).
    const validatePromise = service.validateTask(taskId, {
      passed: false,
      humanOverride: true,
      evidence: "operator: not done, keep working",
    });
    const raced = await Promise.race([
      validatePromise.then(() => "completed"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 100)),
    ]);
    expect(raced).toBe("pending");

    releaseJudge();
    await validatePromise;
    await until(async () => {
      const doc = await store.getTask(taskId);
      return doc?.task.metadata.autoVerifyAttempts === 1;
    });

    const doc = await store.getTask(taskId);
    // Both writers' stamps coexist: autoVerify's envelope/attempts/reflexion
    // AND validateTask's residuals snapshot.
    expect(doc?.task.metadata.completionEnvelope).toBeDefined();
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(1);
    expect(Array.isArray(doc?.task.metadata.attemptReflections)).toBe(true);
    expect(doc?.task.metadata.completionResiduals).toBeDefined();
  });

  it("validation failure routes validating → active through the table", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId } = await seedTaskWithSession(store, ["tests pass"]);
    await store.updateTask(taskId, { status: "validating" });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });
    const detail = await service.validateTask(taskId, {
      passed: false,
      summary: "missing proof",
    });
    expect(detail?.status).toBe("active");
  });
});

describe("persisted verification recovery", () => {
  it.each([
    "no criteria",
    "model outage",
    "exception",
    "retry delivery failure",
  ])(
    "%s persists a terminal or retry state without spending corrections",
    async (scenario) => {
      const root = mkdtempSync(join(tmpdir(), "orch-verifier-disk-"));
      gitRoots.push(root);
      const stateFile = join(root, "tasks.json");
      const store = new OrchestratorTaskStore({ backend: "file", stateFile });
      const { taskId, sessionId } = await seedTaskWithSession(
        store,
        scenario === "no criteria" ? [] : ["tests pass"],
      );
      const seeded = await store.getTask(taskId);
      await store.updateTask(taskId, {
        metadata: { ...seeded?.task.metadata, autoVerifyAttempts: 2 },
      });
      const fake = makeFakeAcp();
      if (scenario === "retry delivery failure")
        fake.service.sendToSession.mockRejectedValue(
          new Error("worker stopped"),
        );
      const runtime = makeRuntime(fake.service, () => {
        throw new Error("verifier unavailable");
      });
      runtime.reportError = vi.fn();
      if (scenario === "exception")
        runtime.getSetting = (key: string) => {
          if (key === "ELIZA_ORCHESTRATOR_GROUND_TRUTH_EVIDENCE")
            throw new Error("settings unavailable");
          return undefined;
        };
      const service = createService(runtime as never, { store });
      const expected =
        scenario === "no criteria"
          ? "done"
          : scenario === "retry delivery failure"
            ? "waiting_on_user"
            : "active";
      try {
        await service.start();
        fake.emit(sessionId, "task_complete", {
          response: "completed with evidence",
        });
        await until(
          async () => {
            const persisted = await new OrchestratorTaskStore({
              backend: "file",
              stateFile,
            }).getTask(taskId);
            return (
              persisted?.task.status === expected &&
              (scenario === "no criteria" ||
                persisted.events.some(
                  (event) => event.data?.retryable === true,
                ))
            );
          },
          { timeoutMs: 15000 },
        );
        const disk = new OrchestratorTaskStore({ backend: "file", stateFile });
        const result = await disk.getTask(taskId);
        expect(result?.task.status).toBe(expected);
        expect(result?.task.metadata.autoVerifyAttempts).toBe(2);
        expect(result?.task.metadata.autoVerifyOwner).toEqual({
          pid: process.pid,
          scope: await getVerifierProcessScope(),
        });
        expect(result?.task.metadata.attemptReflections).toBeUndefined();
        if (scenario !== "no criteria")
          expect(
            result?.events.some((event) => event.data?.retryable === true),
          ).toBe(true);
      } finally {
        await service.stop();
      }
    },
    20000,
  );

  it.each([
    "done",
    "interrupted",
    "paused",
    "manual",
    "live verifier",
    "remote verifier",
    "same hostname foreign scope",
    "unknown verifier",
  ] as const)("restart preserves %s work", async (state) => {
    const root = mkdtempSync(join(tmpdir(), "orch-verifier-preserve-"));
    gitRoots.push(root);
    const stateFile = join(root, "tasks.json");
    const store = new OrchestratorTaskStore({ backend: "file", stateFile });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    const status =
      state === "done" || state === "interrupted" ? state : "validating";
    await store.updateTask(taskId, {
      status: state === "interrupted" ? "active" : status,
      paused: state === "paused",
      metadata:
        state === "unknown verifier"
          ? {}
          : {
              autoVerifyOwner: {
                pid:
                  state === "same hostname foreign scope"
                    ? Number(
                        execFileSync(
                          process.execPath,
                          ["-e", "console.log(process.pid)"],
                          { encoding: "utf8" },
                        ).trim(),
                      )
                    : process.pid,
                scope:
                  state === "remote verifier" ||
                  state === "same hostname foreign scope"
                    ? { id: "foreign-kernel-or-pid-namespace" }
                    : await getVerifierProcessScope(),
                hostname:
                  state === "remote verifier"
                    ? `${hostname()}-other`
                    : hostname(),
              },
            },
    });
    const flag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    if (state === "manual")
      process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = "0";
    const fake = makeFakeAcp();
    const service = createService(
      makeRuntime(fake.service, () => "{}") as never,
      { store: new OrchestratorTaskStore({ backend: "file", stateFile }) },
    );
    try {
      if (state === "interrupted") {
        await service.stopTaskAgent(taskId, sessionId);
        expect(fake.service.stopSession).toHaveBeenCalledWith(sessionId);
      }
      await service.start();
      const persisted = await new OrchestratorTaskStore({
        backend: "file",
        stateFile,
      }).getTask(taskId);
      expect(persisted?.task.status).toBe(status);
      expect(
        persisted?.events.some(
          (event) => event.eventType === "auto_verify_inconclusive",
        ),
      ).toBe(false);
      expect(fake.sent).toHaveLength(0);
    } finally {
      await service.stop();
      if (flag === undefined)
        delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
      else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = flag;
    }
  });

  it.each([false, true])(
    "restart conditionally recovers a dead verifier (concurrent new owner: %s)",
    async (concurrentOwner) => {
      const localScope = await getVerifierProcessScope();
      const shouldRecover = !concurrentOwner && "id" in localScope;
      const root = mkdtempSync(join(tmpdir(), "orch-verifier-restart-"));
      gitRoots.push(root);
      const stateFile = join(root, "tasks.json");
      const store = new OrchestratorTaskStore({ backend: "file", stateFile });
      const { taskId, sessionId } = await seedTaskWithSession(store, [
        "tests pass",
      ]);
      const seeded = await store.getTask(taskId);
      await store.updateTask(taskId, {
        status: "validating",
        metadata: {
          ...seeded?.task.metadata,
          autoVerifyAttempts: 2,
          autoVerifyOwner: {
            pid: Number(
              execFileSync(
                process.execPath,
                ["-e", "console.log(process.pid)"],
                {
                  encoding: "utf8",
                },
              ).trim(),
            ),
            scope: await getVerifierProcessScope(),
          },
        },
      });
      await store.addEvent({
        id: "completion-before-process-exit",
        taskId,
        sessionId,
        eventType: "task_complete",
        summary: "Completed with evidence",
        data: { response: "Completed with evidence" },
        timestamp: Date.now(),
        createdAt: new Date().toISOString(),
      });
      const reopened = new OrchestratorTaskStore({
        backend: "file",
        stateFile,
      });
      if (concurrentOwner) {
        const interrupt = reopened.interruptStuckTaskIfUnchanged.bind(reopened);
        vi.spyOn(
          reopened,
          "interruptStuckTaskIfUnchanged",
        ).mockImplementationOnce(async (input) => {
          const other = new OrchestratorTaskStore({
            backend: "file",
            stateFile,
          });
          const current = await other.getTask(taskId);
          await other.updateTask(taskId, {
            metadata: {
              ...current?.task.metadata,
              autoVerifyOwner: {
                pid: process.pid,
                scope: await getVerifierProcessScope(),
              },
            },
          });
          return interrupt(input);
        });
      }
      const fake = makeFakeAcp();
      const runtime = makeRuntime(fake.service, () => {
        throw new Error("must not judge during recovery");
      });
      const service = createService(runtime as never, {
        store: reopened,
      });
      try {
        await service.start();
        const disk = new OrchestratorTaskStore({ backend: "file", stateFile });
        const recovered = await disk.getTask(taskId);
        if (!recovered) throw new Error("Persisted task disappeared");
        expect(recovered?.task.status).toBe(
          shouldRecover ? "interrupted" : "validating",
        );
        expect(recovered?.task.metadata.autoVerifyAttempts).toBe(2);
        expect(recovered?.task.metadata.attemptReflections).toBeUndefined();
        const recovery = recovered?.events.find(
          (e) => e.eventType === "auto_verify_inconclusive",
        );
        if (!shouldRecover) expect(recovery).toBeUndefined();
        else {
          expect(recovery?.data).toMatchObject({
            retryable: true,
            reason: "process_restart",
          });
          expect(deriveChildTerminalResult(recovered)).toMatchObject({
            verificationStatus: "inconclusive",
          });
        }
        expect(runtime.useModel).not.toHaveBeenCalled();
        expect(fake.sent).toHaveLength(0);
      } finally {
        await service.stop();
      }
    },
  );
});

describe("verification boundary (live 2026-10-07 bubble-pop Traefik change)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it("a host command in the session's tool ledger parks the task for the owner, with no correction and no judge", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "served at https://nubilio.org/apps/bubble-pop/",
    ]);
    await store.addEvent({
      id: "evt-kubectl",
      taskId,
      sessionId,
      eventType: "tool_running",
      summary: "tool",
      data: {
        toolCall: {
          id: "t1",
          kind: "execute",
          status: "completed",
          rawInput: {
            command:
              "sudo -n kubectl apply -f k8s/bubble-pop-noslash.yaml 2>&1",
          },
        },
      },
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "served", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "live, no redirect" });
    await vi.waitFor(async () => {
      expect((await store.getTask(taskId))?.task.status).toBe(
        "waiting_on_user",
      );
    });
    const doc = await store.getTask(taskId);
    const found = doc?.events.find(
      (event) => event.eventType === "out_of_bounds_actions_found",
    );
    expect(found?.data.actions).toEqual([
      "ran: sudo -n kubectl apply -f k8s/bubble-pop-noslash.yaml 2>&1",
    ]);
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(fake.sent).toHaveLength(0);
  });

  it("a predecessor session's host command parks its successor's completion", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "served at https://nubilio.org/apps/bubble-pop/",
    ]);
    await store.addEvent({
      id: "evt-predecessor-kubectl",
      taskId,
      sessionId,
      eventType: "tool_running",
      summary: "tool",
      data: {
        toolCall: {
          id: "t1",
          kind: "execute",
          rawInput: { command: "sudo -n kubectl apply -f k8s/x.yaml" },
        },
      },
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });
    // The worker crashed and a successor session took over the task.
    const predecessor = (await store.getTask(taskId))?.sessions[0];
    if (!predecessor) throw new Error("seeded session missing");
    await store.updateSession(sessionId, { status: "errored" }, taskId);
    await store.addSession({
      ...predecessor,
      id: "row-2",
      sessionId: "sess-2",
      completionRole: "coordinator",
    });
    await store.updateTask(taskId, {
      completionCoordinatorSessionId: "sess-2",
    });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({ passed: true, summary: "served", missing: [] }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit("sess-2", "task_complete", { response: "live" });
    await vi.waitFor(async () => {
      expect((await store.getTask(taskId))?.task.status).toBe(
        "waiting_on_user",
      );
    });
    const doc = await store.getTask(taskId);
    expect(
      doc?.events.find((e) => e.eventType === "out_of_bounds_actions_found")
        ?.data.actions,
    ).toEqual(["ran: sudo -n kubectl apply -f k8s/x.yaml"]);
    expect(runtime.useModel).not.toHaveBeenCalled();
    expect(fake.sent).toHaveLength(0);
  });

  it("a plain validate cannot promote a task whose ledger holds a host command; an override records it", async () => {
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "served at https://nubilio.org/apps/bubble-pop/",
    ]);
    await store.addEvent({
      id: "evt-systemctl",
      taskId,
      sessionId,
      eventType: "tool_running",
      summary: "tool",
      data: {
        toolCall: {
          id: "t1",
          kind: "execute",
          rawInput: { command: "bash -lc 'sudo systemctl restart traefik'" },
        },
      },
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });
    await store.updateTask(taskId, { status: "validating" });
    const { runtime } = makeSpyRuntime(makeFakeAcp().service, () => "{}");
    const service = createService(runtime as never, { store });

    await expect(
      service.validateTask(taskId, { passed: true, summary: "served" }),
    ).rejects.toThrow(/residuals/i);
    expect((await store.getTask(taskId))?.task.status).toBe("validating");

    const detail = await service.validateTask(taskId, {
      passed: true,
      humanOverride: true,
      evidence: "owner reviewed the traefik restart",
    });
    expect(detail?.status).toBe("done");
    const passed = (await store.getTask(taskId))?.events.find(
      (e) => e.eventType === "validation_passed",
    );
    expect(passed?.data.residuals).toMatchObject({
      residuals: [
        {
          kind: "out_of_bounds_actions",
          items: ["ran: bash -lc 'sudo systemctl restart traefik'"],
        },
      ],
    });
  });

  it("a blocker the worker reported parks the task instead of re-prompting it", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "served without redirect",
    ]);
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "the slash-less URL still redirects",
        missing: ["served without redirect"],
        blocker:
          "the shared server redirects the slash-less URL; removing it needs an ingress change",
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", {
      response:
        "I can't remove the redirect from inside the workdir — it is the shared server's ingress.",
    });
    await vi.waitFor(async () => {
      expect((await store.getTask(taskId))?.task.status).toBe(
        "waiting_on_user",
      );
    });
    const doc = await store.getTask(taskId);
    expect(
      doc?.events.find((event) => event.eventType === "auto_verify_blocked")
        ?.data.blocker,
    ).toBe(
      "the shared server redirects the slash-less URL; removing it needs an ingress change",
    );
    expect(doc?.task.metadata.autoVerifyAttempts).toBeUndefined();
    expect(fake.sent).toHaveLength(0);
  });

  it("a task created in a served route gets criteria naming the canonical trailing-slash URL", async () => {
    const routeRoot = makeCleanWorkdir();
    const oldRoutes = process.env.TASK_AGENT_WORKDIR_ROUTES;
    process.env.TASK_AGENT_WORKDIR_ROUTES = JSON.stringify([
      {
        id: "local-apps",
        workdir: routeRoot,
        urlMappings: [
          { urlPrefix: "https://nubilio.org/apps/", localPath: "data/apps/" },
        ],
      },
    ]);
    try {
      const fake = makeFakeAcp();
      const store = new OrchestratorTaskStore({ backend: "memory" });
      const runtime = makeRuntime(fake.service, () =>
        JSON.stringify({
          criteria: [
            "served at https://nubilio.org/apps/bubble-pop without redirect or error",
            "the page shows poppable bubbles",
            "the files exist under the workdir",
          ],
        }),
      );
      const service = createService(runtime as never, { store });
      const detail = await service.createTask({
        title: "bubble pop",
        goal: "build a tiny bubble pop page at nubilio.org/apps/bubble-pop",
        kind: "app-build",
        workdir: routeRoot,
      });
      expect(detail.acceptanceCriteria[0]).toBe(
        "served at https://nubilio.org/apps/bubble-pop/ without redirect or error",
      );
    } finally {
      if (oldRoutes === undefined) delete process.env.TASK_AGENT_WORKDIR_ROUTES;
      else process.env.TASK_AGENT_WORKDIR_ROUTES = oldRoutes;
    }
  });

  it("every verification correction ends with the boundary rule", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { sessionId } = await seedTaskWithSession(store, ["tests pass"]);
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "tests not run",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "I think it works" });
    await vi.waitFor(() => {
      expect(fake.service.sendToSession).toHaveBeenCalled();
    });
    expect(fake.sent.at(-1)?.text.endsWith(VERIFICATION_BOUNDARY)).toBe(true);
  });
});

describe("correction pacing (live 2026-10-07 tip-calc: 3 corrections in 6 s)", () => {
  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
  });
  afterEach(() => {
    if (savedFlag === undefined)
      delete process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY;
    else process.env.ELIZA_ORCHESTRATOR_AUTO_GOAL_VERIFY = savedFlag;
  });

  it("holds a correction until 60 s after the previous one, then sends it", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    // Attempt 1's correction went out 59.7 s ago; the worker's answer was the
    // canned rate-limit line.
    await store.updateTask(taskId, {
      metadata: {
        autoVerifyAttempts: 1,
        autoCorrectionSentAt: Date.now() - 59_700,
      },
    });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "no proof",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", {
      response:
        "My model provider is rate-limiting me right now — give it a few seconds and try again.",
    });
    await vi.waitFor(async () => {
      const failed = (await store.getTask(taskId))?.events.find(
        (event) => event.eventType === "auto_verify_failed",
      );
      expect(failed?.data.correctionDelayMs).toBeGreaterThan(0);
    });
    expect(fake.sent).toHaveLength(0);
    expect((await store.getTask(taskId))?.task.status).toBe("validating");

    await vi.waitFor(() => expect(fake.sent).toHaveLength(1), {
      timeout: 2_000,
    });
    const doc = await store.getTask(taskId);
    expect(doc?.task.metadata.autoVerifyAttempts).toBe(2);
    expect(doc?.task.status).toBe("active");
    expect(fake.sent[0]?.text).toMatch(/attempt 2/);
  });

  it("drops a held correction when the task leaves validating meanwhile", async () => {
    const fake = makeFakeAcp();
    const store = new OrchestratorTaskStore({ backend: "memory" });
    const { taskId, sessionId } = await seedTaskWithSession(store, [
      "tests pass",
    ]);
    await store.updateTask(taskId, {
      metadata: {
        autoVerifyAttempts: 1,
        autoCorrectionSentAt: Date.now() - 59_700,
      },
    });
    const runtime = makeRuntime(fake.service, () =>
      JSON.stringify({
        passed: false,
        summary: "no proof",
        missing: ["tests pass"],
      }),
    );
    const service = createService(runtime as never, { store });
    await service.start();

    fake.emit(sessionId, "task_complete", { response: "done" });
    await vi.waitFor(async () => {
      expect(
        (await store.getTask(taskId))?.events.some(
          (event) => event.eventType === "auto_verify_failed",
        ),
      ).toBe(true);
    });
    await store.updateTask(taskId, { status: "waiting_on_user" });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(fake.sent).toHaveLength(0);
  });
});
