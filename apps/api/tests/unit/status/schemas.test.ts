import { describe, expect, it } from "vitest";
import { createPageSchema, putPageMonitorsSchema, RESERVED_SLUGS, slugSchema } from "../../../src/status/schemas.js";

const ID = "0b5c1f0e-6a3d-4c1e-9a52-7f3f0a1b2c3d";

describe("status page schemas", () => {
  it("accepts only plain slugs that aren't reserved", () => {
    for (const s of ["abc", "my-shop", "a1b", "x".repeat(40)]) expect(slugSchema.safeParse(s).success, s).toBe(true);
    const bad = ["", "ab", "x".repeat(41), "-abc", "abc-", "Abc", "a_b", "a b", "abc\n", "é-shop", ...RESERVED_SLUGS];
    for (const s of bad) expect(slugSchema.safeParse(s).success, s).toBe(false);
  });

  it("trims titles and refuses text the database can't store", () => {
    expect(createPageSchema.parse({ title: "  Shop ✓ ", slug: "shop" }).title).toBe("Shop ✓");
    for (const title of ["", "   ", "x".repeat(101), "a\u0000b", "a\nb", "a\ud800"]) {
      expect(createPageSchema.safeParse({ title, slug: "shop" }).success, JSON.stringify(title)).toBe(false);
    }
  });

  it("refuses the same monitor twice, whatever the case", () => {
    const parse = (...ids: string[]) => putPageMonitorsSchema.safeParse({ monitors: ids.map((monitorId) => ({ monitorId })) });
    expect(parse(ID).success).toBe(true);
    const twice = parse(ID, ID.toUpperCase());
    expect(twice.success).toBe(false);
    expect(twice.error!.issues[0]!.path).toEqual(["monitors", 1, "monitorId"]);
  });
});
