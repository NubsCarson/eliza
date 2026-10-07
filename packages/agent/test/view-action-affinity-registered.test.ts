/**
 * Proves the Active View planner block only recommends registered actions.
 * View relatedActions are platform-neutral (the Health view names the
 * Darwin-only OWNER_SCREENTIME), so the block must not tell the planner to
 * prefer an action the host did not register.
 */
import type { Action, IAgentRuntime } from "@elizaos/core";
import { expect, it } from "vitest";
import { registerPluginViews } from "../src/api/views-registry.ts";
import { renderActiveViewContextBlock } from "../src/runtime/view-action-affinity.ts";

async function healthViewRuntime(actionNames: string[]) {
  const runtime = {
    agentId: "66666666-6666-4666-8666-666666666666",
    actions: actionNames.map((name) => ({ name }) as Action),
  } as unknown as IAgentRuntime;
  await registerPluginViews(runtime, {
    name: "health-fixture",
    description: "Plugin declaring a health view",
    views: [
      {
        id: "health",
        label: "Health",
        path: "/health",
        relatedActions: ["OWNER_HEALTH", "OWNER_SCREENTIME"],
      },
    ],
  });
  return renderActiveViewContextBlock(runtime, {
    viewId: "health",
    viewLabel: "Health",
    viewType: "gui",
    viewPath: "/health",
  });
}

it("lists only registered related actions as preferred", async () => {
  const block = await healthViewRuntime(["owner_health"]);
  const preferred = block
    .split("\n")
    .find((line) => line.startsWith("Actions most relevant"));
  expect(preferred).toContain("OWNER_HEALTH");
  expect(preferred).not.toContain("OWNER_SCREENTIME");
});

it("omits the preference line when no related action is registered", async () => {
  const block = await healthViewRuntime([]);
  expect(block).toContain("# Active View");
  expect(block).not.toContain("Actions most relevant");
  expect(block).not.toContain("OWNER_SCREENTIME");
});
