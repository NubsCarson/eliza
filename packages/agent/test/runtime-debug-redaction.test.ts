/**
 * GET /api/runtime through the real authenticated API server never returns a
 * secret value: character secrets, sensitive character settings, constructor
 * settings and environment credentials are redacted wherever a service keeps a
 * copy, including inside strings the snapshot truncates. Credentials minted at
 * runtime that no configured source holds (a Bearer header, URL userinfo) are
 * masked by the credential-pattern sweep. Non-secret settings stay readable.
 * No inference or external calls.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type IAgentRuntime, Service } from "@elizaos/core";
import { SQLiteDatabaseAdapter } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startApiServer } from "../src/api/server.ts";

const characterSecret = `sk-character-${randomUUID()}`;
const settingsSecret = `settings-token-${randomUUID()}`;
const constructorSecret = `vault-key-${randomUUID()}`;
const envSecret = `env-key-${randomUUID()}`;
const allSecrets = [
  characterSecret,
  settingsSecret,
  constructorSecret,
  envSecret,
];
const mintedToken = `ya29.${randomUUID()}`;
const mintedPassword = `pw-${randomUUID()}`;

/** Keeps client-style copies of every credential, as provider services do. */
class CredentialHolder extends Service {
  static serviceType = "credentialHolder";
  capabilityDescription = "Holds provider credentials like a real client";
  client: Record<string, unknown> = {};
  static async start(runtime: IAgentRuntime) {
    const holder = new CredentialHolder(runtime);
    const apiKey = String(runtime.getSetting("OPENAI_API_KEY"));
    holder.client = {
      apiKey,
      headers: { Authorization: `Bearer ${apiKey}` },
      vaultKey: runtime.getSetting("VAULT_PROVIDER_API_KEY"),
      envKey: process.env.TEST_PROVIDER_API_KEY,
      settingsToken: runtime.getSetting("CUSTOM_SERVICE_TOKEN"),
      lastError: new Error(`401 for key ${apiKey}`),
      longNote: `${"x".repeat(40)}${apiKey}${"y".repeat(200)}`,
      minted: {
        header: `Authorization: Bearer ${mintedToken}`,
        databaseUrl: `postgres://bot:${mintedPassword}@db.internal:5432/eliza`,
      },
    };
    return holder;
  }
  async stop() {}
}

let runtime: AgentRuntime;
let directory: string;
let server: Awaited<ReturnType<typeof startApiServer>>;
const token = randomUUID();

beforeAll(async () => {
  vi.stubEnv("ELIZA_API_TOKEN", token);
  vi.stubEnv("ELIZA_REQUIRE_LOCAL_AUTH", "1");
  vi.stubEnv("TEST_PROVIDER_API_KEY", envSecret);
  directory = await mkdtemp(join(tmpdir(), "runtime-debug-redaction-"));
  vi.stubEnv("ELIZA_STATE_DIR", directory);
  runtime = new AgentRuntime({
    character: {
      name: "Redaction agent",
      bio: [],
      secrets: { OPENAI_API_KEY: characterSecret },
      settings: {
        CUSTOM_SERVICE_TOKEN: settingsSecret,
        MODEL_NAME: "visible-model-name",
      },
    },
    settings: { VAULT_PROVIDER_API_KEY: constructorSecret },
  });
  runtime.registerDatabaseAdapter(
    SQLiteDatabaseAdapter.create(
      join(directory, "agent.sqlite"),
      runtime.agentId,
    ),
  );
  await runtime.registerPlugin({
    name: "credential-holder",
    description: "Service holding credential copies",
    services: [CredentialHolder],
  });
  await runtime.initialize({ skipMigrations: true });
  await runtime.getServiceLoadPromise(CredentialHolder.serviceType);
  server = await startApiServer({
    port: 0,
    runtime,
    skipDeferredStartupWork: true,
  });
}, 120_000);

afterAll(async () => {
  if (server) await server.close();
  if (runtime) await runtime.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 120_000);

async function runtimeSnapshot(query = ""): Promise<string> {
  const response = await fetch(
    `http://127.0.0.1:${server.port}/api/runtime${query}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  expect(response.status).toBe(200);
  return response.text();
}

it("redacts every secret copy and keeps non-secret settings", async () => {
  const holder = runtime.getService<CredentialHolder>(
    CredentialHolder.serviceType,
  );
  expect(holder?.client.vaultKey).toBe(constructorSecret);

  const body = await runtimeSnapshot();
  for (const secret of allSecrets) expect(body).not.toContain(secret);
  expect(body).toContain("Bearer [REDACTED:");
  expect(body).toContain("401 for key [REDACTED:");
  expect(body).toContain("visible-model-name");
  expect(body).toContain("Redaction agent");
});

it("redacts before truncating long strings", async () => {
  const body = await runtimeSnapshot("?maxStringLength=64");
  expect(body).not.toContain(characterSecret.slice(0, 16));
  expect(body).toContain(`${"x".repeat(40)}[REDACTED:`);
});

it("masks runtime-minted credentials absent from every configured source", async () => {
  const body = await runtimeSnapshot();
  expect(body).not.toContain(mintedToken);
  expect(body).not.toContain(mintedPassword);
  expect(body).toContain("postgres://***@db.internal:5432/eliza");
});
