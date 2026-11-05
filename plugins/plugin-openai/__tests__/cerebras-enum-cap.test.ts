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

  it("names an identical list by its field instead of repeating it", () => {
    const ids = list("h", 171);
    const field = () => ({ type: "array", items: { type: "string", enum: [...ids] } });
    const context = {
      relevantSourceIds: field(),
      constraintSourceIds: field(),
      referentSourceIds: field(),
      pendingIntentSourceIds: field(),
    };
    capCerebrasEnumValues([
      {
        type: "object",
        properties: { completionContext: { type: "object", properties: context } },
      },
    ]);
    const described = Object.values(context).filter((entry) => !("enum" in entry.items));
    expect(described).toHaveLength(2);
    expect(context.relevantSourceIds.items).toMatchObject({
      description: expect.stringMatching(/^One of: "h0", /),
    });
    expect(context.constraintSourceIds.items).toEqual({
      type: "string",
      description: "Same choices as relevantSourceIds.",
    });
    expect(context.referentSourceIds.items.enum).toHaveLength(171);
  });

  it("leaves a request within the budget unchanged", () => {
    const schema = { type: "object", properties: { a: { type: "string", enum: list("a", 500) } } };
    const before = structuredClone(schema);
    capCerebrasEnumValues([schema]);
    expect(schema).toEqual(before);
  });
});
