/**
 * Action-registry checks for the agent host. Core keys its action registry by
 * exact name, so these checks match names the same way. The host registers a
 * fallback action only when no loaded plugin owns that name, without
 * weakening core's warning policy for unrelated plugins that claim the same
 * action name.
 */
import type { Action, IAgentRuntime } from "@elizaos/core";

type ActionRegistryRuntime = Pick<IAgentRuntime, "actions" | "registerAction">;

export function findRuntimeAction(
  runtime: Pick<IAgentRuntime, "actions">,
  name: string,
): Action | undefined {
  return runtime.actions.find((action) => action.name === name);
}

/** Register a host fallback action only when no loaded plugin already owns it. */
export function registerFallbackActionIfAbsent(
  runtime: ActionRegistryRuntime,
  action: Action,
): boolean {
  if (findRuntimeAction(runtime, action.name)) return false;
  runtime.registerAction(action);
  return true;
}
