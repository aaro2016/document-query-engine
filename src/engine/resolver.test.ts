import { describe, it, expect, vi } from "vitest";

// Mock the caller identity and the users directory so resolution is deterministic
// and needs no database. The fake collection honours the exact query shapes the
// resolver issues: findOne({ login: /re/ }) and find({ name: /re/ }).toArray().
vi.mock("./../config.js", () => ({ config: { callerLogin: "octocat" } }));
vi.mock("./../db.js", () => {
  const data = [
    { login: "Jarred-Sumner", name: "Jarred Sumner", id: 1 },
    { login: "zoe-s", name: "Zoe Smith", id: 2 },
    { login: "zoe-j", name: "Zoe Jones", id: 3 },
    { login: "march", name: "March", id: 4 }, // login that also equals a display name
    { login: "ada-l", name: "Ada", id: 5 }, // exact full name "Ada"
    { login: "ada-b", name: "Ada Byron", id: 6 }, // also matches the "Ada" token
  ];
  const matches = (q: Record<string, unknown>) =>
    data.filter((u) =>
      Object.entries(q).every(([k, v]) => {
        const val = (u as Record<string, unknown>)[k];
        return v instanceof RegExp ? typeof val === "string" && v.test(val) : val === v;
      }),
    );
  return {
    getUsersCollection: async () => ({
      findOne: async (q: Record<string, unknown>) => matches(q)[0] ?? null,
      find: (q: Record<string, unknown>) => ({ toArray: async () => matches(q) }),
    }),
  };
});

import { resolveNames } from "./resolver.js";

const one = async (term: string) => (await resolveNames([term]))[0]!;

describe("resolveNames", () => {
  it('resolves first-person "me" to the caller login', async () => {
    expect(await one("me")).toEqual({ term: "me", logins: ["octocat"], via: "caller" });
  });

  it("resolves an exact login case-insensitively, returning canonical casing", async () => {
    expect(await one("jarred-sumner")).toEqual({ term: "jarred-sumner", logins: ["Jarred-Sumner"], via: "login" });
  });

  it("resolves an exact display name", async () => {
    expect(await one("Jarred Sumner")).toEqual({ term: "Jarred Sumner", logins: ["Jarred-Sumner"], via: "name-exact" });
  });

  it("resolves a first-name token (partial), returning all candidates", async () => {
    const r = await one("Zoe");
    expect(r.via).toBe("name-partial");
    expect(r.logins.sort()).toEqual(["zoe-j", "zoe-s"]);
  });

  it("prefers an exact login over a name match (login precedence)", async () => {
    expect(await one("March")).toEqual({ term: "March", logins: ["march"], via: "login" });
  });

  it("prefers an exact display name over a partial token match", async () => {
    expect(await one("Ada")).toEqual({ term: "Ada", logins: ["ada-l"], via: "name-exact" });
  });

  it("passes through a login-shaped term not in the directory", async () => {
    expect(await one("torvalds")).toEqual({ term: "torvalds", logins: ["torvalds"], via: "passthrough" });
  });

  it("leaves an unknown real name unresolved", async () => {
    expect(await one("Nobody Real")).toEqual({ term: "Nobody Real", logins: [], via: "unresolved" });
  });

  it("treats blank input as unresolved", async () => {
    expect(await one("   ")).toMatchObject({ logins: [], via: "unresolved" });
  });

  it("escapes regex metacharacters in the term (no crash, no over-match)", async () => {
    const r = await one("a.b*c");
    expect(r.logins).toEqual([]);
    expect(r.via).toBe("unresolved");
  });

  it("resolves several terms in order", async () => {
    const rs = await resolveNames(["me", "Jarred Sumner", "Nobody Real"]);
    expect(rs.map((r) => r.via)).toEqual(["caller", "name-exact", "unresolved"]);
  });
});
