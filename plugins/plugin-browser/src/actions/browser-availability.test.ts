/**
 * BROWSER exposure follows target availability: the planner and tool search
 * only see the browser family when some target can open or navigate a page.
 */

import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { promoteSubactionsToActions } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_SERVICE_TYPE,
  BrowserService,
  type BrowserTarget,
} from "../browser-service.js";
import { NativeSocketBrowserTarget } from "../native-socket-target.js";
import { browserAction } from "./browser.js";

const family = promoteSubactionsToActions(browserAction);
const navigate = family.find((action) => action.name === "BROWSER_NAVIGATE");
const snapshot = family.find((action) => action.name === "BROWSER_SNAPSHOT");

function runtimeWith(service: BrowserService | null): IAgentRuntime {
  return {
    getService: (type: string) =>
      type === BROWSER_SERVICE_TYPE ? service : null,
  } as unknown as IAgentRuntime;
}

function message(metadata?: Record<string, unknown>): Memory {
  return {
    content: { text: "check github for the newest release", metadata },
  } as Memory;
}

async function exposed(
  action: Action | undefined,
  runtime: IAgentRuntime,
  memory: Memory = message(),
): Promise<boolean> {
  if (!action?.validate) throw new Error("expected a validated action");
  return Boolean(await action.validate(runtime, memory, undefined));
}

function target(
  id: string,
  options: {
    available: boolean;
    supports?: readonly string[];
  },
): BrowserTarget & { available: ReturnType<typeof vi.fn> } {
  const supported = options.supports;
  return {
    id,
    name: id,
    description: id,
    available: vi.fn(async () => options.available),
    ...(supported
      ? {
          supports: (command: { subaction: string }) =>
            supported.includes(command.subaction),
        }
      : {}),
    execute: async (command) => ({
      mode: "desktop",
      subaction: command.subaction,
    }),
  };
}

/** The live VPS registry: unbridged workspace and an unconnected device Chromium. */
function headlessService(): BrowserService {
  const service = new BrowserService();
  service.registerTarget(target("workspace", { available: false }));
  service.registerTarget(new NativeSocketBrowserTarget(() => {}));
  return service;
}

describe("BROWSER exposure follows target availability", () => {
  it("is not offered when no registered target can navigate", async () => {
    const runtime = runtimeWith(headlessService());
    expect(await exposed(browserAction, runtime)).toBe(false);
    expect(await exposed(navigate, runtime)).toBe(false);
    expect(await exposed(snapshot, runtime)).toBe(false);
  });

  it("is offered when the desktop workspace bridge is available", async () => {
    const service = new BrowserService();
    service.registerTarget(target("workspace", { available: true }));
    service.registerTarget(new NativeSocketBrowserTarget(() => {}));
    const runtime = runtimeWith(service);
    expect(await exposed(browserAction, runtime)).toBe(true);
    expect(await exposed(navigate, runtime)).toBe(true);
  });

  it("is offered for a connected device that can navigate, not for one that cannot", async () => {
    const navigating = headlessService();
    navigating.registerTarget(
      target("device:phone:profile", {
        available: true,
        supports: ["open", "navigate", "snapshot"],
      }),
    );
    expect(await exposed(browserAction, runtimeWith(navigating))).toBe(true);

    const readOnly = headlessService();
    readOnly.registerTarget(
      target("device:phone:profile", {
        available: true,
        supports: ["snapshot"],
      }),
    );
    expect(await exposed(browserAction, runtimeWith(readOnly))).toBe(false);
  });

  it("is offered to the requesting native Browser client without a server target", async () => {
    const runtime = runtimeWith(headlessService());
    expect(
      await exposed(
        browserAction,
        runtime,
        message({ uiBrowserSurface: "native" }),
      ),
    ).toBe(true);
  });

  it("keeps the direct workspace path when no browser service is running", async () => {
    expect(await exposed(browserAction, runtimeWith(null))).toBe(true);
  });

  it("shares one availability probe across the family and re-probes after registry changes", async () => {
    const service = new BrowserService();
    const workspace = target("workspace", { available: false });
    service.registerTarget(workspace);
    const runtime = runtimeWith(service);
    for (const action of [browserAction, navigate, snapshot]) {
      expect(await exposed(action, runtime)).toBe(false);
    }
    // One probe: `open`, then `navigate`, each asking the single target once.
    expect(workspace.available).toHaveBeenCalledTimes(2);

    service.registerTarget(target("stagehand", { available: true }));
    expect(await exposed(browserAction, runtime)).toBe(true);
    expect(await exposed(navigate, runtime)).toBe(true);
    expect(workspace.available).toHaveBeenCalledTimes(3);
  });
});
