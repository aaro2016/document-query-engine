// Step 3 — Synthesis.
//
// The heart of the engine: turn a natural-language question into a MongoDB
// aggregation pipeline. We show the model the live schema (Step 1) plus any
// resolved people (Step 2), and force it to emit a structured plan via a tool
// call — never free text we'd have to parse out of prose. The plan is lightly
// shape-checked here (right collection, array pipeline); deep validation and a
// retry loop come in Steps 4 and 5.

import { describeSchema } from "./describe.js";
import type { NameResolution } from "./resolver.js";
import { COLLECTIONS, type CollectionName } from "../models/index.js";
import { getCollection } from "../db.js";
import { forceTool, MODELS, userMessage, toolResultMessage, type ToolSpec, type LlmMessage } from "../llm/provider.js";
import type { QueryPlan } from "./run.js";

/** The single tool the model must call to return a query plan. */
const emitQueryTool: ToolSpec = {
  name: "emit_query",
  description: "Emit the MongoDB aggregation pipeline that answers the question.",
  schema: {
    type: "object",
    properties: {
      collection: {
        type: "string",
        enum: Object.keys(COLLECTIONS),
        description: "Which collection to run against.",
      },
      pipeline: {
        type: "array",
        items: { type: "object", additionalProperties: true },
        description:
          'A MongoDB aggregation pipeline as a JSON array of stage objects, e.g. [{"$match": {...}}, {"$sort": {...}}]. ' +
          "Return it as an actual array value (not a string), with every property name double-quoted.",
      },
    },
    required: ["collection", "pipeline"],
  },
};

const GUIDELINES = `Guidelines:
- Pick the collection the question is about: pull_requests and issues are separate.
- Match the repository you are given as the first stage: { $match: { repo: "<repo>" } }.
- Timestamps are ISO-8601 strings — compare and sort them as strings (e.g. created_at >= "2026-06-01"). For "recent" / "last N days", use the boundary date you are given.
- Embedded arrays: "no reviews" -> { reviews: { $size: 0 } }; "has label X" -> { labels: { $elemMatch: { name: "X" } } }; count elements with $size.
- Filter people on user.login (or assignees.login, requested_reviewers.login, reviews.user.login). When a person is referenced, use the resolved GitHub login(s) you are given; for several logins use $in.
- For topic/keyword questions (what a PR/issue is ABOUT), use full-text search over title+body: put { $text: { $search: "terms" } } in the FIRST $match stage, alongside repo (e.g. { $match: { repo: "<repo>", $text: { $search: "memory leak" } } }). Rank by relevance with { $sort: { score: { $meta: "textScore" } } } and include score: { $meta: "textScore" } in $project. Don't regex over body.
- For lists, $project a concise set that INCLUDES number, title, state, user.login and html_url (needed to cite results), $sort by the relevant date descending, and $limit 50. Never return full body or comments arrays.
- For counts or breakdowns, use $group (e.g. { _id: "$state", count: { $sum: 1 } }).
- Use only the fields shown in the schema, and answer only by calling emit_query.`;

/** Builds the system prompt: role + the live schema + the rules for writing a pipeline. */
export async function buildSystemPrompt(): Promise<string> {
  const schema = await describeSchema();
  return `You convert a natural-language question about a GitHub repository's pull requests and issues into ONE MongoDB aggregation pipeline, returned via the emit_query tool.

${schema}

${GUIDELINES}`;
}

/** The repos present in the data, so the model filters with a real value (not a guess). */
async function availableRepos(): Promise<string[]> {
  const perCollection = await Promise.all(
    (Object.keys(COLLECTIONS) as CollectionName[]).map(async (n) => (await getCollection(n)).distinct("repo") as Promise<string[]>),
  );
  return [...new Set(perCollection.flat())];
}

/** Renders resolved people as a hint block the model can map into user.login filters. */
function resolutionHint(resolutions: NameResolution[]): string {
  const resolved = resolutions.filter((r) => r.logins.length > 0);
  if (!resolved.length) return "";
  const lines = resolved.map((r) => {
    const ambiguous = r.logins.length > 1 ? "  (ambiguous — match any with $in)" : "";
    return `- "${r.term}" -> ${r.logins.join(", ")}${ambiguous}`;
  });
  return `\n\nResolved people (use these GitHub logins in user.login filters):\n${lines.join("\n")}`;
}

/**
 * Coerce a possibly-stringified tool argument into a value. Smaller models often
 * return a nested array/object param as a string — sometimes valid JSON, sometimes
 * JS-literal notation with unquoted keys (`{ $match: {...} }`). Try JSON first, then
 * a light normalization (quote bare keys, single→double quotes) before giving up.
 * This is a Step-3 convenience; Step 5's retry loop is the real correctness net.
 */
function maybeParse(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    /* fall through to lenient parse */
  }
  try {
    const normalized = v
      .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g, '$1"$2":') // quote bare object keys
      .replace(/'((?:[^'\\]|\\.)*)'/g, '"$1"'); // single- → double-quoted strings
    return JSON.parse(normalized);
  } catch {
    return v;
  }
}

/** Light shape check — turns the model's tool input into a typed QueryPlan or throws. */
function parsePlan(input: unknown): QueryPlan {
  const plan = maybeParse(input) as { collection?: unknown; pipeline?: unknown };
  if (typeof plan?.collection !== "string" || !(plan.collection in COLLECTIONS)) {
    throw new Error(`Synthesis returned an unknown collection: ${JSON.stringify(plan?.collection)}`);
  }
  const pipeline = maybeParse(plan.pipeline);
  if (!Array.isArray(pipeline) || pipeline.some((s) => typeof s !== "object" || s === null)) {
    throw new Error(`Synthesis pipeline was not an array of stage objects (got ${typeof pipeline}): ${JSON.stringify(pipeline).slice(0, 200)}`);
  }
  return { collection: plan.collection, pipeline: pipeline as Record<string, unknown>[] };
}

/** The first user turn: repo/date context, the question, and any resolved people. */
function initialUserText(query: string, resolutions: NameResolution[], repos: string[], today: string): string {
  const context = `Repository: ${repos.join(", ") || "(none ingested)"}\nToday: ${today}`;
  return `${context}\n\nQuestion: ${query}${resolutionHint(resolutions)}`;
}

/** One synthesis attempt: a parsed plan, or the reason this attempt couldn't produce one. */
export type Attempt = { plan: QueryPlan } | { error: string };

/**
 * A self-correcting synthesis conversation. Yields one Attempt per model call; the
 * caller validates/executes the plan and, if it isn't good, resumes the generator
 * with feedback text (`gen.next(errorMessage)`) — which is fed back to the model as
 * a tool error so it can fix the pipeline. Resume with `undefined` (or stop
 * iterating) once satisfied. Stops after maxAttempts model calls.
 */
export async function* synthesizeLoop(
  query: string,
  resolutions: NameResolution[],
  maxAttempts: number,
): AsyncGenerator<Attempt, void, string | undefined> {
  const [system, repos] = await Promise.all([buildSystemPrompt(), availableRepos()]);
  const today = new Date().toISOString().slice(0, 10);
  const messages: LlmMessage[] = [userMessage(initialUserText(query, resolutions, repos, today))];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await forceTool({ system, messages, tool: emitQueryTool, model: MODELS.synth });

    let item: Attempt;
    try {
      item = { plan: parsePlan(result.input) };
    } catch (err) {
      item = { error: err instanceof Error ? err.message : String(err) };
    }

    const feedback = yield item;
    if (feedback === undefined) return; // caller is satisfied — end the conversation

    // Feed the failure back as a tool error so the next attempt self-corrects.
    messages.push(...result.assistant, toolResultMessage(result.toolCallId, feedback, true));
  }
}

/**
 * Synthesize a single query plan (no retries). Convenience over synthesizeLoop for
 * one-shot callers/inspection; runQuery uses the loop directly.
 */
export async function synthesize(query: string, resolutions: NameResolution[] = []): Promise<QueryPlan> {
  const { value, done } = await synthesizeLoop(query, resolutions, 1).next();
  if (done || !value) throw new Error("Synthesis produced no plan.");
  if ("error" in value) throw new Error(value.error);
  return value.plan;
}
