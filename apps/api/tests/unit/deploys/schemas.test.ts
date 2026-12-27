import { describe, expect, it } from "vitest";
import { createTokenSchema, deploySchema, deploysQuery } from "../../../src/deploys/schemas.js";

const base = { service: "api", version: "1.4.2" };
const ok = (extra: object) => deploySchema.safeParse({ ...base, ...extra }).success;
const stored = (url: string) => deploySchema.parse({ ...base, url }).url;

describe("deploySchema", () => {
  it("service, version and commit", () => {
    expect(deploySchema.parse(base)).toEqual(base);
    expect(deploySchema.parse({ ...base, version: " 1.4.2\n" }).version).toBe("1.4.2");
    expect(ok({ version: "v".repeat(128), commit: "a1b2c3d" })).toBe(true);
    expect(ok({ version: "2026-12-23 größer <b>" })).toBe(true); // text, escaped where it is shown
    expect(ok({ commit: "a".repeat(40) })).toBe(true);
    for (const bad of [
      { service: "" }, { service: "my api" }, { service: "a".repeat(65) }, { service: "api\n" }, { version: "" }, { version: "  " },
      { version: "v".repeat(129) }, { version: "a\u0000b" }, { version: "a\nb" }, { version: "a\u001b[31mb" }, { version: "a\u202eb" },
      { version: "a\u2028b" }, { version: "\ud800" }, { version: 2 }, { commit: "a1b2c3" }, { commit: "a".repeat(41) },
      { commit: "A1B2C3D" }, { commit: "" }, { commit: null }, { environment: "prod" },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it("url is http or https without credentials, and stored encoded", () => {
    expect(stored("https://github.com/me/app/actions/runs/1")).toBe("https://github.com/me/app/actions/runs/1");
    expect(stored("HTTP://Example.com/a b?q=\"<x>\"")).toBe("http://example.com/a%20b?q=%22%3Cx%3E%22");
    expect(stored("https://example.com/a\nb")).toBe("https://example.com/ab");
    for (const url of [
      "javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "ftp://example.com/x",
      "data:text/html,x", "file:///etc/passwd", "//example.com/x", "/x", "", "https://", "https://u:p@example.com/", "https://u@example.com/",
      "https://:p@example.com/", `https://example.com/${"a".repeat(2048)}`,
      // Fits as sent, but not once encoded.
      `https://example.com/${"é".repeat(1000)}`,
    ]) expect(ok({ url }), url.slice(0, 60)).toBe(false);
    expect(ok({ url: null })).toBe(false);
  });
});

it("a token is for deploys unless it is made for reading", () => {
  expect(createTokenSchema.parse({ name: "CI" }).scope).toBe("deploys:write");
  expect(createTokenSchema.parse({ name: "CI", scope: "read" }).scope).toBe("read");
  for (const scope of ["", "write", "deploys:write,read", ["read"], null]) {
    expect(createTokenSchema.safeParse({ name: "CI", scope }).success, JSON.stringify(scope)).toBe(false);
  }
});

it("token names are one line of 1 to 100 characters", () => {
  expect(createTokenSchema.parse({ name: "  GitHub Actions " }).name).toBe("GitHub Actions");
  for (const name of ["", " ", "a".repeat(101), "a\u0000b", "a\nb", 1, null, undefined]) {
    expect(createTokenSchema.safeParse({ name }).success, JSON.stringify(name)).toBe(false);
  }
  expect(createTokenSchema.safeParse({ name: "CI", scopes: ["admin"] }).success).toBe(false);
});

it("deploysQuery bounds", () => {
  expect(deploysQuery.parse({})).toEqual({ hours: 24 });
  expect(deploysQuery.parse({ hours: "48" })).toEqual({ hours: 48 });
  for (const bad of [{ hours: "0" }, { hours: "49" }, { hours: "x" }, { monitorId: "x" }]) {
    expect(deploysQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  }
});
