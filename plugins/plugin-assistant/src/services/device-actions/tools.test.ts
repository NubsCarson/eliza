import { expect, it } from "vitest";
import { deviceActionTools } from "./tools.ts";

it("registers each declared device tool once, including the Photos filter", () => {
  const names = deviceActionTools.map((action) => action.name);
  expect(names).toEqual(
    expect.arrayContaining(["DEVICE_NOTES_RECORD", "DEVICE_PHOTOS_FILTER"]),
  );
  expect(new Set(names).size).toBe(names.length);
});
