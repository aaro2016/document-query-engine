// Step 2 — Identity resolution.
//
// The chat agent pulls a person out of a question ("PRs by rashin", "my open
// issues") and hands the engine a loose term. Before synthesis can write a
// `user.login` filter it needs the actual GitHub login(s). This module maps each
// term to logins using the `users` directory (login -> display name) captured at
// ingestion, plus the configured caller for first-person references.
//
// A term may resolve to several logins (two people share a first name) or none
// (a name nobody in this repo goes by). We return all candidates and how we found
// them; the caller (Step 3) decides what to do with an ambiguous or empty result.

import { config } from "../config.js";
import { getUsersCollection } from "../db.js";

/** First-person references that mean "the configured caller". */
const CALLER_TERMS = new Set(["me", "my", "mine", "myself", "i", "my own"]);

/** A bare GitHub login: letters, digits, hyphens — no spaces. Used to tell a username from a real name. */
const LOGIN_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;

export type ResolutionVia =
  | "caller" // matched a first-person term -> CALLER_LOGIN
  | "login" // matched a login in the directory
  | "name-exact" // matched a full display name
  | "name-partial" // matched a token of a display name (e.g. first name)
  | "passthrough" // no directory hit, but looks like a login — used as-is
  | "unresolved"; // nothing matched

export interface NameResolution {
  /** The raw term we were asked to resolve. */
  term: string;
  /** GitHub logins it resolved to: 0 = unresolved, 1 = unique, >1 = ambiguous. */
  logins: string[];
  /** How the match was made — surfaced for transparency and debugging. */
  via: ResolutionVia;
}

/** Escapes a user-supplied string for safe use inside a RegExp. */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Case-insensitive anchored regex for an exact match on `value`. */
const exact = (value: string): RegExp => new RegExp(`^${escapeRe(value)}$`, "i");

/**
 * Resolves one term to GitHub logins, in order of confidence:
 *   1. first-person ("me", "my") -> the configured caller login
 *   2. exact login in the directory
 *   3. exact display-name match
 *   4. display-name token match (so "Jane" finds "Jane Doe") — may be ambiguous
 *   5. looks like a login but isn't in the directory -> pass it through as-is
 *   6. otherwise unresolved
 */
async function resolveTerm(raw: string): Promise<NameResolution> {
  const term = raw.trim();
  if (!term) return { term: raw, logins: [], via: "unresolved" };

  if (CALLER_TERMS.has(term.toLowerCase())) {
    return config.callerLogin
      ? { term, logins: [config.callerLogin], via: "caller" }
      : { term, logins: [], via: "unresolved" };
  }

  const users = await getUsersCollection();

  // Exact login wins — it's the least ambiguous thing a user can type.
  const byLogin = await users.findOne({ login: exact(term) });
  if (byLogin) return { term, logins: [byLogin.login], via: "login" };

  // Exact display name (case-insensitive).
  const byNameExact = await users.find({ name: exact(term) }).toArray();
  if (byNameExact.length) return { term, logins: dedupe(byNameExact.map((u) => u.login)), via: "name-exact" };

  // Token match: the term appears as a whole word in a display name ("Jane" -> "Jane Doe").
  const byNamePartial = await users.find({ name: new RegExp(`\\b${escapeRe(term)}\\b`, "i") }).toArray();
  if (byNamePartial.length) return { term, logins: dedupe(byNamePartial.map((u) => u.login)), via: "name-partial" };

  // No directory hit. If it looks like a login, trust it — the person may simply
  // have no activity in this repo (so they're not in the directory) yet still be
  // a valid filter target. Real names with no match stay unresolved.
  if (LOGIN_RE.test(term)) return { term, logins: [term], via: "passthrough" };

  return { term, logins: [], via: "unresolved" };
}

const dedupe = (xs: string[]): string[] => [...new Set(xs)];

/** Resolves each term to GitHub logins (see resolveTerm for the precedence rules). */
export async function resolveNames(terms: string[]): Promise<NameResolution[]> {
  return Promise.all(terms.map(resolveTerm));
}

// `bun src/engine/resolver.ts "jarred" "me" "Jane Doe"` — inspect how terms resolve.
if (import.meta.main) {
  const { closeDb } = await import("../db.js");
  const terms = process.argv.slice(2);
  if (!terms.length) console.log('usage: bun src/engine/resolver.ts "<name|login|me>" ...');
  else for (const r of await resolveNames(terms)) console.log(`${r.term} -> [${r.logins.join(", ")}] (${r.via})`);
  await closeDb();
}
