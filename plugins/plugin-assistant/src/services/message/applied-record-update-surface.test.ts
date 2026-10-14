/** The update of a record a create applied reaches the planner surface through the message pipeline. */
import { type Action, promoteSubactionsToActions } from "@elizaos/core";
import { ChannelType, type EffectReceipt } from "@elizaos/core/protocol";
import { expect, it } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";

const continueEvaluation = JSON.stringify({
  thought: "The saved record has the wrong time; correct it.",
  decision: "CONTINUE",
  success: false,
  messageToUser: "",
});

function receipt(outcome: "applied" | "preview"): EffectReceipt {
  const base = {
    receiptId: "records.create:dentist",
    operation: "records.create",
    resource: { kind: "record", id: "dentist" },
    artifacts: [],
    idempotency: { key: null, replayed: false },
    observedAt: "2000-01-01T00:00:00.000Z",
  };
  return outcome === "applied"
    ? {
        ...base,
        outcome,
        commit: {
          kind: "durable",
          id: "dentist",
          committedAt: "2000-01-01T00:00:00.000Z",
        },
      }
    : { ...base, outcome };
}

async function plannerSurfaces({
  family,
  operations,
  call,
  intent,
  outcome = "applied",
}: {
  family: string;
  operations: string[];
  call: string;
  intent: string;
  outcome?: "applied" | "preview";
}) {
  const runtime = makeRuntime([
    stage1Response({
      contexts: ["general"],
      candidateActionNames: [family],
      intents: [intent],
    }),
    {
      text: "",
      toolCalls: [
        {
          id: "write",
          name: `${family}_${call.toUpperCase()}`,
          arguments: {
            title: "Call the dentist",
            eliza_turn_scope: "more_work_pending",
          },
        },
      ],
    },
    continueEvaluation,
    {
      text: "",
      toolCalls: [
        {
          id: "reply",
          name: "REPLY",
          arguments: {
            text: "Noted.",
            eliza_turn_scope: "final",
          },
        },
      ],
    },
    JSON.stringify({
      thought: "Done.",
      decision: "FINISH",
      success: true,
      messageToUser: "Noted.",
    }),
  ]);
  const umbrella: Action = {
    name: family,
    description: "Owner records.",
    contexts: ["general"],
    parameters: [
      {
        name: "action",
        description: "Record operation.",
        required: true,
        schema: { type: "string", enum: operations },
      },
      {
        name: "title",
        description: "Record title.",
        required: false,
        schema: { type: "string" },
      },
    ],
    validate: async () => true,
    handler: async () => ({
      success: true,
      text: "Saved the record for 9:00 AM.",
      effectReceipts: [receipt(outcome)],
    }),
  };
  runtime.actions = [...promoteSubactionsToActions(umbrella)];
  await runStage1({
    runtime,
    message: makeMessage({ text: intent, channelType: ChannelType.DM }),
  });
  return useModelCalls(runtime)
    .filter(([type]) => type === "ACTION_PLANNER")
    .map(([, params]) =>
      ((params as { tools?: { name: string }[] }).tools ?? []).map(
        (tool) => tool.name,
      ),
    );
}

const records = {
  family: "RECORDS",
  operations: ["create", "update", "delete"],
  call: "create",
  intent: "add a record to call the dentist tomorrow at 10am",
};

it("offers the update of the record a create applied, after the create", async () => {
  const [first, second] = await plannerSurfaces(records);
  expect(first).toContain("RECORDS_CREATE");
  expect(first).not.toContain("RECORDS_UPDATE");
  expect(second).toContain("RECORDS_UPDATE");
  expect(second).not.toContain("RECORDS_DELETE");
  expect(second.indexOf("RECORDS_CREATE")).toBeGreaterThanOrEqual(0);
  expect(second.indexOf("RECORDS_CREATE")).toBeLessThan(
    second.indexOf("RECORDS_UPDATE"),
  );
});

it("keeps the surface when the write applied nothing", async () => {
  const [first, second] = await plannerSurfaces({
    ...records,
    outcome: "preview",
  });
  expect(second).toEqual(first);
  expect(second).not.toContain("RECORDS_UPDATE");
});

it("keeps the surface when the applied write was not a create", async () => {
  const [first, second] = await plannerSurfaces({
    ...records,
    call: "delete",
    intent: "delete the record to call the dentist",
  });
  expect(first).toContain("RECORDS_DELETE");
  expect(second).toEqual(first);
});

it("offers only the update of the created record, not the family's other updates", async () => {
  const [first, second] = await plannerSurfaces({
    family: "CALENDAR",
    operations: ["create_event", "update_event", "update_preferences"],
    call: "create_event",
    intent: "create an event to call the dentist tomorrow at 10am",
  });
  expect(first).toContain("CALENDAR_CREATE_EVENT");
  expect(second).toContain("CALENDAR_UPDATE_EVENT");
  expect(second).not.toContain("CALENDAR_UPDATE_PREFERENCES");
});

it("offers both the update and the patch of the created record", async () => {
  const [first, second] = await plannerSurfaces({
    family: "NOTES",
    operations: ["create", "update", "patch"],
    call: "create",
    intent: "create a note to call the dentist tomorrow at 10am",
  });
  expect(first).toContain("NOTES_CREATE");
  expect(second).toContain("NOTES_UPDATE");
  expect(second).toContain("NOTES_PATCH");
});
