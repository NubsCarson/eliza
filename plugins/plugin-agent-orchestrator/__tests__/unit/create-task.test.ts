/**
 * Verifies TASKS:create.
 * Deterministic unit test with a stubbed runtime; no live model.
 */
import * as os from "node:os";
import {
  buildPlannerToolsFromActions,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { taskOperationSchemaOverrides } from "../../src/actions/task-operation-schemas.js";
// CREATE_AGENT_TASK is `TASKS { action: "create" }` (the default action).
import { createTaskAction } from "../../src/actions/tasks.js";
import { codingAgentExamplesProvider } from "../../src/providers/action-examples.js";
import {
  callback,
  memory,
  runtimeWith,
  serviceMock,
  state,
} from "../../src/test-utils/action-test-utils.js";

describe("TASKS:create", () => {
  it("rejects a history operation alias on the promoted create tool", async () => {
    const create = promoteSubactionsToActions(createTaskAction, {
      overrides: taskOperationSchemaOverrides(createTaskAction),
    }).find((action) => action.name === "TASKS_CREATE");
    if (!create) throw new Error("TASKS_CREATE was not promoted");
    const svc = serviceMock();

    const result = await create.handler(
      runtimeWith(svc),
      memory({ task: "show task history" }),
      state,
      { parameters: { operation: "history", task: "show task history" } },
      callback(),
    );

    expect(result).toMatchObject({
      success: false,
      text: expect.stringContaining("Call TASKS_HISTORY"),
    });
    expect(svc.spawnSession).not.toHaveBeenCalled();
  });

  it("exposes create plus capability-based issue and scheduling routes", () => {
    const actions = createTaskAction.parameters?.find(
      (parameter) => parameter.name === "action",
    )?.schema.enum;
    expect(actions).toContain("create");
    expect(createTaskAction.routingHint).toContain("TASKS_MANAGE_ISSUES");
    expect(createTaskAction.routingHint).toContain("TRIGGER_CREATE");
    expect(createTaskAction.routingHint).toContain(
      "whichever is exposed this turn",
    );
  });

  it("routes hosted web app builds to TASKS create or spawn_agent, not the removed APP action", () => {
    for (const text of [
      createTaskAction.description,
      createTaskAction.routingHint,
    ]) {
      expect(text).not.toMatch(/\bAPP\b/);
      expect(text).toContain("live URL");
    }
    expect(createTaskAction.routingHint).toContain(
      '"host it and give me the link") -> TASKS action=create or spawn_agent (either one)',
    );
  });

  // Live 2026-10-08 (step-1791429033817-826yz3): the planner held
  // TASKS_SPAWN_AGENT for a page build. Its description ended with the family
  // text "... hosted with a live link: use create — the spawn contract
  // publishes it ...", so it spent six discovery calls looking for
  // TASKS_CREATE and never spawned. create and spawn_agent both attach the
  // same deploy contract, so the hint must hold on whichever one is loaded.
  it("keeps the hosted-build hint true on every TASKS tool the planner can hold", () => {
    const family = promoteSubactionsToActions(createTaskAction, {
      overrides: taskOperationSchemaOverrides(createTaskAction),
    });
    for (const name of ["TASKS", "TASKS_SPAWN_AGENT", "TASKS_CREATE"]) {
      const [tool] = buildPlannerToolsFromActions(
        family.filter((action) => action.name === name),
      );
      expect(tool.name).toBe(name);
      expect(tool.description).toContain(
        "hosted with a live link: use either create or spawn_agent — the same spawn contract publishes it to the configured host and reports the live URL.",
      );
      expect(tool.description).not.toContain("live link: use create");
    }
    expect(createTaskAction.routingHint).not.toContain(
      "-> TASKS action=create,",
    );
  });

  it("keeps the coding TASKS parent out of generic owner task context", () => {
    expect(createTaskAction.contexts).toContain("code");
    expect(createTaskAction.contexts).toContain("automation");
    expect(createTaskAction.contexts).not.toContain("tasks");
    expect(codingAgentExamplesProvider.contexts).toContain("code");
    expect(codingAgentExamplesProvider.contexts).not.toContain("tasks");
  });

  it("surfaces TASKS whenever the ACP service is ready", async () => {
    // Validation surfaces TASKS as soon as the ACP service is registered;
    // routing personal-LifeOps phrasings off this action is the Stage-1
    // router's job (regex on message text is fragile across plurals,
    // languages, and paraphrases).
    expect(
      await createTaskAction.validate(
        runtimeWith(serviceMock()),
        memory({ task: "implement feature" }),
        state,
      ),
    ).toBe(true);
    expect(
      await createTaskAction.validate(
        runtimeWith(undefined),
        memory({ task: "implement feature" }),
        state,
      ),
    ).toBe(false);
  });

  it("keeps website update requests eligible for the coding TASKS parent", async () => {
    expect(
      await createTaskAction.validate(
        runtimeWith(serviceMock()),
        memory({ text: "update the website, add some fixes" }),
        state,
      ),
    ).toBe(true);
  });

  it("keeps personal reminder wording off TASKS so LifeOps can own it", async () => {
    expect(
      await createTaskAction.validate(
        runtimeWith(serviceMock()),
        memory({ text: "set a reminder to call mom tomorrow" }),
        state,
      ),
    ).toBe(false);
  });

  it("keeps a coding request phrased as a to-do eligible for TASKS (#11028)", async () => {
    // "add a task to build ..." tripped the personal-lifeops keyword gate and
    // suppressed the coding orchestrator even for an unambiguous build request.
    // The gate now defers to the structural task classifier for build/deploy/view
    // signals, so a landing-page build phrased as a to-do stays eligible.
    expect(
      await createTaskAction.validate(
        runtimeWith(serviceMock()),
        memory({ text: "add a task to build me a landing page" }),
        state,
      ),
    ).toBe(true);
  });

  it("still routes a bare personal to-do off TASKS (no regression)", async () => {
    expect(
      await createTaskAction.validate(
        runtimeWith(serviceMock()),
        memory({ text: "add a task to buy milk" }),
        state,
      ),
    ).toBe(false);
  });

  it("supports nyx options.parameters and returns data.agents[].sessionId plus id", async () => {
    const svc = serviceMock();
    // Must be a real directory: resolveSpawnWorkdir drops an explicit workdir
    // that does not exist on disk (the planner routinely typos the path).
    const workdir = os.tmpdir();
    const cb = callback();
    const result = await createTaskAction.handler(
      runtimeWith(svc),
      memory({}),
      state,
      {
        parameters: {
          action: "create",
          task: "fix bug",
          agentType: "codex",
          workdir,
          model: "gpt-5.5",
          approvalPreset: "readonly",
          timeout_ms: 1000,
        },
      },
      cb,
    );
    expect(result?.success).toBe(true);
    // No canned chat line: the model's Stage-1 reply is the turn's ack, so the
    // action neither calls back nor claims verified user-facing copy.
    expect(cb).not.toHaveBeenCalled();
    expect(result?.userFacingText).toBeUndefined();
    expect(result?.verifiedUserFacing).toBeUndefined();
    // The planner-facing text states the async delegation contract, and the
    // turn ends here like spawn_agent's: the router posts the verified
    // result, so another planner pass can only re-delegate or poke the
    // finished session (live 2026-10-07: TASKS:NO_INPUT x3).
    expect(result?.text).toBe(
      "Created task agent. The delegated work continues asynchronously — its verified result is not available yet and will arrive as a follow-up message.",
    );
    expect(result?.continueChain).toBe(false);
    expect(result?.data?.taskId).toBeNull();
    expect(result?.data?.agents).toEqual([
      {
        id: "abcdef123456",
        sessionId: "abcdef123456",
        agentType: "codex",
        name: "agent-one",
        workdir,
        label: "fix bug",
        status: "running",
      },
    ]);
    // The first prompt keeps running after the action returns; its
    // completion still reaches the router as the session's terminal event.
    await vi.waitFor(() =>
      expect(svc.emitSessionEvent).toHaveBeenCalledWith(
        "abcdef123456",
        "task_complete",
        expect.objectContaining({ response: "done" }),
      ),
    );
    await vi.waitFor(() =>
      expect(svc.stopSession).toHaveBeenCalledWith("abcdef123456"),
    );
  });

  it("returns once the session is spawned, before the first prompt finishes", async () => {
    let finishPrompt: () => void = () => undefined;
    const svc = serviceMock({
      sendPrompt: vi.fn(
        (sid: string) =>
          new Promise((resolve) => {
            finishPrompt = () =>
              resolve({
                sessionId: sid,
                response: "built",
                finalText: "built",
                stopReason: "end_turn",
                durationMs: 46_500,
              });
          }),
      ),
    });
    const result = await createTaskAction.handler(
      runtimeWith(svc),
      memory({}),
      state,
      {
        parameters: {
          action: "create",
          task: "build the frog flip app",
          agentType: "codex",
          workdir: os.tmpdir(),
        },
      },
      callback(),
    );

    expect(result?.success).toBe(true);
    expect(result?.continueChain).toBe(false);
    expect(svc.sendPrompt).toHaveBeenCalledOnce();
    expect(svc.emitSessionEvent).not.toHaveBeenCalled();

    finishPrompt();
    await vi.waitFor(() =>
      expect(svc.emitSessionEvent).toHaveBeenCalledWith(
        "abcdef123456",
        "task_complete",
        expect.objectContaining({ response: "built" }),
      ),
    );
  });
  it("handles missing service, auth error, generic failure", async () => {
    expect(
      (
        await createTaskAction.handler(
          runtimeWith(undefined),
          memory(),
          state,
          { parameters: { action: "create" } },
          callback(),
        )
      )?.error,
    ).toBe("SERVICE_UNAVAILABLE");
    const auth = serviceMock({
      spawnSession: vi.fn(async () => {
        throw new Error("auth failed");
      }),
    });
    const authResult = await createTaskAction.handler(
      runtimeWith(auth),
      memory({ task: "x" }),
      state,
      { parameters: { action: "create" } },
      callback(),
    );
    expect(authResult?.success).toBe(false);
    expect(authResult?.data?.agents).toBeDefined();
    const fail = serviceMock({
      sendPrompt: vi.fn(async () => ({
        sessionId: "abcdef123456",
        response: "",
        finalText: "",
        stopReason: "error",
        durationMs: 1,
        error: "boom",
      })),
    });
    // The launch was accepted; a prompt that fails afterwards is the session's
    // error event, which the router reports like any delegated failure.
    expect(
      (
        await createTaskAction.handler(
          runtimeWith(fail),
          memory({ task: "x" }),
          state,
          { parameters: { action: "create" } },
          callback(),
        )
      )?.success,
    ).toBe(true);
    await vi.waitFor(() =>
      expect(fail.emitSessionEvent).toHaveBeenCalledWith(
        "abcdef123456",
        "error",
        expect.objectContaining({ message: "boom" }),
      ),
    );
    expect(fail.emitSessionEvent).not.toHaveBeenCalledWith(
      "abcdef123456",
      "task_complete",
      expect.anything(),
    );
  });
});
