import { describe, expect, it } from "vitest";
import { isDenied, parseDenylist } from "../../../src/lib/denylist.js";

describe("isDenied", () => {
  it("matches the host and its subdomains only", () => {
    expect(isDenied("API.Example.com.", ["example.com"])).toBe(true);
    expect(isDenied("example.com", ["example.com"])).toBe(true);
    expect(isDenied("notexample.com", ["example.com"])).toBe(false);
    expect(isDenied("example.com.evil.org", ["example.com"])).toBe(false);
    expect(isDenied("example.com", [])).toBe(false);
  });
  it("parseDenylist trims, lowercases and drops leading dots and empties", () => {
    expect(parseDenylist(" .Example.com, ,foo.org")).toEqual(["example.com", "foo.org"]);
    expect(parseDenylist(undefined)).toEqual([]);
  });
});
