/** Exercises real discovery, execution and planner settlement with deterministic model responses. */

import { randomUUID } from "node:crypto";
import type {
  Action,
  ContextObject,
  Memory,
  PlannerRuntime,
} from "@elizaos/core";
import {
  buildPlannerToolsFromActions,
  CORE_PLANNER_TERMINALS,
  ModelType,
} from "@elizaos/core";
import { createSQLiteTestRuntime } from "@elizaos/testing/runtime";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../../runtime/planner-loop.ts";
import { executeV5PlannedToolCall } from "./planned-tool.ts";
import { createPlannerToolDiscoveryAction } from "./tool-discovery.ts";

describe("discovery denial through planner settlement", () => {
  it.each([
    {
      writeFailure: false,
      discoveryName: "DISCOVER_ACTIONS",
      loadSuccess: false,
    },
    {
      writeFailure: true,
      discoveryName: "DISCOVER_ACTIONS",
      loadSuccess: false,
    },
    {
      writeFailure: false,
      discoveryName: "DISCOVER_ACTIONS",
      loadSuccess: true,
    },
    { writeFailure: false, discoveryName: "DISCOVER_TOOLS", loadSuccess: true },
  ])(
    "settles native discovery and executes admitted work: %j",
    async ({ writeFailure, discoveryName, loadSuccess }) => {
      const runtime = createSQLiteTestRuntime({
        character: { name: "Discovery regression", bio: "Test" },

        logLevel: "fatal",
      });
      await runtime.initialize();
      try {
        const message: Memory = {
          id: randomUUID(),
          agentId: runtime.agentId,
          entityId: randomUUID(),
          roomId: randomUUID(),
          content: {
            text: writeFailure
              ? "Update the record, then read the page title."
              : "Read the page title. Do not change notes.",
            source: "client_chat",
          },
        };
        await runtime.ensureConnection({
          entityId: message.entityId,
          roomId: message.roomId,
          worldId: randomUUID(),
          source: "client_chat",
          type: "DM",
        });
        const context: ContextObject = {
          id: "discovery-denial",
          events: [
            {
              id: message.id,
              type: "message",
              source: "user",
              createdAt: 1,
              message: { role: "user", content: message.content.text },
            },
          ],
        };
        let reads = 0;
        const read: Action = {
          name: "READ_PAGE",
          description: "Read the page title without changing records.",
          parameters: [],
          validate: async () => true,
          handler: async () => {
            reads++;
            return {
              success: true,
              transcriptVisibility: "internal",
              modelReplyRequired: true,
              data: { readOnlyOperation: true, title: "Example Domain" },
            };
          },
        };
        const loaded: Action[][] = [];
        const tools = [...CORE_PLANNER_TERMINALS];
        const discovery = createPlannerToolDiscoveryAction(
          [read],
          (actions) => {
            loaded.push(actions);
            tools.push(...buildPlannerToolsFromActions(actions));
          },
        );
        tools.push(...buildPlannerToolsFromActions([discovery]));
        const failedWrite: Action = {
          name: "WRITE_RECORD",
          description: "Update the requested record",
          parameters: [],
          validate: async () => true,
          handler: async () => ({
            success: false,
            error: "The record could not be written.",
          }),
        };
        const actions = [discovery, read, failedWrite];
        const calls: Array<{
          type: string;
          input: Parameters<PlannerRuntime["useModel"]>[1];
        }> = [];
        const plans = [
          {
            text: "",
            toolCalls: [
              {
                id: "describe",
                name: writeFailure ? "WRITE_RECORD" : discoveryName,
                arguments: {
                  ...(writeFailure
                    ? {}
                    : {
                        names: loadSuccess
                          ? ["READ_PAGE"]
                          : ["READ_PAGE", "DENIED"],
                        mode: loadSuccess ? "load" : "describe",
                      }),
                  eliza_turn_scope: "more_work_pending",
                },
              },
            ],
          },
          {
            text: "",
            toolCalls: [
              {
                id: "read",
                name: "READ_PAGE",
                arguments: { eliza_turn_scope: "more_work_pending" },
              },
            ],
          },
          {
            text: "",
            toolCalls: [
              {
                id: "reply",
                name: "REPLY",
                arguments: {
                  text: "The page title is Example Domain.",
                  eliza_turn_scope: "final",
                },
              },
            ],
          },
        ];
        let planIndex = 0;
        let finalEvaluations = 0;
        const plannerRuntime: PlannerRuntime = {
          useModel: async (type, input) => {
            calls.push({ type, input });
            if (type === ModelType.ACTION_PLANNER) {
              const next = plans[planIndex++];
              if (!next) throw new Error("Unexpected extra planner call");
              return next;
            }
            if (type === ModelType.RESPONSE_HANDLER && planIndex < 3) {
              return JSON.stringify({
                thought: "Read and final synthesis remain pending.",
                decision: "CONTINUE",
                success: false,
              });
            }
            if (
              type === ModelType.RESPONSE_HANDLER &&
              ++finalEvaluations === 1
            ) {
              return JSON.stringify({
                thought: "The actual page read supports this answer.",
                decision: "FINISH",
                success: true,
                messageToUser: "The page title is Example Domain.",
              });
            }
            throw new Error(`Unexpected model call ${type}`);
          },
        };
        const result = await runPlannerLoop({
          runtime: plannerRuntime,
          context,
          config: { maxIterations: 6 },
          ...(loadSuccess ? { tools } : {}),
          executeToolCall: (toolCall) =>
            executeV5PlannedToolCall({
              runtime,
              plannerRuntime,
              plannerContext: context,
              toolCall,
              executorCtx: {
                message,
                state: { values: {}, data: {}, text: "" },
                userRoles: ["USER"],
                activeContexts: ["general"],
              },
              executorOptions: { actions },
            }),
        });
        if (loadSuccess) {
          expect(result.trajectory.steps[0].toolCall?.name).toBe(
            "DISCOVER_ACTIONS",
          );
          expect(result.trajectory.steps[0].result?.success).toBe(true);
          expect(loaded).toEqual([[read]]);
          expect(reads).toBe(1);
          expect(result.finalMessage).toBe("The page title is Example Domain.");
          const initial = calls[0].input as { tools?: Array<{ name: string }> };
          expect(
            initial.tools?.some((tool) => tool.name === "DISCOVER_ACTIONS"),
          ).toBe(true);
          expect(
            initial.tools?.some((tool) => tool.name === "DISCOVER_TOOLS"),
          ).toBe(false);
          return;
        }
        expect(result.trajectory.steps[0].result).toMatchObject({
          success: false,
          error: expect.stringContaining(
            writeFailure ? "could not be written" : "not admitted",
          ),
        });
        expect(reads).toBe(1);
        if (writeFailure) {
          expect(result.finalMessage).not.toBe(
            "The page title is Example Domain.",
          );
          expect(result.finalMessage).toMatch(/failed|could not be written/i);
          expect(
            calls.some(({ type }) => type === ModelType.RESPONSE_HANDLER),
          ).toBe(true);
          return;
        }
        expect(result.finalMessage).toBe("The page title is Example Domain.");
        expect(calls.map(({ type }) => type)).toEqual([
          ModelType.ACTION_PLANNER,
          ModelType.ACTION_PLANNER,
          ModelType.ACTION_PLANNER,
        ]);
        expect(
          result.trajectory.steps[0].result?.data?.catalog,
        ).toBeUndefined();
        expect(loaded).toEqual([]);
        const finalInput = JSON.stringify(calls[2].input);
        expect(finalInput).toContain("not admitted");
        expect(finalInput).toContain("Example Domain");
        expect(finalInput).toContain("Do not change notes.");
      } finally {
        await runtime.stop();
        await runtime.close();
      }
    },
  );
});

describe("consecutive discovery limit", () => {
  const SYNTHESIZED = "I could not find a tool for that request.";
  const READ_REPLY = "The page title is Example Domain.";
  const discover = (names: string[], mode = "describe") =>
    ({
      name: "DISCOVER_ACTIONS",
      arguments: { names, mode, eliza_turn_scope: "more_work_pending" },
    }) as const;
  const readPage = {
    name: "READ_PAGE",
    arguments: { eliza_turn_scope: "more_work_pending" },
  } as const;
  const reply = {
    name: "REPLY",
    arguments: { text: READ_REPLY, eliza_turn_scope: "final" },
  } as const;

  // Real discovery and execution; only the planner and evaluator are scripted.
  // A planner call without tools is the forced synthesis.
  async function runScriptedTurn(
    script: ReadonlyArray<{ name: string; arguments: object }>,
    limits?: { maxConsecutiveDiscoveryCalls: number },
  ) {
    const runtime = createSQLiteTestRuntime({
      character: { name: "Discovery limit", bio: "Test" },
      logLevel: "fatal",
    });
    await runtime.initialize();
    try {
      const message: Memory = {
        id: randomUUID(),
        agentId: runtime.agentId,
        entityId: randomUUID(),
        roomId: randomUUID(),
        content: { text: "Read the page title.", source: "client_chat" },
      };
      await runtime.ensureConnection({
        entityId: message.entityId,
        roomId: message.roomId,
        worldId: randomUUID(),
        source: "client_chat",
        type: "DM",
      });
      const context: ContextObject = {
        id: "discovery-limit",
        events: [
          {
            id: message.id,
            type: "message",
            source: "user",
            createdAt: 1,
            message: { role: "user", content: message.content.text },
          },
        ],
      };
      let reads = 0;
      const read: Action = {
        name: "READ_PAGE",
        description: "Read the page title without changing records.",
        parameters: [],
        validate: async () => true,
        handler: async () => {
          reads++;
          return {
            success: true,
            transcriptVisibility: "internal",
            modelReplyRequired: true,
            data: { readOnlyOperation: true, title: "Example Domain" },
          };
        },
      };
      const write: Action = {
        name: "WRITE_RECORD",
        description: "Update the requested record.",
        parameters: [],
        validate: async () => true,
        handler: async () => ({ success: true }),
      };
      const discovery = createPlannerToolDiscoveryAction(
        [read, write],
        () => {},
      );
      const tools = [
        ...CORE_PLANNER_TERMINALS,
        ...buildPlannerToolsFromActions([discovery, read]),
      ];
      let planIndex = 0;
      let syntheses = 0;
      const plannerRuntime: PlannerRuntime = {
        useModel: async (type, input) => {
          const { tools: offered } = input as { tools?: unknown[] };
          if (type === ModelType.ACTION_PLANNER && !offered?.length) {
            syntheses++;
            return JSON.stringify({
              toolCalls: [],
              messageToUser: SYNTHESIZED,
              completed: true,
            });
          }
          if (type === ModelType.ACTION_PLANNER) {
            const next = script[planIndex];
            if (!next) throw new Error("Unexpected extra planner call");
            planIndex++;
            return {
              text: "",
              toolCalls: [{ id: `call-${planIndex}`, ...next }],
            };
          }
          if (type === ModelType.RESPONSE_HANDLER) {
            return JSON.stringify(
              planIndex < script.length
                ? {
                    thought: "More scripted work remains.",
                    decision: "CONTINUE",
                    success: false,
                  }
                : {
                    thought: "The page read supports this answer.",
                    decision: "FINISH",
                    success: true,
                    messageToUser: READ_REPLY,
                  },
            );
          }
          throw new Error(`Unexpected model call ${type}`);
        },
      };
      const result = await runPlannerLoop({
        runtime: plannerRuntime,
        context,
        config: { maxIterations: 12, ...limits },
        tools,
        executeToolCall: (toolCall) =>
          executeV5PlannedToolCall({
            runtime,
            plannerRuntime,
            plannerContext: context,
            toolCall,
            executorCtx: {
              message,
              state: { values: {}, data: {}, text: "" },
              userRoles: ["USER"],
              activeContexts: ["general"],
            },
            executorOptions: { actions: [discovery, read, write] },
          }),
      });
      const executed = [
        ...result.trajectory.archivedSteps,
        ...result.trajectory.steps,
      ].flatMap((step) => (step.toolCall ? [step] : []));
      return { result, executed, planIndex, syntheses, reads };
    } finally {
      await runtime.stop();
      await runtime.close();
    }
  }

  it("answers instead of running a fifth consecutive discovery call", async () => {
    const { result, executed, planIndex, syntheses } = await runScriptedTurn([
      discover(["READ_PAGE"]),
      discover(["WRITE_RECORD"]),
      discover(["UNKNOWN_FAMILY"]),
      discover(["READ_PAGE", "WRITE_RECORD"]),
      discover(["WRITE_RECORD", "READ_PAGE"]),
      reply,
    ]);
    expect(executed.map((step) => step.toolCall?.name)).toEqual([
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
    ]);
    expect(executed[2].result).toMatchObject({
      success: false,
      data: { readOnlyOperation: true },
    });
    // The fifth discovery call was planned and refused before it ran.
    expect(planIndex).toBe(5);
    expect(syntheses).toBe(1);
    expect(result.finalMessage).toBe(SYNTHESIZED);
  });

  it("bounds discovery by its own limit, not the unavailable-tool retries", async () => {
    const { result, executed, planIndex, syntheses } = await runScriptedTurn(
      [
        discover(["READ_PAGE"]),
        discover(["WRITE_RECORD"]),
        discover(["READ_PAGE", "WRITE_RECORD"]),
        reply,
      ],
      { maxConsecutiveDiscoveryCalls: 1 },
    );
    expect(executed.map((step) => step.toolCall?.name)).toEqual([
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
    ]);
    expect(planIndex).toBe(3);
    expect(syntheses).toBe(1);
    expect(result.finalMessage).toBe(SYNTHESIZED);
  });

  it("runs the tool a fourth discovery call loaded", async () => {
    const { result, executed, syntheses, reads } = await runScriptedTurn([
      discover(["READ_PAGE"]),
      discover(["WRITE_RECORD"]),
      discover(["UNKNOWN_FAMILY"]),
      discover(["READ_PAGE"], "load"),
      readPage,
      reply,
    ]);
    expect(executed.map((step) => step.toolCall?.name)).toEqual([
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "READ_PAGE",
    ]);
    expect(reads).toBe(1);
    expect(syntheses).toBe(0);
    expect(result.finalMessage).toBe(READ_REPLY);
  });

  it("leaves describe, load, a domain read and a final reply unaffected", async () => {
    const { result, executed, syntheses, reads } = await runScriptedTurn([
      discover(["READ_PAGE"]),
      discover(["READ_PAGE"], "load"),
      readPage,
      reply,
    ]);
    expect(executed.map((step) => step.toolCall?.name)).toEqual([
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "READ_PAGE",
    ]);
    expect(reads).toBe(1);
    expect(syntheses).toBe(0);
    expect(result.finalMessage).toBe(READ_REPLY);
  });

  it("starts the count again after a domain tool runs", async () => {
    const { result, executed, syntheses, reads } = await runScriptedTurn([
      discover(["READ_PAGE"]),
      discover(["WRITE_RECORD"]),
      discover(["READ_PAGE", "WRITE_RECORD"]),
      readPage,
      discover(["WRITE_RECORD", "READ_PAGE"]),
      discover(["READ_PAGE"], "load"),
      discover(["WRITE_RECORD"], "load"),
      reply,
    ]);
    expect(executed.map((step) => step.toolCall?.name)).toEqual([
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "READ_PAGE",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
      "DISCOVER_ACTIONS",
    ]);
    expect(reads).toBe(1);
    expect(syntheses).toBe(0);
    expect(result.finalMessage).toBe(READ_REPLY);
  });
});
