// The query engine's public interface. The UX (server, chat agent, frontend) is
// written against this and never changes — each workshop step fills in the
// internals so runQuery() starts returning real results instead of NotImplemented.

import { getCollection } from "../db.js";
import { type CollectionName } from "../models/index.js";
import { resolveNames } from "./resolver.js";
import { synthesizeLoop } from "./synthesize.js";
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
 * outcome: resolve any referenced people to logins (Step 2), then loop — synthesize
 * a pipeline (Step 3), validate it (Step 4), execute it — feeding any validation or
 * runtime error back to the model so it self-corrects (Step 5), until a plan
 * succeeds or we run out of attempts.
 *
 * Never throws — every failure becomes an Outcome, because the API layer doesn't
 * catch. Exhausting the attempts yields MaxAttemptsExceeded with the errors seen.
 */
const DEFAULT_MAX_ATTEMPTS = 3;

export async function runQuery(query: string, opts: RunOptions = {}): Promise<Outcome> {
  // 1. Identity resolution — a referenced person we can't place is a hard stop.
  const resolutions = await resolveNames(opts.names ?? []);
  const unresolved = resolutions.filter((r) => r.logins.length === 0);
  if (unresolved.length > 0) {
    const who = unresolved.map((r) => `"${r.term}"`).join(", ");
    return { type: "ResolutionFailed", reason: `Couldn't find a GitHub user matching ${who}.`, attempts: 0 };
  }

  // 2. Synthesize → validate → execute, self-correcting on failure.
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const loop = synthesizeLoop(query, resolutions, maxAttempts);
  const errors: string[] = [];
  let lastPlan: QueryPlan | undefined;
  let attempts = 0;

  try {
    let next = await loop.next();
    while (!next.done) {
      attempts++;
      const item = next.value;

      // The model didn't return a usable plan — feed the parse problem back.
      if ("error" in item) {
        errors.push(item.error);
        next = await loop.next(`Your emit_query input couldn't be parsed: ${item.error}. Return a "collection" and a JSON array "pipeline".`);
        continue;
      }

      const plan = item.plan;
      lastPlan = plan;
      opts.onPlan?.(plan, attempts);

      // Validate before touching MongoDB; rejections go back as feedback.
      const problems = validatePlan(plan);
      if (problems.length > 0) {
        errors.push(...problems);
        next = await loop.next(`The pipeline was rejected:\n- ${problems.join("\n- ")}\nFix these and resend the corrected pipeline.`);
        continue;
      }

      // Execute. A runtime error is also fed back so the model can repair it.
      try {
        const col = await getCollection(plan.collection as CollectionName);
        const rows = (await col.aggregate(plan.pipeline).toArray()).slice(0, ROW_CAP);
        await loop.return(); // success — close the synthesis conversation
        return rows.length > 0
          ? { type: "Success", rows, plan, attempts }
          : { type: "NoResults", plan, attempts };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(message);
        next = await loop.next(`Executing the pipeline failed: ${message}. Fix the pipeline and resend.`);
      }
    }
  } catch (err) {
    // Synthesis itself failed (e.g. the model produced no tool call).
    return { type: "ResolutionFailed", reason: err instanceof Error ? err.message : String(err), attempts: Math.max(attempts, 1) };
  }

  // Ran out of attempts without a working plan.
  if (!lastPlan) {
    return { type: "ResolutionFailed", reason: errors[errors.length - 1] ?? "No query was produced.", attempts };
  }
  return { type: "MaxAttemptsExceeded", errors, plan: lastPlan, attempts };
}
