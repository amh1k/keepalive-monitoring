import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AAD_MONITOR_HEADERS,
  decrypt,
  encrypt,
  parseKeyRing,
  sealWithNonce,
} from "../../../src/lib/secrets.js";

const golden = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../../../pkg/secrets/testdata/golden.json", import.meta.url)),
    "utf8",
  ),
) as { keyRing: string; keyId: number; nonceHex: string; plaintext: string; aad: string; dataHex: string };

const keyB64 = (b: number) => Buffer.alloc(32, b).toString("base64");
const enc = (s: string) => new TextEncoder().encode(s);

describe("secrets", () => {
  it("matches the Go golden vector", () => {
    const ring = parseKeyRing(golden.keyRing);
    const data = Buffer.from(golden.dataHex, "hex");
    expect(decrypt(ring, golden.keyId, data, golden.aad).toString("utf8")).toBe(golden.plaintext);
    const sealed = sealWithNonce(
      ring.keys.get(golden.keyId)!,
      Buffer.from(golden.nonceHex, "hex"),
      enc(golden.plaintext),
      golden.aad,
    );
    expect(sealed.toString("hex")).toBe(golden.dataHex);
  });

  it("newest key encrypts and old keys still decrypt", () => {
    const old = parseKeyRing(`1:${keyB64(1)}`);
    const a = encrypt(old, enc("hello"), AAD_MONITOR_HEADERS);
    expect(a.keyId).toBe(1);
    const ring = parseKeyRing(`2:${keyB64(2)},1:${keyB64(1)}`);
    const b = encrypt(ring, enc("world"), AAD_MONITOR_HEADERS);
    expect(b.keyId).toBe(2);
    expect(decrypt(ring, 1, a.data, AAD_MONITOR_HEADERS).toString()).toBe("hello");
    expect(decrypt(ring, 2, b.data, AAD_MONITOR_HEADERS).toString()).toBe("world");
  });

  it("detects tampering", () => {
    const ring = parseKeyRing(`1:${keyB64(1)},2:${keyB64(2)}`);
    const { keyId, data } = encrypt(ring, enc("secret"), AAD_MONITOR_HEADERS);
    for (let i = 0; i < data.length; i++) {
      const bad = Buffer.from(data);
      bad[i] ^= 0x01;
      expect(() => decrypt(ring, keyId, bad, AAD_MONITOR_HEADERS)).toThrow();
    }
    expect(() => decrypt(ring, keyId, data, "ka:notification_channels.config_enc")).toThrow();
    expect(() => decrypt(ring, 1, data, AAD_MONITOR_HEADERS)).toThrow();
    expect(() => decrypt(ring, 9, data, AAD_MONITOR_HEADERS)).toThrow();
    expect(() => decrypt(ring, keyId, data.subarray(0, 20), AAD_MONITOR_HEADERS)).toThrow();
  });

  it.each([
    ["16-byte key", `1:${Buffer.alloc(16).toString("base64")}`],
    ["duplicate id", `1:${keyB64(1)},1:${keyB64(2)}`],
    ["id 0", `0:${keyB64(1)}`],
    ["id too big", `32768:${keyB64(1)}`],
    ["garbage", "not a key ring"],
    ["bad base64", "1:!!!"],
    ["empty", ""],
  ])("parseKeyRing rejects %s", (_name, spec) => {
    expect(() => parseKeyRing(spec)).toThrow();
  });

  it("uses random nonces", () => {
    const ring = parseKeyRing(`1:${keyB64(1)}`);
    const a = encrypt(ring, enc("same"), AAD_MONITOR_HEADERS).data;
    const b = encrypt(ring, enc("same"), AAD_MONITOR_HEADERS).data;
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
  });
});
