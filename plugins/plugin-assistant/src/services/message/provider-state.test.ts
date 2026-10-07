/** Stage-1 state composition reuses the sender role the turn resolved at ingress. */

import type { IAgentRuntime, Memory, UUID } from "@elizaos/core";
import { runWithTrajectoryContext } from "@elizaos/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStage1SenderRole } from "./addressing.js";
import { composeResponseState } from "./provider-state.ts";

vi.mock("./addressing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./addressing.js")>()),
  resolveStage1SenderRole: vi.fn(async () => "USER"),
}));

const message = {
  id: "00000000-0000-4000-8000-000000000011" as UUID,
  entityId: "00000000-0000-4000-8000-000000000012" as UUID,
  roomId: "00000000-0000-4000-8000-000000000013" as UUID,
  content: { text: "hi" },
} as Memory;

function runtimeWithGatedProvider() {
  const composeState = vi.fn(async (_message: Memory, names?: string[]) => ({
    values: {},
    data: {},
    text: (names ?? []).join(","),
  }));
  const runtime = {
    providers: [
      { name: "ENTITIES", roleGate: { minRole: "OWNER" }, get: vi.fn() },
    ],
    composeState,
  } as unknown as IAgentRuntime;
  return { runtime, composeState };
}

describe("composeResponseState sender role", () => {
  beforeEach(() => {
    vi.mocked(resolveStage1SenderRole).mockClear();
  });

  it("gates providers on the role the turn already resolved for this message", async () => {
    const { runtime } = runtimeWithGatedProvider();
    const state = await runWithTrajectoryContext(
      { messageId: message.id, userRole: "OWNER" },
      () => composeResponseState(runtime, message),
    );
    expect(resolveStage1SenderRole).not.toHaveBeenCalled();
    expect(state.text.split(",")).toContain("ENTITIES");
  });

  it("looks the role up again for a fresh compose or another message", async () => {
    const { runtime } = runtimeWithGatedProvider();
    const fresh = await runWithTrajectoryContext(
      { messageId: message.id, userRole: "OWNER" },
      () => composeResponseState(runtime, message, true),
    );
    const other = await runWithTrajectoryContext(
      {
        messageId: "00000000-0000-4000-8000-000000000099",
        userRole: "OWNER",
      },
      () => composeResponseState(runtime, message),
    );
    expect(resolveStage1SenderRole).toHaveBeenCalledTimes(2);
    expect(fresh.text.split(",")).not.toContain("ENTITIES");
    expect(other.text.split(",")).not.toContain("ENTITIES");
  });
});
