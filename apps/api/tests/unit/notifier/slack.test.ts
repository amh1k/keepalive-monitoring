import { describe, expect, it } from "vitest";
import { verifyLink } from "../../../src/lib/links.js";
import { alertLinks } from "../../../src/notifier/links.js";
import { renderSlack } from "../../../src/notifier/senders/index.js";
import { LINK_SECRET, named, WEB } from "./receivers.js";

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
});
