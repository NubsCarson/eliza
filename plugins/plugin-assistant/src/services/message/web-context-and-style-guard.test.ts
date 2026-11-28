import {
  _resetActionRolePolicyCacheForTests,
  ChannelType,
  ContextRegistry,
  type Action,
  type IAgentRuntime,
  type Memory,
  type UUID,
} from "@elizaos/core";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_DEFINITIONS } from "../../runtime/default-contexts.ts";
import { listAvailableContextsForTurn } from "./context-catalog.ts";
import {
  characterForbidsEmDashes,
  enforceCharacterNoDashStyle,
} from "./delivery.ts";

const AGENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as UUID;
const USER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as UUID;
const ROOM_ID = "11111111-1111-4111-8111-111111111111" as UUID;

describe("non-owner web context catalog exposure", () => {
  const originalPolicy = process.env.ACTION_ROLE_POLICY;

  afterEach(() => {
    if (originalPolicy === undefined) {
      delete process.env.ACTION_ROLE_POLICY;
    } else {
      process.env.ACTION_ROLE_POLICY = originalPolicy;
    }
    _resetActionRolePolicyCacheForTests();
  });

  it("exposes web context to USER when ACTION_ROLE_POLICY allows WEB_SEARCH/WEB_FETCH while hiding admin contexts", async () => {
    process.env.ACTION_ROLE_POLICY = JSON.stringify({
      WEB_SEARCH: "GUEST",
      WEB_FETCH: "GUEST",
      TASKS: "OWNER",
    });
    _resetActionRolePolicyCacheForTests();

    const contexts = new ContextRegistry([...DEFAULT_CONTEXT_DEFINITIONS]);

    const webSearch: Action = {
      name: "WEB_SEARCH",
      description: "Search the open web",
      contexts: ["code", "terminal", "web"],
      contextGate: {
        anyOf: ["code", "terminal", "web"],
        roleGate: { minRole: "ADMIN" },
      },
      roleGate: { minRole: "ADMIN" },
      validate: async () => true,
      handler: async () => ({ success: true, text: "ok" }),
    };

    const shellAction: Action = {
      name: "SHELL",
      description: "Run shell commands",
      contexts: ["terminal"],
      contextGate: { anyOf: ["terminal"] },
      roleGate: { minRole: "OWNER" },
      validate: async () => true,
      handler: async () => ({ success: true, text: "ok" }),
    };

    const runtime = {
      agentId: AGENT_ID,
      contexts,
      actions: [webSearch, shellAction],
      providers: [],
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getSetting: () => undefined,
      getService: () => null,
    } as unknown as IAgentRuntime;

    const message: Memory = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" as UUID,
      entityId: USER_ID,
      roomId: ROOM_ID,
      content: {
        text: "what is alphaphone?",
        channelType: ChannelType.GROUP,
        source: "discord",
      },
    };

    const available = await listAvailableContextsForTurn(
      runtime,
      message,
      { values: {}, data: { providers: {} }, text: "" },
      "USER",
    );
    const ids = available.map((c) => c.id);

    expect(ids).toContain("web");
    expect(ids).not.toContain("terminal");
    expect(ids).not.toContain("code");
    expect(ids).not.toContain("files");
    expect(ids).not.toContain("admin");
  });

  it("also exposes web context when keyless WEB_SEARCH declares empty contexts", async () => {
    delete process.env.ACTION_ROLE_POLICY;
    _resetActionRolePolicyCacheForTests();

    const contexts = new ContextRegistry([...DEFAULT_CONTEXT_DEFINITIONS]);

    const keylessWebSearch: Action = {
      name: "WEB_SEARCH",
      description: "Keyless search",
      contexts: [],
      validate: async () => true,
      handler: async () => ({ success: true, text: "ok" }),
    };

    const runtime = {
      agentId: AGENT_ID,
      contexts,
      actions: [keylessWebSearch],
      providers: [],
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getSetting: () => undefined,
      getService: () => null,
    } as unknown as IAgentRuntime;

    const message: Memory = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" as UUID,
      entityId: USER_ID,
      roomId: ROOM_ID,
      content: {
        text: "latest news on elizaos",
        channelType: ChannelType.GROUP,
        source: "discord",
      },
    };

    const available = await listAvailableContextsForTurn(
      runtime,
      message,
      { values: {}, data: { providers: {} }, text: "" },
      "USER",
    );

    expect(available.map((c) => c.id)).toContain("web");
  });
});

describe("character no-dash style guard", () => {
  const noDashChar = {
    name: "Remilio",
    style: { all: ["no emoji, no em-dashes, no exclamation points."] },
  } as IAgentRuntime["character"];

  it("detects no-em-dash character directives", () => {
    expect(characterForbidsEmDashes(noDashChar)).toBe(true);
    expect(
      characterForbidsEmDashes({
        name: "Default",
        style: { all: ["concise"] },
      } as IAgentRuntime["character"]),
    ).toBe(false);
  });

  it("strips em-dashes and en-dashes in prose while preserving code spans and URLs", () => {
    const input =
      "not guessing\u2014check `foo\u2014bar` and https://example.com/a\u2014b in 10\u201320s ```\nconst x = '\u2014';\n```";
    const out = enforceCharacterNoDashStyle(input, noDashChar);
    expect(out).toBe(
      "not guessing, check `foo\u2014bar` and https://example.com/a\u2014b in 10-20s ```\nconst x = '\u2014';\n```",
    );
  });

  it("leaves output untouched for characters without a no-em-dash rule", () => {
    const input = "hello \u2014 world";
    expect(
      enforceCharacterNoDashStyle(input, {
        name: "Other",
      } as IAgentRuntime["character"]),
    ).toBe(input);
  });
});
