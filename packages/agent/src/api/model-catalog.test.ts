/** Every coding default names an entry in its backend's static coding catalog. */
import { expect, it } from "vitest";
import { buildModelCatalog, CODING_MODEL_DEFAULTS } from "./model-catalog.ts";

const CATALOG_PROVIDER: Record<string, string> = {
  codex: "codex",
  claude: "claude-coding",
};

it("lists every coding default in its backend's catalog", () => {
  const { providers } = buildModelCatalog({ env: {}, readFile: () => "" });
  for (const [backend, id] of Object.entries(CODING_MODEL_DEFAULTS)) {
    expect(
      providers[CATALOG_PROVIDER[backend]]?.map((entry) => entry.id),
    ).toContain(id);
  }
});
