/** The database capture queue and the file recorder read one trajectory write delay. */
import { expect, it } from "vitest";
import { resolveTrajectoryWriteDelayMs } from "../src/runtime/trajectory-gate";

it("waits five seconds when the setting is unset or blank", () => {
	expect(resolveTrajectoryWriteDelayMs({})).toBe(5_000);
	expect(
		resolveTrajectoryWriteDelayMs({ ELIZA_TRAJECTORY_WRITE_DELAY_MS: "  " }),
	).toBe(5_000);
});

it("takes zero as write-at-once and any positive wait as given", () => {
	expect(
		resolveTrajectoryWriteDelayMs({ ELIZA_TRAJECTORY_WRITE_DELAY_MS: "0" }),
	).toBe(0);
	expect(
		resolveTrajectoryWriteDelayMs({ ELIZA_TRAJECTORY_WRITE_DELAY_MS: " 20 " }),
	).toBe(20);
});

it("keeps the default for a negative or non-numeric setting", () => {
	expect(
		resolveTrajectoryWriteDelayMs({ ELIZA_TRAJECTORY_WRITE_DELAY_MS: "-1" }),
	).toBe(5_000);
	expect(
		resolveTrajectoryWriteDelayMs({ ELIZA_TRAJECTORY_WRITE_DELAY_MS: "soon" }),
	).toBe(5_000);
});
