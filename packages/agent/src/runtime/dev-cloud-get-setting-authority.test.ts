/** Covers how the launcher dev Cloud overlay owns every Cloud key in runtime.getSetting. */
import { randomUUID } from "node:crypto";
import { AgentRuntime, type UUID } from "@elizaos/core";
import { expect, it } from "vitest";
import { createDevCloudRuntimeSettingsAuthorityOverlay } from "../config/dev-cloud-env-authority";
import { installRuntimeMethodBindings } from "./eliza";

function runtimeWithSettings(settings: Record<string, string>): AgentRuntime {
  return new AgentRuntime({
    agentId: randomUUID() as UUID,
    character: { name: "Overlay", bio: [], settings },
    logLevel: "fatal",
  });
}

it("pins every Cloud key to the overlay, blank when it does not carry one", () => {
  const runtime = runtimeWithSettings({
    ELIZAOS_CLOUD_BASE_URL: "https://stale.example/api/v1",
    ELIZAOS_CLOUD_API_KEY: "stale-key",
    ELIZAOS_CLOUD_IMAGE_DESCRIPTION_MODEL: "vision-model",
    AGENT_PREFERENCE: "kept",
  });
  installRuntimeMethodBindings(runtime, {
    ELIZAOS_CLOUD_BASE_URL: "https://launch.example/api/v1",
    ELIZAOS_CLOUD_API_KEY: "",
    ELIZAOS_CLOUD_USE_INFERENCE: "false",
  });

  expect(runtime.getSetting("ELIZAOS_CLOUD_BASE_URL")).toBe(
    "https://launch.example/api/v1",
  );
  expect(runtime.getSetting("ELIZAOS_CLOUD_API_KEY")).toBe("");
  expect(runtime.getSetting("ELIZAOS_CLOUD_USE_INFERENCE")).toBe(false);
  expect(runtime.getSetting("ELIZAOS_CLOUD_IMAGE_DESCRIPTION_MODEL")).toBe("");
  expect(runtime.getSetting("ELIZAOS_CLOUD_APPLICATION_SLOT")).toBe("");
  expect(runtime.getSetting("AGENT_PREFERENCE")).toBe("kept");
});

it("pins Cloud delegation keys the launch env leaves unset to blank", () => {
  const runtime = runtimeWithSettings({
    ELIZA_CLOUD_DELEGATION_API_URL: "https://persisted.example/api",
    ELIZA_CLOUD_DELEGATION_CLIENT_SECRET: "persisted-secret",
  });
  installRuntimeMethodBindings(
    runtime,
    createDevCloudRuntimeSettingsAuthorityOverlay({
      ELIZA_DEV_SOURCE: "1",
      ELIZA_DEV_CLOUD_ENV_AUTHORITY: "offline",
    }),
  );

  expect(runtime.getSetting("ELIZA_CLOUD_DELEGATION_API_URL")).toBe("");
  expect(runtime.getSetting("ELIZA_CLOUD_DELEGATION_CLIENT_SECRET")).toBe("");
});
