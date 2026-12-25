import { describe, expect, it } from "vitest";
import { accountMailPayload, openAccountMail } from "../../../src/lib/accountmail.js";
import { AAD_ACCOUNT_EMAIL, encrypt, parseKeyRing } from "../../../src/lib/secrets.js";

const ring = parseKeyRing(`1:${Buffer.alloc(32, 7).toString("base64")}`);
const TO = "me@example.io";
const LINK = "http://localhost:5173/reset-password/abc.def";

/** The same base64 with one bit of its last byte changed. */
function flip(b64: string): string {
  const b = Buffer.from(b64, "base64");
  b[b.length - 1]! ^= 1;
  return b.toString("base64");
}

const changed = { kind: "password_changed", access: { linked: [] as ("github" | "google")[], apiTokens: 0 }, settings: "http://x/app/settings" } as const;

describe("account mail payloads", () => {
  it("a reset payload holds no readable link or address", () => {
    const p = accountMailPayload(ring, TO, { kind: "reset_password", link: LINK });
    const json = JSON.stringify(p);
    for (const secret of [TO, LINK, "abc.def"]) {
      expect(json).not.toContain(secret);
      expect(json).not.toContain(Buffer.from(secret).toString("base64").replace(/=+$/, ""));
    }
    expect(p.link).toBeUndefined();
    expect(openAccountMail(ring, JSON.parse(json))).toEqual({ to: TO, link: LINK });
    expect(openAccountMail(ring, { ...p, linkEnc: flip(p.linkEnc!) })).toBeNull();
    expect(openAccountMail(ring, { ...p, toEnc: flip(p.toEnc) })).toBeNull();
  });

  it("a reset without a sealed link of its own can't be opened", () => {
    const p = accountMailPayload(ring, TO, { kind: "reset_password", link: LINK });
    const { linkEnc: _, ...without } = p;
    expect(openAccountMail(ring, without)).toBeNull();
    expect(openAccountMail(ring, { ...without, link: LINK })).toBeNull();
    // Sealed for the other purpose.
    expect(openAccountMail(ring, { ...p, linkEnc: p.toEnc })).toBeNull();
  });

  it("the other kinds open to the address only", () => {
    const changedMail = accountMailPayload(ring, TO, changed);
    const provider = accountMailPayload(ring, TO, { kind: "reset_provider_only", providers: ["github"] });
    expect(provider.providers).toEqual(["github"]);
    for (const p of [changedMail, provider]) {
      expect(openAccountMail(ring, p)).toEqual({ to: TO });
      expect(JSON.stringify(p)).not.toContain(TO);
    }
  });

  it("a changed-password payload names what still gives access, only when there is something", () => {
    const settings = "http://localhost:5173/app/settings";
    const mail = (linked: ("github" | "google")[], apiTokens: number) =>
      accountMailPayload(ring, TO, { kind: "password_changed", access: { linked, apiTokens }, settings });
    expect(mail(["github"], 2)).toMatchObject({ providers: ["github"], apiTokens: 2, link: settings });
    expect(mail([], 1)).toMatchObject({ apiTokens: 1, link: settings });
    expect(mail([], 1)).not.toHaveProperty("providers");
    expect(mail(["google"], 0)).not.toHaveProperty("apiTokens");
    expect(Object.keys(mail([], 0)).sort()).toEqual(["channelName", "event", "keyId", "kind", "toEnc", "v"]);
    expect(openAccountMail(ring, mail(["github"], 2))).toEqual({ to: TO });
  });

  it("opens confirmation rows queued before the reset mails existed", () => {
    const { keyId, data } = encrypt(ring, Buffer.from(TO), AAD_ACCOUNT_EMAIL);
    const old = {
      v: 1, event: "TEST", kind: "confirm_account", channelName: "account", link: "http://x/confirm-account/t",
      toEnc: data.toString("base64"), keyId,
    };
    expect(openAccountMail(ring, old)).toEqual({ to: TO });
  });

  it("returns null for anything else", () => {
    const p = accountMailPayload(ring, TO, changed);
    for (const bad of [null, {}, { ...p, kind: "verify_email" }, { ...p, keyId: 9 }, { ...p, toEnc: undefined }]) {
      expect(openAccountMail(ring, bad)).toBeNull();
    }
  });
});
