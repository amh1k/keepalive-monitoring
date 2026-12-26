import { describe, expect, it } from "vitest";
import { alertError, text } from "../../../src/mcp/views.js";

describe("text that comes from outside", () => {
  it("is cut and has no line breaks, control or invisible characters", () => {
    expect(text("a\r\n\tb\u0000c", 100)).toBe("a b c");
    // Hidden from people, read by a model: zero-width, direction and tag characters.
    expect(text("ok\u200b\u202e\u{E0049}\u{E0047}\u2028!", 100)).toBe("ok !");
    expect(text("a".repeat(300), 300)).toBe("a".repeat(300));
    expect(text("a".repeat(301), 300)).toBe(`${"a".repeat(299)}…`);
    expect(text("🙂🙂🙂", 4)).toBe("🙂…"); // never half a character
    expect(text(null, 10)).toBeNull();
  });

  it("has no query strings: they can hold keys", () => {
    expect(text('Get "https://a.test/x?token=s3cret&b=1": context deadline exceeded', 300))
      .toBe('Get "https://a.test/x?…": context deadline exceeded');
    expect(text("https://a.test/#access_token=s3cret", 300)).toBe("https://a.test/?…");
    expect(text("https://a.test/x", 300)).toBe("https://a.test/x");
    expect(text("Is it up? Yes", 300)).toBe("Is it up? Yes");
  });

  it("an alert's error is a status or a code, never the receiver's name", () => {
    expect(alertError("HTTP 404")).toBe("HTTP 404");
    expect(alertError("ENOTFOUND: getaddrinfo ENOTFOUND hooks.secret.test")).toBe("ENOTFOUND");
    expect(alertError("email not configured")).toBe("other");
    expect(alertError(null)).toBeNull();
  });
});
