/** History review runs once per room and serves every speaker, so native
 * history reads bind agent and room only. The review journal is committed on
 * one member's turn; another member of the group then reads the full history
 * through READ_CONTEXT: the read is offered, its evidence binds the room's
 * review, and the second HANDLE_RESPONSE selects from it instead of aborting
 * with "Context read authorization changed". Scripted tool calls; no model. */
import {
  ChannelType,
  completionContextSources,
  type UUID,
} from "@elizaos/core";
import { expect, it, vi } from "vitest";
import {
  reviewedHistoryFixture,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.ts";
import { createV5MessageContextObject } from "./context-assembly.ts";

it("answers another member's full history read with the room's one review", async () => {
  const { runtime, message, state } = await reviewedHistoryFixture();
  message.entityId = "00000000-0000-0000-0000-000000000006" as UUID;
  message.content.channelType = ChannelType.GROUP;
  const { sourceSetId } = completionContextSources(
    await createV5MessageContextObject({ runtime, message, state }),
  );
  vi.mocked(runtime.useModel)
    .mockResolvedValueOnce({
      text: "",
      toolCalls: [
        {
          name: "READ_CONTEXT",
          arguments: {
            reads: [{ kind: "history-all", sourceSetId }],
            acknowledgment: "",
          },
        },
      ],
    })
    .mockResolvedValueOnce(
      stage1Response({
        contexts: ["general"],
        replyText: "It was blueberry.",
        extra: {
          completionContext: {
            mode: "relevant_prior_dialogue",
            sourceSetId: "current_request",
            complete: true,
            relevantSourceIds: [2],
            constraintSourceIds: [],
            referentSourceIds: [],
            pendingIntentSourceIds: [],
          },
        },
      }),
    );
  const dispatch = vi.spyOn(runtime.responseHandlerFieldRegistry, "dispatch");
  const result = await runStage1({
    runtime,
    message,
    state,
    stage1DecisionOnly: true,
  });
  expect(result.kind).toBe("decision");
  expect(useModelCalls(runtime)).toHaveLength(2);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0].rawParsed.completionContext).toMatchObject(
    { sourceSetId, relevantSourceIds: ["h2"] },
  );
  const [first, second] = useModelCalls(runtime).map((call) =>
    JSON.stringify(call),
  );
  expect(first).toContain('"name":"READ_CONTEXT"');
  expect(first).not.toContain("blueberry");
  expect(second).toContain("context_read_result");
  expect(second).toContain("blueberry");
});
