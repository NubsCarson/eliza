/** System notices name the running agent, never the framework. */
import { expect, it } from "vitest";
import { ensureAgentVoice } from "../src/security/voice-gate";
import type { IAgentRuntime } from "../src/types/runtime";
import { systemNoticeText } from "../src/types/system-notice";

// Live memory 7c5e85f0 (room 0d4ae72e): the owner of "remilio nubilio" was
// told "Eliza needs attention. Check the connected host's diagnostics...".
it("names the character in every notice and keeps the recovery step", () => {
	for (const notice of [
		"runtime-error",
		"model-unavailable",
		"model-and-runtime-error",
	] as const) {
		const text = systemNoticeText(notice, "remilio nubilio");
		expect(text).toContain("remilio nubilio");
		expect(text).not.toContain("Eliza");
	}
	expect(systemNoticeText("runtime-error", "remilio nubilio")).toContain(
		"Check the connected host's diagnostics",
	);
});

it("delivers a system notice under the runtime's character name", async () => {
	const runtime = {
		agentId: "00000000-0000-4000-8000-000000000001",
		character: { name: "remilio nubilio", bio: [] },
	} as unknown as IAgentRuntime;
	const delivered = await ensureAgentVoice(
		runtime,
		{ text: "stored text", systemNotice: "runtime-error" },
		{ source: "escalation" },
	);
	expect(delivered.text).toBe(
		systemNoticeText("runtime-error", "remilio nubilio"),
	);
	expect(delivered.text).not.toContain("Eliza");
});
