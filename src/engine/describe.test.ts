import { describe, it, expect, vi } from "vitest";

// Mock the DB so describeSchema sees fixed counts and indexes (incl. a text index).
vi.mock("./../db.js", () => {
  const indexes: Record<string, unknown[]> = {
    pull_requests: [
      { name: "_id_", key: { _id: 1 } },
      { name: "repo_1_number_1", key: { repo: 1, number: 1 }, unique: true },
      { name: "user.login_1", key: { "user.login": 1 } },
      { name: "state_1", key: { state: 1 } },
      { name: "merged_at_-1", key: { merged_at: -1 } },
      { name: "created_at_-1", key: { created_at: -1 } },
      { name: "text_search", key: { _fts: "text", _ftsx: 1 }, weights: { title: 10, body: 1 } },
    ],
    issues: [
      { name: "_id_", key: { _id: 1 } },
      { name: "repo_1_number_1", key: { repo: 1, number: 1 }, unique: true },
      { name: "text_search", key: { _fts: "text", _ftsx: 1 }, weights: { title: 10, body: 1 } },
    ],
  };
  const counts: Record<string, number> = { pull_requests: 200, issues: 585 };
  return {
    getCollection: async (name: string) => ({
      estimatedDocumentCount: async () => counts[name],
      listIndexes: () => ({ toArray: async () => indexes[name] }),
    }),
  };
});

import { describeSchema } from "./describe.js";

describe("describeSchema", () => {
  it("renders both collections with live counts", async () => {
    const text = await describeSchema();
    expect(text).toContain("## pull_requests — 200 docs");
    expect(text).toContain("## issues — 585 docs");
  });

  it("renders live index hints, formatting unique, desc, and text indexes", async () => {
    const text = await describeSchema();
    expect(text).toContain("repo+number (unique)");
    expect(text).toContain("merged_at desc");
    expect(text).toContain("title+body (text)"); // text index shown by its weighted fields
  });

  it("collapses shared sub-objects to named types and defines them once", async () => {
    const text = await describeSchema();
    expect(text).toContain("user: User");
    expect(text).toContain("reviews: Review[]");
    expect(text).toContain("## Types");
    expect(text).toMatch(/User: \{ login: string, id: number, type: /);
    expect(text).toMatch(/Review: \{[^}]*state: "APPROVED"/);
  });

  it("renders enums and datetime fields with the right notation", async () => {
    const text = await describeSchema();
    expect(text).toContain('state: "open" | "closed"');
    expect(text).toContain("created_at: ISODate");
    expect(text).toContain("closed_at: ISODate | null"); // nullable
  });

  it("excludes the users directory (not NL-queryable)", async () => {
    const text = await describeSchema();
    expect(text).not.toContain("## users");
  });
});
