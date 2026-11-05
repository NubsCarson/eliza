import { describe, expect, it } from "vitest";
import { capCerebrasEnumValues } from "../utils/schema-compat";

const list = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);

describe("Cerebras request enum budget", () => {
  it("turns the longest lists into description text until the request fits", () => {
    const zones = { type: "string", description: "IANA zone.", enum: list("zone", 400) };
    const actions = { type: "string", enum: list("action", 300) };
    const mode = { type: "string", enum: ["list", "create"] };
    const schemas = [
      { type: "object", properties: { timeZone: zones, mode } },
      { type: "object", properties: { names: { type: "array", items: actions } } },
    ];
    capCerebrasEnumValues(schemas);
    expect(zones).not.toHaveProperty("enum");
    expect(zones.description).toBe(
      `IANA zone. One of: ${list("zone", 400)
        .map((value) => JSON.stringify(value))
        .join(", ")}.`
    );
    expect(actions.enum).toHaveLength(300);
    expect(mode.enum).toEqual(["list", "create"]);
  });

  it("leaves a request within the budget unchanged", () => {
    const schema = { type: "object", properties: { a: { type: "string", enum: list("a", 500) } } };
    const before = structuredClone(schema);
    capCerebrasEnumValues([schema]);
    expect(schema).toEqual(before);
  });
});
