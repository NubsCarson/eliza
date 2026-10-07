/**
 * Trigger type surface for the package: re-exports the canonical trigger config
 * and request/summary types from core and shared, and defines the persisted
 * task-metadata shape (`TriggerTaskMetadata`) plus the normalized draft shape
 * (`NormalizedTriggerDraft`) used when building a trigger from user input.
 */
import type { TriggerConfig, TriggerRunRecord } from "@elizaos/core";

export {
  type CreateTriggerRequest,
  type PromptTriggerConfig,
  TRIGGER_SCHEMA_VERSION,
  type TriggerConfig,
  type TriggerHealthSnapshot,
  type TriggerKind,
  type TriggerLastStatus,
  type TriggerRunRecord,
  type TriggerSummary,
  type TriggerTaskMetadata as TriggerTaskMetadataBase,
  type TriggerType,
  type TriggerWakeMode,
  type UpdateTriggerRequest,
  type WorkflowTriggerConfig,
} from "@elizaos/core";

export interface TriggerTaskMetadata {
  updatedAt?: number;
  updateInterval?: number;
  blocking?: boolean;
  trigger?: TriggerConfig;
  triggerRuns?: TriggerRunRecord[];
  idempotencyKey?: string;
  [key: string]:
    | string
    | number
    | boolean
    | string[]
    | number[]
    | Record<string, string | number | boolean>
    | undefined
    | TriggerConfig
    | TriggerRunRecord[];
}

/**
 * Registered by a plugin that keeps owner reminders, todos or alarms outside
 * the trigger tasks, so a trigger lookup miss can say which family holds the
 * name instead of reading as "nothing is set". plugin-todos reads the same
 * service type for a TODO miss without depending on this package.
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

export interface NormalizedTriggerDraft {
  displayName: string;
  instructions: string;
  triggerType: import("@elizaos/core").TriggerType;
  wakeMode: import("@elizaos/core").TriggerWakeMode;
  enabled: boolean;
  createdBy: string;
  notifyOnOutcome?: boolean;
  timezone?: string;
  intervalMs?: number;
  scheduledAtIso?: string;
  cronExpression?: string;
  eventKind?: string;
  eventFilter?: Record<string, unknown>;
  maxRuns?: number;
  kind: import("@elizaos/core").TriggerKind;
  // Present only for `kind === "workflow"`. `buildTriggerConfig` produces the
  // strict `TriggerConfig` union member for the draft's kind.
  workflowId?: string;
  workflowName?: string;
}
