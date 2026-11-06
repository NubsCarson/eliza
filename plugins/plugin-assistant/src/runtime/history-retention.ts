/** Source-bound history retention. A review classifies complete originals;
 * foreground callers keep all originals when the saved prefix no longer matches.
 * Persistence belongs to the existing incremental evaluator journal. */

import type { ContextObject } from "@elizaos/core";
import {
  collectCompletionContextSources,
  ElizaError,
  hashStableJson,
  logger,
} from "@elizaos/core";

/** Complete recent sources always supplied to the foreground. */
export const HISTORY_CONTINUITY_SOURCE_COUNT = 10;
/** Earlier originals one turn carries inline or loads in one full read, in
 * characters (about 10k tokens). */
export const HISTORY_TURN_CHAR_BUDGET = 40_000;

export type HistoryRetentionScope = {
  agentId: string;
  roomId: string;
};
type Source = ReturnType<typeof collectCompletionContextSources>[number];
export type HistoryRetentionCheckpoint = {
  version: 1;
  scopeHash: string;
  reviewedCount: number;
  prefixHash: string;
  retainedEventIds: string[];
  /** Original-source relationships survive deferral and are bound by prefixHash. */
  dependencyEventGroups?: string[][];
};
export type HistoryRetentionReview = {
  sourceSetId: string;
  complete: boolean;
  retainSourceIds: string[];
  deferSourceIds: string[];
  uncertainSourceIds: string[];
  dependencyGroups: string[][];
};
export type HistoryRetentionPrepared = {
  scope: HistoryRetentionScope;
  previous: HistoryRetentionCheckpoint | null;
  expectedStoredHash: string;
  evidenceId: string;
  prefix: Source[];
  candidates: Source[];
  linkedSourceGroups: string[][];
  sourceSetId: string;
};

const hash = /^[0-9a-f]{64}$/;
function requireValue(value: unknown, message: string): asserts value {
  if (!value)
    throw new ElizaError(message, {
      code: "HISTORY_RETENTION_INVALID_REVIEW",
      severity: "ephemeral",
    });
}
function scopeHash(scope: HistoryRetentionScope): string {
  requireValue(
    typeof scope?.agentId === "string" &&
      scope.agentId.length > 0 &&
      typeof scope.roomId === "string" &&
      scope.roomId.length > 0,
    "Invalid scope",
  );
  return hashStableJson({ agentId: scope.agentId, roomId: scope.roomId });
}
function sourcePrefixHash(
  scope: HistoryRetentionScope,
  sources: Source[],
): string {
  // Turn IDs change on every request; only original source identities/bytes and
  // the room scope bind this reusable prefix. hN positions remain bound.
  return hashStableJson({ scopeHash: scopeHash(scope), sources });
}
function stringIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((v) => typeof v === "string" && v.length > 0) &&
    new Set(value).size === value.length
  );
}
export function validateHistoryRetention(
  context: ContextObject,
  scope: HistoryRetentionScope,
  raw: unknown,
): HistoryRetentionCheckpoint | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cp = raw as HistoryRetentionCheckpoint;
  if (
    Object.keys(cp)
      .filter((key) => key !== "dependencyEventGroups")
      .sort()
      .join(",") !==
    "prefixHash,retainedEventIds,reviewedCount,scopeHash,version"
  )
    return null;
  if (
    cp.version !== 1 ||
    cp.scopeHash !== scopeHash(scope) ||
    !Number.isSafeInteger(cp.reviewedCount) ||
    cp.reviewedCount < 0 ||
    !hash.test(cp.prefixHash) ||
    !stringIds(cp.retainedEventIds)
  )
    return null;
  if (context.metadata?.roomId !== scope.roomId) return null;
  const sources = collectCompletionContextSources(context);
  // The selector deliberately returns no IDs for duplicate/ambiguous dialogue.
  // An empty saved prefix must not turn that failure into an empty projection.
  if (
    sources.length === 0 &&
    context.events.some((event) => event.source === "prior-dialogue")
  )
    return null;
  if (sources.length < cp.reviewedCount) return null;
  const prefix = sources.slice(0, cp.reviewedCount);
  if (sourcePrefixHash(scope, prefix) !== cp.prefixHash) return null;
  const ids = new Set(prefix.map((s) => s.event.id));
  if (cp.retainedEventIds.some((id) => !ids.has(id))) return null;
  if (
    cp.dependencyEventGroups !== undefined &&
    (!Array.isArray(cp.dependencyEventGroups) ||
      cp.dependencyEventGroups.some(
        (group) =>
          !stringIds(group) ||
          group.length < 2 ||
          group.some((id) => !ids.has(id)),
      ))
  )
    return null;
  return structuredClone(cp);
}

/** Shared source relationships form connected groups, independent of retention. */
export function linkedSourceNeighbors(
  groups: readonly string[][],
): Map<string, Set<string>> {
  const neighbors = new Map<string, Set<string>>();
  for (const group of groups) {
    const first = group[0];
    for (const id of group.slice(1)) {
      if (!neighbors.has(first)) neighbors.set(first, new Set());
      if (!neighbors.has(id)) neighbors.set(id, new Set());
      neighbors.get(first)?.add(id);
      neighbors.get(id)?.add(first);
    }
  }
  return neighbors;
}

/** Preserve complete connected originals without inferring links from prose. */
export function includeLinkedSources(
  retained: Set<string>,
  groups: readonly string[][],
): void {
  const neighbors = linkedSourceNeighbors(groups);
  const pending = [...retained];
  while (pending.length) {
    const id = pending.pop();
    if (id === undefined) break;
    for (const linked of neighbors.get(id) ?? []) {
      if (retained.has(linked)) continue;
      retained.add(linked);
      pending.push(linked);
    }
  }
}

/** The caller supplies the end of its complete ordered evidence page; this is
 * not a source cap. Every later original stays pending for review and inline
 * within the turn's history budget. */
export function prepareHistoryRetention(
  context: ContextObject,
  scope: HistoryRetentionScope,
  stored: unknown,
  evidenceId: string,
  reviewEnd: number,
  linkedEventGroups: readonly string[][] = [],
): HistoryRetentionPrepared {
  requireValue(
    context.metadata?.roomId === scope.roomId && evidenceId.length > 0,
    "Wrong room or missing evidence",
  );
  const sources = collectCompletionContextSources(context);
  requireValue(
    Number.isSafeInteger(reviewEnd) &&
      reviewEnd >= 0 &&
      reviewEnd <= sources.length,
    "Invalid complete evidence boundary",
  );
  const previous = validateHistoryRetention(context, scope, stored);
  requireValue(
    !previous || reviewEnd >= previous.reviewedCount,
    "Evidence cannot move backward",
  );
  const prefix = structuredClone(sources.slice(0, reviewEnd));
  const retained = new Set(previous?.retainedEventIds ?? []);
  const byEvent = new Map(prefix.map((source) => [source.event.id, source.id]));
  requireValue(
    linkedEventGroups.every((group) => stringIds(group) && group.length > 1),
    "Invalid linked originals",
  );
  const allLinkedSourceGroups = [
    ...linkedEventGroups,
    ...(previous?.dependencyEventGroups ?? []),
  ]
    .filter((group) => group.every((id) => byEvent.has(id)))
    .map((group) => group.map((id) => byEvent.get(id) as string));
  const candidateIds = new Set(
    prefix
      .filter(
        (source, i) =>
          !previous ||
          i >= previous.reviewedCount ||
          retained.has(source.event.id),
      )
      .map((source) => source.id),
  );
  // A linked reply may have been deferred by an older reviewer. Supply its
  // complete original again before asking for a new classification.
  includeLinkedSources(candidateIds, allLinkedSourceGroups);
  const linkedSourceGroups = allLinkedSourceGroups.filter((group) =>
    group.some((id) => candidateIds.has(id)),
  );
  const candidates = prefix.filter((source) => candidateIds.has(source.id));
  const expectedStoredHash = hashStableJson(stored ?? null);
  const sourceSetId = hashStableJson({
    scopeHash: scopeHash(scope),
    evidenceId,
    expectedStoredHash,
    prefixHash: sourcePrefixHash(scope, prefix),
    candidates,
    linkedSourceGroups,
  });
  return {
    scope: structuredClone(scope),
    previous,
    expectedStoredHash,
    evidenceId,
    prefix,
    candidates,
    linkedSourceGroups,
    sourceSetId,
  };
}

/** Model classification must account for every supplied candidate exactly once.
 * This validates accounting and binding, not the model's semantic judgment. */
export function applyHistoryRetentionReview(
  prepared: HistoryRetentionPrepared,
  output: HistoryRetentionReview,
): HistoryRetentionCheckpoint {
  requireValue(
    output &&
      output.complete === true &&
      output.sourceSetId === prepared.sourceSetId,
    "Incomplete or stale review",
  );
  const arrays = [
    output.retainSourceIds,
    output.deferSourceIds,
    output.uncertainSourceIds,
  ];
  requireValue(arrays.every(stringIds), "Invalid classification arrays");
  const supplied = new Map(prepared.candidates.map((s) => [s.id, s]));
  const classified = arrays.flat();
  const classifiedSet = new Set(classified);
  requireValue(
    classifiedSet.size === classified.length &&
      classified.every((id) => supplied.has(id)),
    "Duplicate or unknown source classification",
  );
  // Omission is uncertainty, never permission to hide an original. Keep it
  // visible and supply it again in the next review, including linked sources.
  const omitted = [...supplied.keys()].filter((id) => !classifiedSet.has(id));
  const turnChars = (ids: Iterable<string>) => {
    let chars = 0;
    for (const id of ids)
      chars += supplied.get(id)?.event.segment.content.length ?? 0;
    return chars;
  };
  // Tolerating omission as uncertainty needs a judgment to keep: something
  // classified, and the unjudged originals still fit one turn.
  requireValue(
    supplied.size === 0 ||
      (classified.length > 0 && turnChars(omitted) <= HISTORY_TURN_CHAR_BUDGET),
    "Complete review left its candidates unclassified",
  );
  // A review of new sources whose candidates (new and re-supplied retained)
  // exceed one turn selected nothing unless it defers something; committing it
  // would carry all of them into every later review (the render stays within
  // the turn budget). The resolver carry-forward has no new sources.
  requireValue(
    prepared.prefix.length === (prepared.previous?.reviewedCount ?? 0) ||
      output.deferSourceIds.length > 0 ||
      turnChars(supplied.keys()) <= HISTORY_TURN_CHAR_BUDGET,
    "Review kept more than one turn carries without deferring any",
  );
  const retained = new Set([
    ...output.retainSourceIds,
    ...output.uncertainSourceIds,
    ...omitted,
  ]);
  requireValue(
    Array.isArray(output.dependencyGroups) &&
      output.dependencyGroups.every(
        (g) =>
          stringIds(g) && g.length > 0 && g.every((id) => supplied.has(id)),
      ),
    "Invalid dependency group",
  );
  // A declared dependency takes precedence over a conflicting deferral. Keep
  // the whole group visible; never resolve the contradiction by dropping it.
  for (const group of output.dependencyGroups)
    for (const id of group) retained.add(id);
  includeLinkedSources(retained, prepared.linkedSourceGroups);
  const retainedChars = turnChars(retained);
  if (retainedChars > HISTORY_TURN_CHAR_BUDGET)
    logger.warn(
      {
        src: "history-retention",
        roomId: prepared.scope.roomId,
        retained: retained.size,
        retainedChars,
      },
      "Review retained more originals than one turn carries; only those that fit render inline until a later review defers some",
    );
  const dependencyEventGroups = [
    ...new Map(
      [
        ...(prepared.previous?.dependencyEventGroups ?? []),
        ...output.dependencyGroups
          .filter((group) => group.length > 1)
          .map((group) =>
            group.map((id) => {
              const source = supplied.get(id);
              requireValue(source, "Unknown dependency source");
              return source.event.id;
            }),
          ),
      ].map((group) => {
        const ordered = [...group].sort();
        return [JSON.stringify(ordered), ordered] as const;
      }),
    ).values(),
  ];
  const cp: HistoryRetentionCheckpoint = {
    version: 1,
    ...(dependencyEventGroups.length ? { dependencyEventGroups } : {}),
    scopeHash: scopeHash(prepared.scope),
    reviewedCount: prepared.prefix.length,
    prefixHash: sourcePrefixHash(prepared.scope, prepared.prefix),
    retainedEventIds: prepared.prefix
      .filter((s) => retained.has(s.id))
      .map((s) => s.event.id),
  };
  return cp;
}

export function visibleHistoryEventIds(
  context: ContextObject,
  scope: HistoryRetentionScope,
  stored: unknown,
): Set<string> | null {
  const cp = validateHistoryRetention(context, scope, stored);
  if (!cp) return null; // full original rendering
  const sources = collectCompletionContextSources(context);
  let start = sources.length - 1;
  while (
    start > 0 &&
    sources[start].event.segment.label === "prior_message:agent"
  )
    start--;
  while (
    start > 0 &&
    sources[start - 1].event.segment.label === "prior_message:user"
  )
    start--;
  // Keep conversational continuity even when the background reviewer has
  // deferred ordinary recent exchanges. This floor is always inline, outside
  // the turn budget below.
  start = Math.min(
    start,
    Math.max(0, sources.length - HISTORY_CONTINUITY_SOURCE_COUNT),
  );
  const result = new Set(sources.slice(start).map((s) => s.event.id));
  // Earlier originals share one turn's budget, newest first (live 2026-11-05:
  // a 1,100-message backlog put 125k characters before every model call).
  // Retained ones come first, so a large unreviewed backlog cannot push out a
  // standing constraint. The rest stay readable through history:hN,
  // history:search, a full read and the history_not_shown notice.
  const retained = new Set(cp.retainedEventIds);
  let earlierChars = 0;
  /** Shows the original when it fits the budget left. */
  const admit = (source: Source) => {
    const chars = earlierChars + source.event.segment.content.length;
    if (chars > HISTORY_TURN_CHAR_BUDGET) return false;
    earlierChars = chars;
    result.add(source.event.id);
    return true;
  };
  // A retained original that does not fit is skipped, so one large original
  // cannot hide older standing constraints. Unreviewed originals stay one
  // contiguous newest run.
  for (const source of sources
    .slice(0, Math.min(start, cp.reviewedCount))
    .reverse())
    if (retained.has(source.event.id)) admit(source);
  for (const source of sources.slice(cp.reviewedCount, start).reverse())
    if (!admit(source)) break;
  includeLinkedSources(result, cp.dependencyEventGroups ?? []);
  return result;
}
