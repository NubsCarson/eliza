/**
 * Proves view registration resolves a plugin's package directory only when
 * the plugin declares views. Internal plugin objects such as "trajectories"
 * have no package directory and no views, so probing for one used to log a
 * misleading "Could not resolve package directory" warning at every boot.
 * A plugin that does declare views must still surface that warning.
 */
import { type IAgentRuntime, logger } from "@elizaos/core";
import { afterEach, expect, it, vi } from "vitest";
import { listViews, registerPluginViews } from "../src/api/views-registry.ts";

const UNRESOLVED_DIR_WARNING = "Could not resolve package directory";

afterEach(() => {
  vi.restoreAllMocks();
});

function runtime(): IAgentRuntime {
  return { agentId: "55555555-5555-4555-8555-555555555555" } as IAgentRuntime;
}

it("registers a plugin without views without probing for its package directory", async () => {
  const warn = vi.spyOn(logger, "warn");
  const agent = runtime();

  await registerPluginViews(agent, {
    name: "trajectories",
    description: "Internal plugin object without views",
  });

  expect(warn).not.toHaveBeenCalledWith(
    expect.objectContaining({ src: "ViewRegistry" }),
    expect.stringContaining(UNRESOLVED_DIR_WARNING),
  );
  expect(listViews(agent, { includeAllKinds: true })).toEqual([]);
});

it("still warns when a plugin with views has no resolvable package directory", async () => {
  const warn = vi.spyOn(logger, "warn");
  const agent = runtime();

  await registerPluginViews(agent, {
    name: "no-such-view-owner",
    description: "Plugin declaring a view",
    views: [{ id: "orphan", label: "Orphan", path: "/orphan" }],
  });

  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      src: "ViewRegistry",
      pluginName: "no-such-view-owner",
    }),
    expect.stringContaining(UNRESOLVED_DIR_WARNING),
  );
  expect(listViews(agent, { includeAllKinds: true })).toEqual([
    expect.objectContaining({ id: "orphan", available: false }),
  ]);
});
