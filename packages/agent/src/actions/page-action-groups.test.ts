import { randomUUID } from "node:crypto";
import {
  type Action,
  type ActionParameters,
  attestAuthenticatedApiDeliveryAudience,
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  type IAgentRuntime,
  type Memory,
  OWNER_EXCLUSIVE_DISCLOSURE_GATE,
  ownerExclusiveDisclosureWasUsed,
  type UUID,
  validateToolArgs,
} from "@elizaos/core";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pageDelegateAction } from "./page-action-groups.ts";

function recordingChild(
  fields: Pick<Action, "name" | "contexts" | "parameters" | "similes">,
  seen: unknown[],
): Action {
  return {
    ...fields,
    description: fields.name,
    validate: async () => true,
    handler: async (_runtime, _message, _state, options) => {
      seen.push(options?.parameters);
      return { success: true };
    },
  };
}

async function delegate(
  children: Action[],
  args: Record<string, unknown>,
): Promise<void> {
  const validated = validateToolArgs(pageDelegateAction, args);
  expect(validated.errors).toEqual([]);
  await pageDelegateAction.handler(
    { actions: [pageDelegateAction, ...children] } as IAgentRuntime,
    { content: { text: "request" } } as Memory,
    undefined,
    { parameters: validated.args as ActionParameters },
  );
}

describe("PAGE_DELEGATE call shape", () => {
  it("declares only page and action; child fields are forwarded from the top level", async () => {
    expect(pageDelegateAction.parameters?.map((p) => p.name)).toEqual([
      "page",
      "action",
    ]);
    const seen: unknown[] = [];
    const browser = recordingChild(
      { name: "BROWSER", contexts: ["browser"] },
      seen,
    );
    await delegate([browser], {
      page: "browser",
      action: "BROWSER",
      subaction: "navigate",
      url: "https://example.com",
    });
    expect(seen).toEqual([
      { subaction: "navigate", url: "https://example.com" },
    ]);
  });

  it("does not advertise the character page, which no child action is registered under", async () => {
    expect(
      validateToolArgs(pageDelegateAction, {
        page: "character",
        action: "CHARACTER_MODIFY",
      }).valid,
    ).toBe(false);
    // The character actions declare the settings context, so the child name
    // the `action` description advertises is reached through that page.
    const seen: unknown[] = [];
    const character = recordingChild(
      {
        name: "CHARACTER",
        contexts: ["settings", "agent_internal", "media", "admin"],
        parameters: [
          {
            name: "action",
            description: "op",
            required: true,
            schema: {
              type: "string",
              enum: ["modify", "persist", "update_identity"],
            },
          },
          {
            name: "request",
            description: "change",
            required: false,
            schema: { type: "string" },
          },
        ],
      },
      seen,
    );
    await delegate([character], {
      page: "settings",
      action: "CHARACTER_MODIFY",
      request: "be more playful",
    });
    expect(seen).toEqual([{ action: "modify", request: "be more playful" }]);
  });

  it("advertises a wallet child name that resolves to the WALLET discriminator", async () => {
    const advertised = pageDelegateAction.parameters?.find(
      (p) => p.name === "action",
    )?.description;
    expect(advertised).toContain("WALLET_TOKEN_INFO");
    const seen: unknown[] = [];
    const wallet = recordingChild(
      {
        name: "WALLET",
        contexts: ["finance", "crypto", "wallet"],
        parameters: [
          {
            name: "action",
            description: "Wallet operation.",
            required: true,
            schema: { type: "string", enum: ["transfer", "token_info"] },
          },
          {
            name: "query",
            description: "Token query.",
            required: false,
            schema: { type: "string" },
          },
        ],
      },
      seen,
    );
    await delegate([wallet], {
      page: "wallet",
      action: "WALLET_TOKEN_INFO",
      query: "SOL",
    });
    expect(seen).toEqual([{ action: "token_info", query: "SOL" }]);
  });

  // The legacy similes resolve to the umbrella child but carry no operation,
  // and PAGE_DELEGATE consumes `action`, so the child fails on its required
  // discriminator. Only the <CHILD>_<operation> names may be advertised.
  it.each([
    {
      page: "settings",
      advertised: "SETTINGS_UPDATE_AI_PROVIDER",
      legacy: "UPDATE_AI_PROVIDER",
      child: "SETTINGS",
      contexts: ["settings"],
      op: "update_ai_provider",
    },
    {
      page: "connectors",
      advertised: "PLUGIN_LIST",
      legacy: "LIST_CONNECTORS",
      child: "PLUGIN",
      contexts: ["connectors"],
      op: "list",
    },
    {
      page: "settings",
      advertised: "CHARACTER_MODIFY",
      legacy: "MODIFY_CHARACTER",
      child: "CHARACTER",
      contexts: ["settings"],
      op: "modify",
    },
  ])(
    "advertises $advertised, which delivers the $child operation",
    async ({ page, advertised, legacy, child, contexts, op }) => {
      const description = pageDelegateAction.parameters?.find(
        (p) => p.name === "action",
      )?.description;
      expect(description).toContain(advertised);
      expect(description?.replace(advertised, "")).not.toContain(legacy);
      const seen: unknown[] = [];
      const umbrella = recordingChild(
        {
          name: child,
          similes: [legacy],
          contexts,
          parameters: [
            {
              name: "action",
              description: "Operation.",
              required: true,
              schema: { type: "string", enum: [op, "other"] },
            },
          ],
        },
        seen,
      );
      await delegate([umbrella], { page, action: advertised });
      expect(seen).toEqual([{ action: op }]);
    },
  );
});

describe("PAGE_DELEGATE child gate", () => {
  const owner = randomUUID() as UUID;
  const admin = randomUUID() as UUID;
  const groupRoomId = randomUUID() as UUID;
  const dmRoomId = randomUUID() as UUID;
  const apiRoomId = randomUUID() as UUID;
  const runs: string[] = [];
  const ownerOnly = (name: string, gates: Partial<Action>): Action => ({
    name,
    description: name,
    contexts: ["tasks"],
    roleGate: { minRole: "OWNER" },
    ...gates,
    validate: async () => true,
    handler: async () => {
      runs.push(name);
      return { success: true };
    },
  });
  let harness: Awaited<ReturnType<typeof createTestRuntime>>;
  let runtime: IAgentRuntime;

  beforeAll(async () => {
    harness = await createTestRuntime({
      characterName: "PageDelegateChildGate",
      settings: { ELIZA_ADMIN_ENTITY_ID: owner },
    });
    runtime = harness.runtime;
    const worldId = randomUUID() as UUID;
    await runtime.createWorld({
      id: worldId,
      agentId: runtime.agentId,
      name: "Owner world",
      metadata: {
        roles: { [owner]: "OWNER", [admin]: "ADMIN" },
        ownership: { ownerId: owner },
      },
    });
    await runtime.createEntities([
      { id: owner, agentId: runtime.agentId, names: ["Owner"] },
      { id: admin, agentId: runtime.agentId, names: ["Admin"] },
    ]);
    await runtime.createRooms([
      {
        id: groupRoomId,
        agentId: runtime.agentId,
        worldId,
        type: ChannelType.GROUP,
        source: "test",
      },
      {
        id: dmRoomId,
        agentId: runtime.agentId,
        worldId,
        type: ChannelType.DM,
        source: "test",
      },
      // The owner's dashboard conversation: a client_chat DM room whose
      // audience comes from the authenticated API session.
      {
        id: apiRoomId,
        agentId: runtime.agentId,
        worldId,
        type: ChannelType.DM,
        source: "client_chat",
      },
    ]);
    for (const entityId of [owner, admin, runtime.agentId]) {
      await runtime.addParticipant(entityId, groupRoomId);
    }
    for (const roomId of [dmRoomId, apiRoomId]) {
      for (const entityId of [owner, runtime.agentId]) {
        await runtime.addParticipant(entityId, roomId);
      }
    }
    runtime.registerAction(pageDelegateAction);
    runtime.registerAction(
      ownerOnly("OWNER_REMINDERS", {
        disclosureGate: OWNER_EXCLUSIVE_DISCLOSURE_GATE,
      }),
    );
    runtime.registerAction(ownerOnly("OWNER_SETTINGS", {}));
  });
  afterAll(async () => {
    await harness?.cleanup();
  });

  function messageFrom(entityId: UUID, roomId: UUID): Memory {
    return {
      id: randomUUID() as UUID,
      entityId,
      agentId: runtime.agentId,
      roomId,
      content: { text: "what reminders do i have tomorrow" },
    };
  }

  async function delegate(message: Memory, action: string) {
    runs.length = 0;
    return pageDelegateAction.handler(runtime, message, undefined, {
      parameters: { page: "owner", action },
    });
  }

  it("refuses an owner-private child the group turn withholds", async () => {
    const result = await delegate(
      messageFrom(owner, groupRoomId),
      "OWNER_REMINDERS",
    );
    expect(runs).toEqual([]);
    expect(result).toMatchObject({
      success: false,
      data: { code: "PAGE_CHILD_GATE_REJECTED", retryable: false },
    });
  });

  it("runs the owner-private child in the owner's attested DM and marks the disclosure", async () => {
    const message = messageFrom(owner, dmRoomId);
    await attestDeliveryAudienceFromCanonicalRoom(runtime, message);
    const result = await delegate(message, "OWNER_REMINDERS");
    expect(result).toMatchObject({ success: true });
    expect(runs).toEqual(["OWNER_REMINDERS"]);
    expect(ownerExclusiveDisclosureWasUsed(message)).toBe(true);
  });

  it("runs the owner-private child in the owner API room (api_private) and marks the disclosure", async () => {
    const message = messageFrom(owner, apiRoomId);
    const audience = await attestAuthenticatedApiDeliveryAudience(
      runtime,
      message,
      { kind: "owner_session", principalId: "owner-session" },
    );
    expect(audience.kind).toBe("api_private");
    const result = await delegate(message, "OWNER_REMINDERS");
    expect(result).toMatchObject({ success: true });
    expect(runs).toEqual(["OWNER_REMINDERS"]);
    expect(ownerExclusiveDisclosureWasUsed(message)).toBe(true);
  });

  it("refuses an owner-role child to an admin", async () => {
    const result = await delegate(
      messageFrom(admin, groupRoomId),
      "OWNER_SETTINGS",
    );
    expect(runs).toEqual([]);
    expect(result).toMatchObject({
      success: false,
      data: { code: "PAGE_CHILD_GATE_REJECTED", retryable: false },
    });
  });

  it("does not run a role-gated child when the caller's role cannot be read", async () => {
    const getRoom = vi
      .spyOn(runtime, "getRoom")
      .mockRejectedValueOnce(new Error("role store unavailable"));
    try {
      await expect(
        delegate(messageFrom(owner, dmRoomId), "OWNER_SETTINGS"),
      ).rejects.toMatchObject({ code: "ACTION_CALLER_ROLE_LOOKUP_FAILED" });
      expect(runs).toEqual([]);
    } finally {
      getRoom.mockRestore();
    }
  });
});
