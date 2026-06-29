// Step 1 — Schema description.
//
// Turns the zod models (the single source of truth in src/models) into a compact,
// LLM-facing description of what can be queried, augmented with *live* hints read
// from MongoDB: which fields are indexed, and how many documents each collection
// holds. This text is what synthesis (Step 3) puts in front of the model so it can
// write a correct aggregation pipeline — so the schema the LLM sees is derived from
// the same zod definitions the data is stored against, and never drifts from them.

import { z } from "zod";
import { COLLECTIONS, type CollectionName } from "../models/index.js";
import { GithubUser, Label } from "../models/common.js";
import { Review, Comment } from "../models/pull-request.js";
import { getCollection } from "../db.js";

// Shared sub-objects are rendered by name (e.g. `user: User`) instead of being
// inlined everywhere, then defined once in a Types section. Keyed by schema
// reference — the same object the models compose, so matching is exact.
const NAMED: ReadonlyArray<readonly [z.ZodTypeAny, string]> = [
  [GithubUser, "User"],
  [Label, "Label"],
  [Review, "Review"],
  [Comment, "Comment"],
];
const namedOf = (s: z.ZodTypeAny): string | undefined => NAMED.find(([schema]) => schema === s)?.[1];

/** Peels the wrappers that don't change the queryable shape, tracking nullability. */
function unwrap(schema: z.ZodTypeAny): { inner: z.ZodTypeAny; nullable: boolean } {
  let s: any = schema;
  let nullable = false;
  for (;;) {
    const t = s?._def?.typeName;
    if (t === "ZodDefault" || t === "ZodOptional") s = s._def.innerType;
    else if (t === "ZodNullable") (nullable = true), (s = s._def.innerType);
    else break;
  }
  return { inner: s, nullable };
}

/** Compact type string for a single field's schema. Named sub-objects collapse to their name. */
function typeOf(schema: z.ZodTypeAny): string {
  const { inner, nullable } = unwrap(schema);
  const base = namedOf(inner) ?? baseType(inner);
  return nullable ? `${base} | null` : base;
}

function baseType(s: any): string {
  switch (s?._def?.typeName) {
    case "ZodString": {
      const checks: { kind: string }[] = s._def.checks ?? [];
      if (checks.some((c) => c.kind === "datetime")) return "ISODate"; // stored as an ISO-8601 string
      if (checks.some((c) => c.kind === "url")) return "url";
      return "string";
    }
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodEnum":
      return (s._def.values as string[]).map((v) => `"${v}"`).join(" | ");
    case "ZodArray":
      return `${typeOf(s._def.type)}[]`;
    case "ZodObject":
      return inlineObject(s);
    default:
      return "unknown";
  }
}

/** `{ a: T, b: U }` — fields on one line; nested named objects still collapse to their name. */
function inlineObject(s: z.ZodObject<z.ZodRawShape>): string {
  const entries = Object.entries(s.shape).map(([k, v]) => `${k}: ${typeOf(v)}`);
  return `{ ${entries.join(", ")} }`;
}

/** One `  field: type` line per field of a collection's document. */
function renderFields(schema: z.ZodObject<z.ZodRawShape>): string {
  return Object.entries(schema.shape)
    .map(([name, field]) => `  ${name}: ${typeOf(field)}`)
    .join("\n");
}

/** Live index summary for a collection: the indexed key specs (minus the default _id index). */
async function indexHints(name: CollectionName): Promise<string> {
  const indexes = await (await getCollection(name)).listIndexes().toArray();
  const specs = indexes
    .filter((ix) => ix.name !== "_id_")
    .map((ix) => {
      // Text indexes carry their fields in `weights`, not in the (internal) key spec.
      if (ix.weights) return `${Object.keys(ix.weights).join("+")} (text)`;
      const keys = Object.entries(ix.key as Record<string, number>)
        .map(([field, dir]) => (dir === -1 ? `${field} desc` : field))
        .join("+");
      return ix.unique ? `${keys} (unique)` : keys;
    });
  return specs.length ? specs.join(", ") : "(none)";
}

const PREAMBLE = `# Queryable collections (MongoDB aggregation)

Every document has a \`repo\` field ("owner/name") — scope queries to one repo.
Timestamps are ISO-8601 strings (ISODate); compare and sort them lexicographically.
Array fields (labels, reviews, comments, assignees, requested_reviewers) are embedded:
use \`$size\` for counts (e.g. an empty array is \`{ field: { $size: 0 } }\`) and
\`$elemMatch\` to match an element. The \`users\` collection is a name→login directory,
not queryable here.`;

/**
 * Build the full schema description shown to the model: a per-collection field
 * listing with live index + document-count hints, followed by the shared Types.
 * Reads index metadata and counts from MongoDB, so the hints reflect the actual DB.
 */
export async function describeSchema(): Promise<string> {
  const names = Object.keys(COLLECTIONS) as CollectionName[];

  const collections = await Promise.all(
    names.map(async (name) => {
      const [count, hints] = await Promise.all([
        (await getCollection(name)).estimatedDocumentCount(),
        indexHints(name),
      ]);
      const fields = renderFields(COLLECTIONS[name] as z.ZodObject<z.ZodRawShape>);
      return `## ${name} — ${count} docs\nIndexed (prefer filtering/sorting on these): ${hints}\n${fields}`;
    }),
  );

  const types = [
    ["User", GithubUser],
    ["Label", Label],
    ["Review", Review],
    ["Comment", Comment],
  ]
    .map(([label, schema]) => `${label}: ${inlineObject(schema as z.ZodObject<z.ZodRawShape>)}`)
    .join("\n");

  return [PREAMBLE, ...collections, `## Types\n${types}`].join("\n\n");
}

// `bun src/engine/describe.ts` prints the description — handy for seeing exactly
// what the model will be told it can query.
if (import.meta.main) {
  const { closeDb } = await import("../db.js");
  console.log(await describeSchema());
  await closeDb();
}
