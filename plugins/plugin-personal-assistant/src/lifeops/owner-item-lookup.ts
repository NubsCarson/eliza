/**
 * Answers a trigger or todo lookup miss with the owner's active items of the
 * same name and the family that manages each, so the planner can switch from
 * TRIGGER or TODO to OWNER_REMINDERS/OWNER_TODOS/OWNER_ALARMS in the same turn.
 */
import {
  type IAgentRuntime,
  OWNER_ITEM_LOOKUP_SERVICE,
  type OwnerItemLookup,
  type OwnerItemMatch,
  Service,
} from "@elizaos/core";
import { resolveOwnerDefinitionSurface } from "./definition-owner-surface.js";
import { LifeOpsRepository } from "./repository.js";
import { normalizeTitle } from "./title-match.js";

export class OwnerItemLookupService extends Service implements OwnerItemLookup {
  static override serviceType = OWNER_ITEM_LOOKUP_SERVICE;
  capabilityDescription =
    "Finds the owner's active reminders, todos, alarms and routines by title.";

  static override async start(
    runtime: IAgentRuntime,
  ): Promise<OwnerItemLookupService> {
    return new OwnerItemLookupService(runtime);
  }

  override async stop(): Promise<void> {}

  async findActiveOwnerItems(
    ownerEntityId: string,
    name: string,
  ): Promise<OwnerItemMatch[]> {
    const wanted = normalizeTitle(name);
    if (!wanted) return [];
    const definitions = await new LifeOpsRepository(
      this.runtime,
    ).listActiveDefinitions(this.runtime.agentId, {
      domain: "user_lifeops",
      subjectType: "owner",
      subjectId: ownerEntityId,
    });
    return definitions.flatMap((definition) => {
      const family = resolveOwnerDefinitionSurface(definition);
      const title = normalizeTitle(definition.title);
      return family &&
        title &&
        (title.includes(wanted) || wanted.includes(title))
        ? [{ family, title: definition.title }]
        : [];
    });
  }
}
