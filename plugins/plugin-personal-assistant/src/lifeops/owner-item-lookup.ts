/**
 * Answers a trigger or todo lookup miss with the owner's active items of the
 * same name and the family that manages each, so the planner can switch from
 * TRIGGER or TODO to OWNER_REMINDERS/OWNER_TODOS/OWNER_ALARMS in the same turn.
 */
import {
  OWNER_ITEM_LOOKUP_SERVICE,
  type OwnerItemLookup,
  type OwnerItemMatch,
} from "@elizaos/agent";
import { type IAgentRuntime, Service } from "@elizaos/core";
import { resolveOwnerDefinitionSurface } from "./definition-owner-surface.js";
import { LifeOpsRepository } from "./repository.js";

function normalizeTitle(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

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
    const query = normalizeTitle(name);
    if (!query) return [];
    const definitions = await new LifeOpsRepository(
      this.runtime,
    ).listActiveDefinitions(this.runtime.agentId, {
      domain: "user_lifeops",
      subjectType: "owner",
      subjectId: ownerEntityId,
    });
    return definitions.flatMap((definition) => {
      const title = normalizeTitle(definition.title);
      const family = resolveOwnerDefinitionSurface(definition);
      return family && title && (title.includes(query) || query.includes(title))
        ? [{ family, title: definition.title }]
        : [];
    });
  }
}
