import { describe, expect, it } from "vitest";
import { errorText, link, text } from "../../../src/mcp/text.js";
import { alertError, toRounds } from "../../../src/mcp/views.js";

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
    for (const s of ["Issue #12", "C# service", "R&D shop", "a/b tests"]) expect(text(s, 300)).toBe(s);
    expect(text("The requested URL /health?key=s3cret was not found", 300)).toBe("The requested URL /health?… was not found");
    expect(text("moved to /cb#access_token=s3cret", 300)).toBe("moved to /cb?…");
    // A quoted address ends at its quote, not at a space.
    expect(text('Get "https://b.test/x?q=a b c&key=s3cret": EOF', 300)).toBe('Get "https://b.test/x?…": EOF');
    expect(text('parse "HTTPS:\\\\b.test/x?q=\\"a b\\" c&key=s3cret": bad', 300)).toBe('parse "HTTPS:\\\\b.test/x?…": bad');
    expect(text("/x?a=<b>&key=s3cret and more&amp;key=s3cret", 300)).not.toContain("s3cret");
  });

  const HARD = [
    "https://1.1.1.1/x?filter='active'&api_key=S3CRET", "https://1.1.1.1/it's?api_key=S3CRET", "https://1.1.1.1/x?q=a b&api_key=S3CRET",
    "https:/1.1.1.1/x?api_key=S3CRET", "HTTPS:\\\\1.1.1.1/x?api_key=S3CRET", "https:1.1.1.1/x?a=<b>&api_key=S3CRET",
    'https://1.1.1.1/x?a="b"&api_key=S3CRET', "https://1.1.1.1/x#api_key=S3CRET", "https://1.1.1.1/x?S3CRET",
  ];

  it("a target ends at its first ? or #, as it was typed", () => {
    for (const target of HARD) {
      const cut = link(target, 300);
      expect(cut, target).toBe(`${target.slice(0, target.search(/[?#]/))}?…`);
    }
    expect(link("https://a.test/x", 300)).toBe("https://a.test/x");
    expect(link("db.example.com:5432", 300)).toBe("db.example.com:5432");
    expect(link(`https://a.test/${"x".repeat(400)}?k=1`, 300)).toHaveLength(300);
    expect(link(null, 300)).toBeNull();
  });

  it("an error has nothing of the monitor's own query string, in any form a site or our probe writes it", () => {
    for (const target of HARD) {
      const query = target.slice(target.search(/[?#]/) + 1);
      for (const s of [
        `Get ${JSON.stringify(target)}: context deadline exceeded`, `The requested URL /x?${query} was not found`, `Cannot GET /x?${encodeURI(query)}`,
        `args: ${query}`, `args: ${encodeURIComponent(query)}`, "bad key S3CRET", "bad key s3cret.", JSON.stringify({ url: target }),
        `<p>${target.replaceAll("&", "&amp;").replaceAll("'", "&#x27;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")}</p>`,
      ]) expect(errorText(s, target, 300), `${target} in ${s}`).not.toMatch(/s3cret/i);
    }
    const about = (query: string, s: string) => errorText(s, `https://a.test/x?${query}`, 300);
    // Values with characters that have several forms, whole or in part.
    for (const s of ["p&ss/w%rd é", "p%26ss%2Fw%25rd%20%C3%A9", "p&amp;ss/w%rd+é", "P%26SS%2fw%25rd+%c3%a9", "p\\u0026ss\\/w%rd \\u00e9", "p%2526ss%252Fw%2525rd%2520%25C3%25A9"]) {
      expect(about("k=p%26ss%2Fw%25rd+%C3%A9", `no "${s}" here`), s).toBe('no "…" here');
    }
    expect(about("next=https%3A%2F%2Fb.test%2F%3Fkey%3DS3CRET", "bad key S3CRET")).toBe("bad key …");
    expect(about("a=1;key=S3CRET", "bad key S3CRET")).toBe("bad key …");
    expect(about("k=100%&key=S3CRET", "k=100%, S3CRET")).toBe("…, …"); // not valid percent-encoding
    // The probe keeps the first 512 bytes, so the last value can be there in part.
    expect(about("key=S3CRETVALUE", "bad key S3CRETV")).toBe("bad key …");
  });

  it("an error stays readable: short values, names of parameters and other text are left", () => {
    const target = "https://a.test/x?page=1&lang=en&token=S3CRET";
    expect(errorText("HTTP 401: the token is wrong, see page 1 of en docs", target, 300)).toBe("HTTP 401: the token is wrong, see page 1 of en docs");
    expect(errorText('Get "https://a.test/x?page=1&lang=en&token=S3CRET": EOF', target, 300)).toBe('Get "https://a.test/x?…": EOF');
    expect(errorText("connect: refused", "https://a.test/", 300)).toBe("connect: refused");
    expect(errorText("connect: refused", null, 300)).toBe("connect: refused");
    expect(errorText(null, target, 300)).toBeNull();
  });

  it("the longest query string is handled in time", () => {
    const from = performance.now();
    const target = `https://a.test/x?key=${"é'&\"<".repeat(330)}`.slice(0, 2048);
    expect(errorText(`${"/?#&".repeat(120)} S`, target, 300)!.length).toBeLessThanOrEqual(300);
    expect(performance.now() - from).toBeLessThan(500);
  });

  it("an address made of characters with several forms can't keep the process busy", () => {
    const units = ["\\", "\\\\", '\\"', "\\&", "\\u005c", "%", "%25", "%2525", "%5C", "%5C%22", "25", "+", "&amp;", "%26amp;", "%26%2338;"];
    for (const inTarget of units) {
      for (const inError of units) {
        const from = performance.now();
        errorText(`${inError.repeat(512).slice(0, 511)}Z`, `https://a.test/x?k=${inTarget.repeat(200).slice(0, 200)}Y`, 300);
        expect(performance.now() - from, `${inTarget} in ${inError}`).toBeLessThan(500);
      }
    }
    for (const s of ["\\\\b\\S3CRET", "\\\\\\\\b\\\\S3CRET", "%5C%5cb%5CS3CRET", "\\u005c\\u005cb\\u005cS3CRET"]) {
      expect(errorText(`at ${s}.`, "https://a.test/x?k=\\\\b\\S3CRET", 300), s).toBe("at ….");
    }
  });

  it("what people can't see is removed, and emoji stay readable", () => {
    expect(text("Sh\u00adop\u034f \u115f\u3164\u2800\ufe0fx\u{E0100}", 100)).toBe("Shop x");
    expect(text("❤️ Shop 1️⃣ 👨‍👩‍👧 🇩🇪 👍🏽", 100)).toBe("❤ Shop 1⃣ 👨👩👧 🇩🇪 👍🏽");
  });

  it("a round whose answers weren't looked up says so, and doesn't look unanswered", () => {
    const at = (h: number) => new Date(Date.UTC(2026, 0, 5, h));
    const row = (h: number) => ({ scheduledAt: at(h), verdict: "UP", quorum: 1, reporting: 1, failures: 0, errorClass: null }) as never;
    const check = { scheduledAt: at(5), region: "fra", ok: true, errorClass: null, totalMs: 9 } as never;
    expect(toRounds([row(6), row(5), row(3)], [check], at(4)).map((r) => r.regions))
      .toEqual([[], [{ region: "fra", ok: true, errorClass: null, totalMs: 9 }], null]);
  });

  it("an alert's error is a status or a code, never the receiver's name", () => {
    expect(alertError("HTTP 404")).toBe("HTTP 404");
    expect(alertError("ENOTFOUND: getaddrinfo ENOTFOUND hooks.secret.test")).toBe("ENOTFOUND");
    expect(alertError("email not configured")).toBe("other");
    expect(alertError(null)).toBeNull();
  });
});
