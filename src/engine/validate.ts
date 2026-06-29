// Step 4 — Validation.
//
// A synthesized pipeline is model output: it might use a stage we don't allow, an
// operator that runs arbitrary JS ($where/$function) or writes data ($out/$merge),
// or a field that doesn't exist. validatePlan() rejects such plans *before* they
// touch MongoDB and returns human-readable problems — which Step 5 feeds back to
// the model so it can self-correct.

import { COLLECTIONS, type CollectionName } from "../models/index.js";
import type { QueryPlan } from "./run.js";

/** Pipeline stages the engine permits. Read-only shaping only — no $out/$merge/$lookup. */
const STAGE_WHITELIST = new Set([
  "$match", "$project", "$group", "$sort", "$limit", "$skip", "$count", "$unwind", "$addFields", "$set",
]);

/** Operators the engine permits anywhere in a stage body. Everything else is rejected. */
const OPERATOR_WHITELIST = new Set([
  // comparison / element
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists", "$type",
  // logical
  "$and", "$or", "$nor", "$not",
  // evaluation / array query
  "$regex", "$options", "$mod", "$expr", "$all", "$elemMatch", "$size",
  // accumulators
  "$sum", "$avg", "$min", "$max", "$count", "$first", "$last", "$push", "$addToSet",
  // conditional / misc expression
  "$cond", "$ifNull", "$switch", "$literal",
  // arithmetic
  "$add", "$subtract", "$multiply", "$divide", "$abs", "$ceil", "$floor", "$round",
  // string
  "$concat", "$toLower", "$toUpper", "$substr", "$substrCP", "$strLenCP", "$split", "$trim",
  // date
  "$year", "$month", "$dayOfMonth", "$hour", "$minute", "$week", "$dateToString", "$dateFromString", "$dateTrunc", "$dateDiff",
  // array expressions
  "$filter", "$map", "$arrayElemAt", "$slice", "$concatArrays", "$reverseArray", "$indexOfArray", "$isArray", "$reduce", "$range",
  // type conversion
  "$toString", "$toInt", "$toLong", "$toDouble", "$toBool", "$toDate", "$convert", "$dateToParts",
  // full-text search (Step 6)
  "$text", "$search", "$language", "$caseSensitive", "$diacriticSensitive", "$meta",
]);

// Free-text fields are reserved for full-text search (Step 6); filtering/regex on
// them here is blocked so topic questions are steered to the right mechanism later.
const BLOCKED_FIELDS = new Set(["body", "comments.body", "reviews.body"]);

/** Stages that reshape the document, after which fields no longer match the source schema. */
const RESHAPING = new Set(["$group", "$project", "$addFields", "$set", "$unwind", "$count", "$bucket"]);

/** Unwraps zod modifiers that don't change the queryable shape. */
function unwrap(s: any): any {
  for (;;) {
    const t = s?._def?.typeName;
    if (t === "ZodDefault" || t === "ZodOptional" || t === "ZodNullable") s = s._def.innerType;
    else return s;
  }
}

/** Every dotted field path the collection's documents can have (descends objects and array elements). */
function collectPaths(schema: any, prefix: string, out: Set<string>): void {
  const s = unwrap(schema);
  const t = s?._def?.typeName;
  if (t === "ZodObject") {
    for (const [key, value] of Object.entries(s.shape)) {
      const path = prefix ? `${prefix}.${key}` : key;
      out.add(path);
      collectPaths(value, path, out);
    }
  } else if (t === "ZodArray") {
    collectPaths(s._def.type, prefix, out); // Mongo dot-notation reaches into array elements
  }
}

const pathCache = new Map<CollectionName, Set<string>>();
function knownPaths(name: CollectionName): Set<string> {
  let paths = pathCache.get(name);
  if (!paths) {
    paths = new Set<string>(["_id"]);
    collectPaths(COLLECTIONS[name], "", paths);
    pathCache.set(name, paths);
  }
  return paths;
}

/** Collects every `$operator` key used anywhere within a value. */
function collectOperators(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((v) => collectOperators(v, out));
  } else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (key.startsWith("$")) out.add(key);
      collectOperators(v, out);
    }
  }
}

/** Collects field paths referenced by a $match expression, tracking $elemMatch/logical context. */
function collectMatchFields(match: unknown, prefix: string, out: Set<string>): void {
  if (!match || typeof match !== "object" || Array.isArray(match)) return;
  for (const [key, value] of Object.entries(match)) {
    if (key === "$and" || key === "$or" || key === "$nor") {
      if (Array.isArray(value)) value.forEach((sub) => collectMatchFields(sub, prefix, out));
    } else if (key === "$not") {
      collectMatchFields(value, prefix, out);
    } else if (key === "$expr") {
      collectFieldRefs(value, out);
    } else if (!key.startsWith("$")) {
      const path = prefix ? `${prefix}.${key}` : key;
      out.add(path);
      if (value && typeof value === "object" && !Array.isArray(value) && "$elemMatch" in (value as object)) {
        collectMatchFields((value as Record<string, unknown>).$elemMatch, path, out);
      }
    }
  }
}

/** Collects `"$field"` references (e.g. in $expr or $group._id), ignoring `$$` variables. */
function collectFieldRefs(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (value.startsWith("$") && !value.startsWith("$$")) out.add(value.slice(1));
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectFieldRefs(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => collectFieldRefs(v, out));
  }
}

/**
 * Validates a synthesized plan against the stage/operator whitelists and the
 * collection schema. Returns a list of problems (empty = valid). Field checks run
 * only while the pipeline still operates on the source documents — once a stage
 * reshapes them, later field names are computed and can't be checked against the schema.
 */
export function validatePlan(plan: QueryPlan): string[] {
  const errors: string[] = [];
  const name = plan.collection as CollectionName;
  const known = knownPaths(name);
  let sourceShape = true;

  for (const stage of plan.pipeline) {
    const keys = Object.keys(stage);
    if (keys.length !== 1) {
      errors.push(`Each stage must be a single { $operator: ... } object; got keys ${JSON.stringify(keys)}.`);
      continue;
    }
    const stageName = keys[0] as string;
    const body = (stage as Record<string, unknown>)[stageName];

    if (!STAGE_WHITELIST.has(stageName)) {
      errors.push(`Stage "${stageName}" is not allowed. Allowed stages: ${[...STAGE_WHITELIST].join(", ")}.`);
    }

    const ops = new Set<string>();
    collectOperators(body, ops);
    for (const op of ops) {
      if (!OPERATOR_WHITELIST.has(op)) errors.push(`Operator "${op}" is not allowed.`);
    }

    if (sourceShape && stageName === "$match") {
      const fields = new Set<string>();
      collectMatchFields(body, "", fields);
      for (const field of fields) {
        if (BLOCKED_FIELDS.has(field)) {
          errors.push(`Field "${field}" is free text and can't be filtered here (full-text search comes later).`);
        } else if (!known.has(field)) {
          errors.push(`Unknown field "${field}" on ${name}.`);
        }
      }
    } else if (sourceShape && stageName === "$sort") {
      for (const [field, dir] of Object.entries(body as Record<string, unknown>)) {
        // Skip computed sort keys like { $meta: "textScore" }; only check plain field sorts.
        if (typeof dir === "object") continue;
        if (!known.has(field)) errors.push(`Unknown sort field "${field}" on ${name}.`);
      }
    }

    if (RESHAPING.has(stageName)) sourceShape = false;
  }

  return [...new Set(errors)];
}
