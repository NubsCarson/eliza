/** Runtime model-capability probes for attachment processing. */

import { ModelType } from "../types/model.js";
import type { IAgentRuntime } from "../types/runtime.js";
import { parseBooleanValue } from "../utils/boolean.js";

/** True when an IMAGE_DESCRIPTION handler is registered and `DISABLE_IMAGE_DESCRIPTION` is not set. */
export function isImageDescriptionEnabled(runtime: IAgentRuntime): boolean {
	return (
		parseBooleanValue(runtime.getSetting("DISABLE_IMAGE_DESCRIPTION")) !==
			true &&
		typeof runtime.getModel(ModelType.IMAGE_DESCRIPTION) === "function"
	);
}

/** True when a TRANSCRIPTION handler is registered. */
export function isTranscriptionAvailable(runtime: IAgentRuntime): boolean {
	return typeof runtime.getModel(ModelType.TRANSCRIPTION) === "function";
}
