import { describe, it, expect } from "vitest";
import { validatePlan } from "./validate.js";
import type { QueryPlan } from "./run.js";

const plan = (collection: string, pipeline: unknown[]): QueryPlan =>
  ({ collection, pipeline } as QueryPlan);

describe("validatePlan", () => {
  it("accepts a typical list query", () => {
    expect(
      validatePlan(plan("pull_requests", [
        { $match: { repo: "o/r", state: "open", reviews: { $size: 0 } } },
        { $sort: { created_at: -1 } },
        { $project: { number: 1, title: 1, html_url: 1 } },
        { $limit: 50 },
      ])),
    ).toEqual([]);
  });

  it("accepts $elemMatch into an array element (reviews.state)", () => {
    expect(
      validatePlan(plan("pull_requests", [{ $match: { reviews: { $elemMatch: { state: "APPROVED" } } } }])),
    ).toEqual([]);
  });

  it("accepts $expr referencing a real field", () => {
    expect(
      validatePlan(plan("pull_requests", [{ $match: { $expr: { $gt: [{ $size: "$reviews" }, 0] } } }])),
    ).toEqual([]);
  });

  describe("stage whitelist", () => {
    it.each(["$out", "$merge", "$lookup", "$graphLookup", "$unionWith"])("rejects %s", (stage) => {
      const errors = validatePlan(plan("pull_requests", [{ [stage]: {} }]));
      expect(errors.some((e) => e.includes(stage) && e.includes("not allowed"))).toBe(true);
    });

    it("rejects a stage with more than one operator key", () => {
      const errors = validatePlan(plan("issues", [{ $match: {}, $sort: {} } as any]));
      expect(errors.some((e) => e.includes("single"))).toBe(true);
    });
  });

  describe("operator whitelist", () => {
    it("rejects $where (arbitrary JS)", () => {
      expect(validatePlan(plan("pull_requests", [{ $match: { $where: "this.x" } }]))).toContain(
        'Operator "$where" is not allowed.',
      );
    });

    it("rejects $function (arbitrary JS)", () => {
      const errors = validatePlan(plan("pull_requests", [{ $addFields: { x: { $function: { body: "f", args: [], lang: "js" } } } }]));
      expect(errors).toContain('Operator "$function" is not allowed.');
    });

    it("allows $text and $meta (Step 6 full-text)", () => {
      expect(
        validatePlan(plan("issues", [
          { $match: { repo: "o/r", $text: { $search: "memory leak" } } },
          { $sort: { score: { $meta: "textScore" } } },
          { $project: { number: 1, score: { $meta: "textScore" } } },
        ])),
      ).toEqual([]);
    });
  });

  describe("field existence", () => {
    it("rejects an unknown field", () => {
      expect(validatePlan(plan("pull_requests", [{ $match: { author: "x" } }]))).toContain(
        'Unknown field "author" on pull_requests.',
      );
    });

    it("accepts known nested paths", () => {
      expect(validatePlan(plan("pull_requests", [{ $match: { "user.login": "x" } }]))).toEqual([]);
    });

    it("rejects an unknown sort field", () => {
      expect(validatePlan(plan("issues", [{ $sort: { frobnicate: -1 } }]))).toContain(
        'Unknown sort field "frobnicate" on issues.',
      );
    });

    it("is sound: does not flag a $group-computed field sorted later", () => {
      expect(
        validatePlan(plan("issues", [
          { $match: { repo: "o/r" } },
          { $group: { _id: "$state", count: { $sum: 1 } } },
          { $sort: { count: -1 } }, // 'count' is computed, must not be treated as a schema field
        ])),
      ).toEqual([]);
    });

    it("does not flag a $meta sort key as a missing field", () => {
      const errors = validatePlan(plan("issues", [
        { $match: { $text: { $search: "x" } } },
        { $sort: { score: { $meta: "textScore" } } },
      ]));
      expect(errors).toEqual([]);
    });
  });

  describe("blocked free-text fields", () => {
    it("rejects filtering on body", () => {
      const errors = validatePlan(plan("issues", [{ $match: { body: { $regex: "panic" } } }]));
      expect(errors.some((e) => e.includes('"body"') && e.includes("free text"))).toBe(true);
    });
  });
});
