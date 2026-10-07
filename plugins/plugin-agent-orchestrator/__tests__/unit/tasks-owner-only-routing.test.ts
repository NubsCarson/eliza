/**
 * Verifies that TASKS keeps owner-only coding backends (routing.coding.ownerOnly:
 * the owner's own Claude/Codex subscription logins) for work the OWNER asked
 * for. Roles resolve through core's role utilities against a stubbed world;
 * no live model.
 */
import * as os from "node:os";
import type { IAgentRuntime, Memory } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  createTaskAction,
  sendToAgentAction,
  spawnAgentAction,
} from "../../src/actions/tasks.js";
import { sharedSubAgentEntityId } from "../../src/services/sub-agent-entity.js";
import {
  callback,
  serviceMock,
  session,
  state,
} from "../../src/test-utils/action-test-utils.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const MEMBER = "33333333-3333-4333-8333-333333333333";
const STRANGER = "44444444-4444-4444-8444-444444444444";

const ROUTING = {
  coding: {
    default: "elizaos",
    ownerDefault: "claude",
    allow: ["elizaos", "claude", "codex"],
    ownerOnly: ["claude", "codex"],
  },
};

type Svc = ReturnType<typeof serviceMock>;

function runtimeFor(svc: Svc): IAgentRuntime {
  return {
    agentId: "agent1",
    character: { settings: { routing: ROUTING } },
    getSetting: vi.fn((key: string) =>
      key === "ELIZA_ADMIN_ENTITY_ID" ? OWNER : undefined,
    ),
    getService: vi.fn((type: string) =>
      type === "ACP_SERVICE" || type === "ACP_SUBPROCESS_SERVICE" ? svc : null,
    ),
    hasService: vi.fn(() => true),
    getRoom: vi.fn(async () => ({ id: "room1", worldId: "world1" })),
    getWorld: vi.fn(async () => ({
      id: "world1",
      metadata: {
        ownership: { ownerId: OWNER },
        roles: { [ADMIN]: "ADMIN", [MEMBER]: "USER" },
        roleSources: { [ADMIN]: "manual", [MEMBER]: "manual" },
      },
    })),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    reportError: vi.fn(),
  } as never;
}

function discordMessage(
  entityId: string,
  content: Record<string, unknown>,
): Memory {
  return {
    id: "msg1",
    entityId,
    agentId: "agent1",
    roomId: "room1",
    content: { source: "discord", text: "build it", ...content },
    createdAt: Date.now(),
  } as never;
}

function spawnedWith(svc: Svc): Record<string, unknown> {
  return svc.spawnSession.mock.calls[0]?.[0] as Record<string, unknown>;
}

async function create(
  entityId: string,
  parameters: Record<string, unknown>,
  content: Record<string, unknown> = {},
) {
  const svc = serviceMock();
  const result = await createTaskAction.handler(
    runtimeFor(svc),
    discordMessage(entityId, content),
    state,
    {
      parameters: {
        action: "create",
        task: "build a dice roller",
        workdir: os.tmpdir(),
        ...parameters,
      },
    },
    callback(),
  );
  return { svc, result };
}

describe("TASKS create: owner-only backends", () => {
  it("runs the owner's explicit ask, and the owner default otherwise", async () => {
    const asked = await create(OWNER, {
      requestedBackend: "codex",
      model: "gpt-5.6-sol",
    });
    expect(spawnedWith(asked.svc)).toMatchObject({
      agentType: "codex",
      model: "gpt-5.6-sol",
      metadata: expect.objectContaining({ originSenderRole: "OWNER" }),
    });
    expect(asked.result?.data).not.toHaveProperty("ownerOnlyFallback");

    const unasked = await create(OWNER, {});
    expect(spawnedWith(unasked.svc).agentType).toBe("claude");
  });

  it.each([
    ["ADMIN", ADMIN],
    ["USER", MEMBER],
    ["GUEST", STRANGER],
  ])(
    "runs a %s's explicit claude ask on elizaos and says so in the result",
    async (role, entityId) => {
      const { svc, result } = await create(entityId, {
        requestedBackend: "claude",
      });
      expect(spawnedWith(svc)).toMatchObject({
        agentType: "elizaos",
        metadata: expect.objectContaining({ originSenderRole: role }),
      });
      expect(result?.success).toBe(true);
      expect(result?.text).toContain(
        "The requested claude backend runs only tasks the owner asks for, so this one runs on elizaos.",
      );
      expect(result?.data?.ownerOnlyFallback).toEqual({
        requested: "claude",
        agentType: "elizaos",
      });
    },
  );

  it("drops a non-owner's model, which was picked for the refused backend", async () => {
    const { svc, result } = await create(STRANGER, {
      requestedBackend: "claude",
      model: "claude-opus-5-5",
    });
    expect(spawnedWith(svc)).toMatchObject({ agentType: "elizaos" });
    expect(spawnedWith(svc).model).toBeUndefined();
    expect(svc.sendPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ model: undefined }),
    );
    expect(result?.text).toContain(
      "The requested claude backend runs only tasks the owner asks for, so this one runs on elizaos with its default model instead of the requested claude-opus-5-5.",
    );
    expect(result?.data?.ownerOnlyFallback).toEqual({
      requested: "claude",
      agentType: "elizaos",
      droppedModel: "claude-opus-5-5",
    });
  });

  it("holds a per-part `claude:` prefix to the same rule", async () => {
    const { svc, result } = await create(STRANGER, {
      task: undefined,
      agents: "claude: build a dice roller",
    });
    expect(spawnedWith(svc).agentType).toBe("elizaos");
    expect(result?.data?.ownerOnlyFallback).toEqual({
      requested: "claude",
      agentType: "elizaos",
    });
  });

  it("stamps the resolved role over planner-supplied metadata", async () => {
    const { svc } = await create(STRANGER, {
      metadata: { originSenderRole: "OWNER" },
    });
    expect(spawnedWith(svc)).toMatchObject({
      agentType: "elizaos",
      metadata: expect.objectContaining({ originSenderRole: "GUEST" }),
    });
  });
});

describe("TASKS spawn_agent: owner-only backends", () => {
  async function spawn(message: Memory, svc: Svc = serviceMock()) {
    const result = await spawnAgentAction.handler(
      runtimeFor(svc),
      message,
      state,
      { parameters: { action: "spawn_agent" } },
      callback(),
    );
    return { svc, result };
  }

  it("runs the owner's explicit claude ask on claude", async () => {
    const { svc, result } = await spawn(
      discordMessage(OWNER, {
        task: "build a dice roller",
        requestedBackend: "claude",
      }),
    );
    expect(spawnedWith(svc)).toMatchObject({
      agentType: "claude",
      metadata: expect.objectContaining({ originSenderRole: "OWNER" }),
    });
    expect(result?.text).not.toContain("runs only tasks the owner asks for");
  });

  it("runs a guest's explicit claude ask on elizaos and says so", async () => {
    const { svc, result } = await spawn(
      discordMessage(STRANGER, {
        task: "build a dice roller",
        requestedBackend: "claude",
      }),
    );
    expect(spawnedWith(svc).agentType).toBe("elizaos");
    expect(result?.text).toContain(
      "The requested claude backend runs only tasks the owner asks for, so this one runs on elizaos.",
    );
    expect(result?.data?.ownerOnlyFallback).toEqual({
      requested: "claude",
      agentType: "elizaos",
    });
  });

  it("drops a guest's model along with the refused backend", async () => {
    const { svc, result } = await spawn(
      discordMessage(STRANGER, {
        task: "build a dice roller",
        requestedBackend: "claude",
        model: "claude-fable-5-1",
      }),
    );
    expect(spawnedWith(svc).agentType).toBe("elizaos");
    expect(spawnedWith(svc).model).toBeUndefined();
    expect(result?.text).toContain(
      "so this one runs on elizaos with its default model instead of the requested claude-fable-5-1.",
    );
    expect(result?.data?.ownerOnlyFallback).toEqual({
      requested: "claude",
      agentType: "elizaos",
      droppedModel: "claude-fable-5-1",
    });
  });

  function reinjection(entityId: string, predecessorId: string): Memory {
    return {
      ...discordMessage(entityId, {}),
      content: {
        source: "sub_agent",
        text: "verification failed; retry",
        task: "build a dice roller",
        requestedBackend: "claude",
        metadata: {
          subAgent: true,
          subAgentSessionId: predecessorId,
          subAgentEvent: "task_complete",
        },
      },
    } as Memory;
  }

  function withPredecessor(stamped: string) {
    const predecessor = session({
      id: "prev-session",
      agentType: "claude",
      metadata: { label: "demo", originSenderRole: stamped },
    });
    const svc = serviceMock({
      getSession: vi.fn((id: string) =>
        id === predecessor.id ? predecessor : undefined,
      ),
    });
    return { predecessor, svc };
  }

  it.each([
    ["OWNER", "claude"],
    ["GUEST", "elizaos"],
  ])(
    "gives a router re-spawn the role stamped on its predecessor (%s → %s)",
    async (stamped, expected) => {
      const { predecessor, svc } = withPredecessor(stamped);
      await spawn(
        reinjection(sharedSubAgentEntityId("agent1"), predecessor.id),
        svc,
      );
      expect(spawnedWith(svc)).toMatchObject({
        agentType: expected,
        metadata: expect.objectContaining({ originSenderRole: stamped }),
      });
    },
  );

  it("gives a sub_agent-sourced message from another sender its own role", async () => {
    // The conversations API stores a client's `source` and `metadata` in the
    // content verbatim; only the router's shared entity speaks for a session.
    const { predecessor, svc } = withPredecessor("OWNER");
    await spawn(reinjection(MEMBER, predecessor.id), svc);
    expect(spawnedWith(svc)).toMatchObject({
      agentType: "elizaos",
      metadata: expect.objectContaining({ originSenderRole: "USER" }),
    });
  });
});

describe("TASKS send: input to an owner-only session", () => {
  const claudeSession = session({ agentType: "claude" });

  async function send(entityId: string) {
    const svc = serviceMock({
      listSessions: vi.fn(() => [claudeSession]),
      getSession: vi.fn(() => claudeSession),
    });
    const result = await sendToAgentAction.handler(
      runtimeFor(svc),
      discordMessage(entityId, {}),
      state,
      {
        parameters: {
          action: "send",
          sessionId: claudeSession.id,
          input: "also add a README",
        },
      },
      callback(),
    );
    return { svc, result };
  }

  it("refuses a non-owner's input without sending it", async () => {
    const { svc, result } = await send(ADMIN);
    expect(result).toMatchObject({ success: false });
    expect(result?.text).toContain("takes input only from the owner");
    expect(svc.sendToSession).not.toHaveBeenCalled();
  });

  it("sends the owner's input", async () => {
    const { svc, result } = await send(OWNER);
    expect(result?.success).toBe(true);
    expect(svc.sendToSession).toHaveBeenCalledWith(
      claudeSession.id,
      "also add a README",
    );
  });
});
