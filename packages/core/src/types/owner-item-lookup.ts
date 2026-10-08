/**
 * Contract for a plugin that keeps owner reminders, todos or alarms outside
 * the trigger tasks and the todo store, so a lookup miss in either can say
 * which family holds the name instead of reading as "nothing is set".
 */
import type { IAgentRuntime } from "./runtime.js";
import type { Service } from "./service.js";

export const OWNER_ITEM_LOOKUP_SERVICE = "owner_item_lookup";

export interface OwnerItemMatch {
	/** The action family that manages the item, e.g. OWNER_REMINDERS. */
	family: string;
	title: string;
}

export interface OwnerItemLookup {
	/** Active items owned by `ownerEntityId` whose title contains, or is contained in, `name`. */
	findActiveOwnerItems(
		ownerEntityId: string,
		name: string,
	): Promise<OwnerItemMatch[]>;
}

export function getOwnerItemLookupService(
	runtime: IAgentRuntime,
): OwnerItemLookup | undefined {
	return (
		runtime.getService<Service & OwnerItemLookup>(OWNER_ITEM_LOOKUP_SERVICE) ??
		undefined
	);
}

/**
 * The owner's active items named `name`; none when no family is registered.
 * The lookup only enriches a miss, so its own failure is reported and leaves
 * the miss as it was.
 */
export async function findActiveOwnerItems(
	runtime: IAgentRuntime,
	ownerEntityId: string,
	name: string,
): Promise<OwnerItemMatch[]> {
	const lookup = getOwnerItemLookupService(runtime);
	if (!lookup) return [];
	try {
		return await lookup.findActiveOwnerItems(ownerEntityId, name);
	} catch (error) {
		runtime.reportError("OwnerItemLookup", error, { diagnosticOnly: true });
		return [];
	}
}
