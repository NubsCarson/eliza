/**
 * Contract for a plugin that keeps owner reminders, todos or alarms outside
 * the trigger tasks, so a trigger lookup miss can say which family holds the
 * name instead of reading as "nothing is set".
 */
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
