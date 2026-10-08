/**
 * A first-run owner poke anchored to `owner_local` fires on the owner's wall
 * clock: without an owner timezone fact, the scheduler's owner facts resolve
 * that anchor through the configured zone.
 */

import type { UUID } from "@elizaos/core";
import { expect, it } from "vitest";
import { createRuntimeScheduledTaskRunner } from "../src/lifeops/scheduled-task/runtime-wiring.ts";
import { createMinimalRuntimeStub } from "./first-run-helpers.ts";

it("resolves the owner's zone from the configured one when no timezone fact exists", async () => {
  const runtime = createMinimalRuntimeStub({
    agentId: "00000000-0000-4000-8000-0000000000a1" as UUID,
    getSetting: (key: string) =>
      key === "TIMEZONE" ? "Europe/Berlin" : undefined,
  });

  const facts = await createRuntimeScheduledTaskRunner({
    runtime,
    agentId: runtime.agentId,
  }).resolveOwnerFacts();

  expect(facts.timezone).toBe("Europe/Berlin");
});
