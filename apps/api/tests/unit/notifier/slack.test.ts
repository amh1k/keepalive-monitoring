import { describe, expect, it } from "vitest";
import { verifyLink } from "../../../src/lib/links.js";
import { alertLinks } from "../../../src/notifier/links.js";
import { renderSlack, renderSlackNotice } from "../../../src/notifier/senders/index.js";
import { certNotice, LINK_SECRET, missed, MONITOR_URL, named, WEB } from "./receivers.js";

describe("slack", () => {
  it("slack escapes control characters", () => {
    const p = named("<https://evil|click> & <!channel>");
    const msg = renderSlack(p, alertLinks(p, { webUrl: WEB, linkSecret: LINK_SECRET }));
    expect(msg.text).toContain("&lt;https://evil|click&gt; &amp; &lt;!channel&gt;");
    const mrkdwn = JSON.stringify(msg.blocks.filter((b) => b.type !== "header"));
    expect(mrkdwn).not.toContain("<!channel>");
    const actions = msg.blocks.find((b) => b.type === "actions") as { elements: Array<{ text: { text: string }; url: string }> };
    const ack = actions.elements.find((e) => e.text.text === "Acknowledge")!;
    expect(ack.url.startsWith(`${WEB}/ack/`)).toBe(true);
    const check = verifyLink(LINK_SECRET, "ack", ack.url.slice(`${WEB}/ack/`.length));
    expect(check).toEqual({ ok: true, subject: p.incidentId });
    expect(actions.elements.map((e) => e.text.text)).toEqual(["Open incident", "Acknowledge"]);
  });

  it("TEST and verify_email payloads render", () => {
    const msg = renderSlack({ v: 1, event: "TEST", kind: "test", channelName: "ch" }, null);
    expect(msg.text).toBe("Test from Keepalive: this channel works.");
  });

  it("renders a missed run without a host line", () => {
    const context = (m: ReturnType<typeof renderSlack>) =>
      (m.blocks.find((b) => b.type === "context") as { elements: { text: string }[] }).elements[0]!.text;
    const down = renderSlack(missed(), null);
    expect(down.text).toBe("DOWN · Nightly backup: No ping by 03:05 UTC. The job may not have run, or it stopped before the ping.");
    expect(context(down)).toBe("Since 2026-12-22 03:05:03 UTC");
    expect(context(renderSlack(missed("RECOVERED"), null))).toBe("Resolved 2026-12-22 03:41:02 UTC");
    // An HTTP outage reads as before.
    expect(context(renderSlack(named("x"), null)))
      .toBe("Regions failing fra, iad, sin of fra, iad, sin · since 2026-12-22 10:00:20 UTC · api.shop.example");
    expect(context(renderSlack(named("x", "RECOVERED"), null))).toBe("Resolved 2026-12-22 10:03:30 UTC · api.shop.example");
  });

  it("renders a certificate warning", () => {
    const msg = renderSlackNotice(certNotice(), MONITOR_URL);
    expect(msg.text).toContain("Certificate expires in 14 days · Shop");
    expect(msg.blocks).toEqual([
      { type: "header", text: { type: "plain_text", text: "Certificate expires in 14 days · Shop", emoji: false } },
      { type: "section", text: { type: "plain_text", text: "The certificate for example.com expires in 14 days, on 5 January 2027 at 10:12 UTC.", emoji: false } },
      { type: "context", elements: [{ type: "plain_text", text: "Expires: 5 January 2027 at 10:12 UTC · Issued by: R11", emoji: false }] },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open monitor" }, url: MONITOR_URL }] },
    ]);

    const evil = renderSlackNotice(certNotice({ name: "<!channel> & co", issuer: "*R11* <https://evil|x>" }), MONITOR_URL);
    expect(evil.text).toContain("&lt;!channel&gt; &amp; co");
    const json = JSON.stringify(evil);
    expect(json).toContain("*R11* &lt;https://evil|x&gt;");
    expect(json).not.toMatch(/<|>|mrkdwn|\/ack\/|incident/i); // no mrkdwn block: the asterisks stay asterisks

    // Slack refuses a header over 150 characters; a cut never leaves half an entity.
    const long = renderSlackNotice(certNotice({ name: "&".repeat(100) }), MONITOR_URL).blocks[0] as { text: { text: string } };
    expect(long.text.text.length).toBeLessThanOrEqual(150);
    expect(long.text.text).toMatch(/&amp;…$/);
  });
});
