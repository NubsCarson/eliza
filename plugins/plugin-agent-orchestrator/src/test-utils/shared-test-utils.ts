/**
 * Helpers shared by suites that drive services rather than the TASKS action.
 */

/** Yield to the event loop `turns` times so chained async handlers settle. */
export async function flushEventLoop(turns: number): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** A captured image tool output far larger than any excerpt bound. */
export function oversizedImageToolOutput(): string {
  return `[{"type":"content","content":{"type":"image","data":"${"iVBORw0KGgo".repeat(52_000)}","mimeType":"image/png"}}]`;
}
