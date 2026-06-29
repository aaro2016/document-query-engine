// The query engine's public interface. The UX (server, chat agent, frontend) is
// written against this and never changes — each workshop step fills in the
// internals so runQuery() starts returning real results instead of NotImplemented.

import { getCollection } from "../db.js";
import { type CollectionName } from "../models/index.js";
import { resolveNames } from "./resolver.js";
import { synthesize } from "./synthesize.js";
import { validatePlan } from "./validate.js";

/** A synthesized query plan: which collection to run against, and the aggregation pipeline. */
export interface QueryPlan {
  collection: string;
  pipeline: Record<string, unknown>[];
}

/** The result of running a natural-language query through the engine. */
export type Outcome =
  | { type: "Success"; rows: Record<string, unknown>[]; plan: QueryPlan; attempts: number }
  | { type: "NoResults"; plan: QueryPlan; attempts: number }
  | { type: "MaxAttemptsExceeded"; errors: string[]; plan: QueryPlan; attempts: number }
  | { type: "ResolutionFailed"; reason: string; attempts: number }
  | { type: "NotImplemented"; message: string };

export interface RunOptions {
  /** Person names the caller (the chat agent) extracted, to resolve to logins. */
  names?: string[];
  /** Max synthesis attempts (initial + retries). */
  maxAttempts?: number;
  /** Called with each generated plan — used to show synthesis live. */
  onPlan?: (plan: QueryPlan, attempt: number) => void;
}

/** Safety cap on rows returned, in case a synthesized pipeline forgets its own $limit. */
const ROW_CAP = 200;

/**
 * Turn a natural-language question into a MongoDB query, run it, and return the
 * outcome: resolve any referenced people to logins (Step 2), synthesize an
 * aggregation pipeline (Step 3), validate it (Step 4), execute it, and report
 * Success/NoResults.
 *
 * Never throws — every failure becomes an Outcome, because the API layer doesn't
 * catch. A self-correcting retry loop arrives in Step 5; for now synthesis is
 * single-shot, so a rejected or failing pipeline surfaces as MaxAttemptsExceeded.
 */
export async function runQuery(query: string, opts: RunOptions = {}): Promise<Outcome> {
  // 1. Identity resolution — a referenced person we can't place is a hard stop.
  const resolutions = await resolveNames(opts.names ?? []);
  const unresolved = resolutions.filter((r) => r.logins.length === 0);
  if (unresolved.length > 0) {
    const who = unresolved.map((r) => `"${r.term}"`).join(", ");
    return { type: "ResolutionFailed", reason: `Couldn't find a GitHub user matching ${who}.`, attempts: 0 };
  }

  // 2. Synthesis — ask the model for a pipeline. A non-answer is a resolution failure.
  let plan: QueryPlan;
  try {
    plan = await synthesize(query, resolutions);
  } catch (err) {
    return { type: "ResolutionFailed", reason: err instanceof Error ? err.message : String(err), attempts: 1 };
  }
  opts.onPlan?.(plan, 1);

  // 3. Validate the plan against the whitelists + schema before it touches MongoDB.
  const problems = validatePlan(plan);
  if (problems.length > 0) {
    return { type: "MaxAttemptsExceeded", errors: problems, plan, attempts: 1 };
  }

  // 4. Execute against MongoDB.
  try {
    const col = await getCollection(plan.collection as CollectionName);
    const rows = (await col.aggregate(plan.pipeline).toArray()).slice(0, ROW_CAP);
    return rows.length > 0
      ? { type: "Success", rows, plan, attempts: 1 }
      : { type: "NoResults", plan, attempts: 1 };
  } catch (err) {
    return { type: "MaxAttemptsExceeded", errors: [err instanceof Error ? err.message : String(err)], plan, attempts: 1 };
  }
}
