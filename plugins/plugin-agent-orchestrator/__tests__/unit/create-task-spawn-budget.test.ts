/**
 * TASKS create spends the per-root-origin spawn budget
 * (ELIZA_MAX_SPAWNS_PER_ORIGIN) that spawn_agent's re-spawn gate and the
 * router's verify-retries already spend. Before, create never counted its
 * spawn, so a create-started chain ran one spawn past the cap that bounds a
 * spawn_agent-started chain.
 * Deterministic unit test with a stubbed ACP service and a real router cap
 * store; no live model.
 */
import * as os from "node:os";
import type { IAgentRuntime, Memory } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { createTaskAction } from "../../src/actions/tasks.js";
import {
  SubAgentRouter,
  spawnRootIdFromMeta,
} from "../../src/services/sub-agent-router.js";
import {
  callback,
  memory,
  runtimeWith,
  serviceMock,
  state,
} from "../../src/test-utils/action-test-utils.js";

const ROOT_MSG = "11111111-1111-4111-8111-111111111111";
const SYNTH_MSG = "22222222-2222-4222-8222-222222222222";

function harness() {
  const svc = serviceMock();
  const router = new SubAgentRouter({
    agentId: "00000000-0000-4000-8000-000000000001",
    getSetting: () => undefined,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  } as never);
  const base = runtimeWith(svc) as unknown as Record<string, unknown>;
  const runtime = {
    ...base,
    getService: vi.fn((type: string) =>
      type === "ACPX_SUB_AGENT_ROUTER" ? router : svc,
    ),
  } as unknown as IAgentRuntime;
  return { svc, router, runtime };
}

function inbound(id: string, content: Record<string, unknown> = {}): Memory {
  return { ...memory(content), id } as Memory;
}

async function create(
  runtime: IAgentRuntime,
  message: Memory,
  parameters: Record<string, unknown>,
) {
  return createTaskAction.handler(
    runtime,
    message,
    state,
    {
      parameters: {
        action: "create",
        agentType: "codex",
        // Must exist on disk: resolveSpawnWorkdir drops a missing workdir.
        workdir: os.tmpdir(),
        ...parameters,
      },
    },
    callback(),
  );
}

function spawnedMetadata(
  svc: ReturnType<typeof serviceMock>,
  call = 0,
): Record<string, unknown> {
  const opts = svc.spawnSession.mock.calls[call]?.[0] as
    | { metadata?: Record<string, unknown> }
    | undefined;
  return opts?.metadata ?? {};
}

describe("TASKS create and the per-origin spawn budget", () => {
  it("counts its spawn against the request, like spawn_agent", async () => {
    const { svc, router, runtime } = harness();

    const result = await create(runtime, inbound(ROOT_MSG), {
      task: "fix bug",
    });

    expect(result?.success).toBe(true);
    expect(svc.spawnSession).toHaveBeenCalledTimes(1);
    expect(router.spawnCountForOrigin(`${ROOT_MSG}\0codex`)).toBe(1);
  });

  it("keys a create from a re-injected completion to the root request", async () => {
    // The router re-stamps the root id onto every synthetic inbound, so a
    // create there spends the root request's budget, not the synthetic
    // message's — the same key the router reads back for the new session.
    const { svc, router, runtime } = harness();

    await create(
      runtime,
      inbound(SYNTH_MSG, { metadata: { spawnRootMessageId: ROOT_MSG } }),
      { task: "fix bug" },
    );

    expect(router.spawnCountForOrigin(`${ROOT_MSG}\0codex`)).toBe(1);
    expect(router.spawnCountForOrigin(`${SYNTH_MSG}\0codex`)).toBe(0);
    expect(spawnRootIdFromMeta(spawnedMetadata(svc))).toBe(ROOT_MSG);
  });

  it("spends the budget once for a multi-part create", async () => {
    // Parallel parts are one attempt at the request, not serial re-spawns:
    // counting each would leave a three-part create no budget for retries.
    const { svc, router, runtime } = harness();

    const result = await create(runtime, inbound(ROOT_MSG), {
      agents: "fix the header | fix the footer | fix the sidebar",
    });

    expect(result?.success).toBe(true);
    expect(svc.spawnSession).toHaveBeenCalledTimes(3);
    expect(router.spawnCountForOrigin(`${ROOT_MSG}\0codex`)).toBe(1);
  });
});
