import { afterEach, describe, expect, it } from "vitest";
import { createSafeLookup } from "../../../src/lib/ssrf.js";
import { classifyError, classifyHttp } from "../../../src/notifier/classify.js";
import { BlockedTargetError, postJson } from "../../../src/notifier/http.js";
import { allow, type Receiver, receiver } from "./receivers.js";

const open: Receiver[] = [];
const recv = async (...a: Parameters<typeof receiver>) => {
  const r = await receiver(...a);
  open.push(r);
  return r;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});

const lookup = createSafeLookup(allow);

describe("postJson", () => {
  it("a hostname that resolves to 127.0.0.1 is blocked at dial time", async () => {
    const r = await recv();
    const port = new URL(r.url).port;
    const stub = ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: "127.0.0.1", family: 4 }])) as never;
    const err = await postJson(`http://rebind.test:${port}/`, {}, {
      signal: AbortSignal.timeout(2000), lookup: createSafeLookup(undefined, stub),
    }).catch((e) => e);
    expect(err.code).toBe("EUNSAFEURL");
    expect(classifyError(err).kind).toBe("failed");
    expect(r.seen).toHaveLength(0);
  });

  it("a private IP literal is refused", async () => {
    for (const url of ["http://10.0.0.1/", "http://[::ffff:127.0.0.1]/"]) {
      await expect(postJson(url, {}, { signal: AbortSignal.timeout(2000), lookup: createSafeLookup() }))
        .rejects.toBeInstanceOf(BlockedTargetError);
    }
  });

  it("redirects are not followed", async () => {
    const b = await recv();
    const a = await recv((_q, res) => res.writeHead(302, { location: `${b.url}/` }).end());
    const r = await postJson(`${a.url}/`, { x: 1 }, { signal: AbortSignal.timeout(2000), lookup, allow });
    expect(r.status).toBe(302);
    expect(b.seen).toHaveLength(0);
    expect(classifyHttp(r).kind).toBe("failed");
  });

  it("slow receivers time out", async () => {
    const r = await recv(() => {});
    const err = await postJson(`${r.url}/`, {}, { signal: AbortSignal.timeout(200), lookup, allow }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(classifyError(err).kind).toBe("retry");
  });

  it("response bodies are capped", async () => {
    const r = await recv((_q, res) => res.writeHead(200).end("x".repeat(1024 * 1024)));
    const got = await postJson(`${r.url}/`, {}, { signal: AbortSignal.timeout(2000), lookup, allow });
    expect(got.body.length).toBe(4096);
  });
});

describe("classifyHttp", () => {
  const res = (status: number, headers: Record<string, string> = {}, body = "") => ({ status, headers, body, latencyMs: 3 });
  it("maps statuses", () => {
    for (const s of [200, 204]) expect(classifyHttp(res(s)).kind).toBe("delivered");
    for (const s of [408, 429, 500, 503]) expect(classifyHttp(res(s)).kind).toBe("retry");
    for (const s of [301, 400, 401, 404]) expect(classifyHttp(res(s)).kind).toBe("failed");
    expect(classifyHttp(res(429, { "retry-after": "7" }))).toMatchObject({ kind: "retry", retryAfterMs: 7000 });
    expect(classifyHttp(res(429, {}, '{"retry_after": 2.5}'))).toMatchObject({ kind: "retry", retryAfterMs: 2500 });
  });
});
