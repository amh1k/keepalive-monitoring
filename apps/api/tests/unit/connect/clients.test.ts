// Who an app is: its address, its document and its return address.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cacheSeconds, fetchDocument, findReturnAddress, parseClientId, readDocument, safeFetch } from "../../../src/connect/clients.js";
import { createSafeLookup, parseAllowList } from "../../../src/lib/ssrf.js";

const ID = "https://claude.ai/oauth/claude-code-client-metadata";
/** As claude.ai served it on 26 December 2026. */
const CLAUDE_CODE = {
  client_id: ID, client_name: "Claude Code", client_uri: "https://claude.ai",
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], application_type: "native", token_endpoint_auth_method: "none",
};
const read = (changes: object, id = ID) => readDocument(id, JSON.stringify({ ...CLAUDE_CODE, ...changes }));

describe("the address of an app", () => {
  it("takes an https address with a path", () => {
    for (const id of [ID, "https://vscode.dev/oauth/client-metadata.json", "https://app.example.com/a?v=1"]) {
      expect(parseClientId(id).href).toBe(id);
    }
  });

  it("refuses everything that could mean another place, or two places", () => {
    for (const id of [
      "", "claude", "http://claude.ai/app", "ftp://claude.ai/app", "javascript:alert(1)", "https://claude.ai", "https://claude.ai/",
      "https://claude.ai:443/app", "https://claude.ai:8443/app", "https://user@claude.ai/app", "https://u:p@claude.ai/app",
      "https://claude.ai/app#top", "https://claude.ai/app#", "https://claude.ai/a/../app", "https://claude.ai/./app", "https://claude.ai/a/%2e%2e/app",
      "https://CLAUDE.ai/app", "HTTPS://claude.ai/app", "https://claude.ai\\app", " https://claude.ai/app", "https://claude.ai/a\tpp",
      "https://10.0.0.1/app", "https://93.184.216.34/app", "https://2130706433/app", "https://[::1]/app", "https://[2606:4700::1111]/app",
      "https://localhost/app", "https://api.localhost/app", "https://metadata.google.internal/app", `https://claude.ai/${"a".repeat(500)}`,
    ]) {
      expect(() => parseClientId(id), id).toThrow("The app didn't say correctly who it is");
    }
  });
});

describe("the document of an app", () => {
  it("reads the documents of Claude Code, claude.ai and VS Code", () => {
    expect(read({})).toEqual({ name: "Claude Code", redirectUris: CLAUDE_CODE.redirect_uris });
    expect(read({ grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"] })).toBeDefined();
    expect(read({ grant_types: undefined, response_types: undefined, token_endpoint_auth_method: undefined })).toBeDefined();
    // Several methods: "none" is one that we have in common.
    expect(read({ token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] })).toBeDefined();
  });

  it("refuses a document of another address, and one that isn't an app we can serve", () => {
    for (const changes of [
      { client_id: "https://claude.ai/oauth/other" }, { client_id: `${ID}/` }, { client_id: undefined }, { client_name: undefined },
      { client_name: "" }, { client_name: "\u202e\u200b " }, { client_name: 7 }, { redirect_uris: undefined }, { redirect_uris: [] },
      { redirect_uris: "http://localhost/callback" }, { token_endpoint_auth_method: "client_secret_basic" },
      { token_endpoint_auth_method: "private_key_jwt" }, { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
      { grant_types: ["client_credentials"] }, { response_types: ["token"] },
    ]) {
      expect(read(changes), JSON.stringify(changes)).toBeUndefined();
    }
    for (const text of ["", "null", "[]", "7", "<html>", '{"client_id":']) expect(readDocument(ID, text), text).toBeUndefined();
  });

  it("makes one line of visible text of the name", () => {
    expect(read({ client_name: " Claude\u202e edoC\u200b\n\nAllow \u2066everything\u2069 " })!.name).toBe("Claude edoC Allow everything");
    const long = read({ client_name: "é".repeat(500) })!.name;
    expect([long.length, long.at(-1)]).toEqual([60, "…"]);
  });

  it("is kept for as long as its server says, between 5 minutes and a day", () => {
    for (const [header, seconds] of [
      [undefined, 300], ["public, max-age=300", 300], ["no-store,no-cache,max-age=0", 300], ["max-age=3600", 3600], ["Public,Max-Age=7200", 7200],
      ["max-age=99999999", 86_400], ["max-age=soon", 300], ["x-max-age=9000", 300],
    ] as const) {
      expect(cacheSeconds(header), header).toBe(seconds);
    }
  });
});

describe("the way back to an app", () => {
  const app = (...redirectUris: string[]) => ({ name: "App", redirectUris });

  it("on this computer the port may be any", () => {
    const code = app(...CLAUDE_CODE.redirect_uris, "http://[::1]:9/cb");
    for (const uri of ["http://localhost:41233/callback", "http://127.0.0.1:1/callback", "http://localhost/callback", "http://[::1]:65535/cb"]) {
      expect(findReturnAddress(code, uri), uri).toEqual({ uri, host: new URL(uri).host, thisComputer: true });
    }
    // VS Code lists a port and takes another when that one is busy.
    expect(findReturnAddress(app("http://127.0.0.1:33418/"), "http://127.0.0.1:50000/")).toBeDefined();
  });

  it("everything else must be the same text", () => {
    const hosted = "https://claude.ai/api/mcp/auth_callback";
    expect(findReturnAddress(app(hosted), hosted)).toEqual({ uri: hosted, host: "claude.ai", thisComputer: false });
    for (const uri of [
      "https://claude.ai:8443/api/mcp/auth_callback", "https://claude.ai:443/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback?a=1", "https://claude.ai.evil.com/api/mcp/auth_callback", "http://claude.ai/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/../mcp/auth_callback",
    ]) {
      expect(findReturnAddress(app(hosted), uri), uri).toBeUndefined();
    }
  });

  it("nothing that only looks like this computer", () => {
    const code = app(...CLAUDE_CODE.redirect_uris);
    for (const uri of [
      "http://localhost.evil.com/callback", "http://localhost.evil.com:80/callback", "http://localhost@evil.com/callback",
      "http://localhost:1@evil.com/callback", "http://localhost:80:80/callback", "http://localhost:99999/callback", "http://localhost:/callback",
      "http://localhost:41233/other", "http://localhost:41233/callback/", "http://localhost:41233/callback?x=1", "http://localhost:41233",
      "http://localhost:41233/callback#x", "http://localhost\\@evil.com/callback", "https://localhost:41233/callback", "http://127.0.0.2/callback",
      "http://127.1/callback", "http://LOCALHOST/callback", "http://localhost.:80/callback", "http://[::1]:1/callback", "http://0.0.0.0:1/callback",
      "javascript:alert(1)", "data:text/html,x", "cursor://callback", "http://evil.com/callback", "//localhost/callback", "", " http://localhost/callback",
    ]) {
      expect(findReturnAddress(code, uri), uri).toBeUndefined();
    }
  });

  it("not even when the app lists it: a script, its own scheme, plain http, a user name or a fragment", () => {
    for (const uri of [
      "javascript:alert(1)//https://x", "cursor://anysphere.cursor-mcp/oauth/callback", "http://evil.com/cb", "http://10.0.0.1/cb",
      "https://user@evil.com/cb", "https://evil.com/cb#x", "https://evil.com\\cb", "https://evil.com/c\nb", "https://evil.com/\u202ecb", "/cb", "https://",
    ]) {
      expect(findReturnAddress(app(uri), uri), uri).toBeUndefined();
    }
  });
});

describe("loading a document", () => {
  let cert: { key: Buffer; cert: Buffer };
  const open: https.Server[] = [];
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "ka-cert-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=app.test",
      "-addext", "subjectAltName=DNS:app.test", "-keyout", join(dir, "key"), "-out", join(dir, "cert"),
    ], { stdio: "ignore" });
    cert = { key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "cert")) };
    rmSync(dir, { recursive: true });
  });
  afterEach(() => {
    for (const s of open.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
  });
  afterAll(() => expect(open).toEqual([]));

  /** A server for https://app.test, and every request that reached it. */
  async function serve(listener: RequestListener): Promise<{ url: URL; seen: IncomingMessage[] }> {
    const seen: IncomingMessage[] = [];
    const server = https.createServer(cert, (req, res) => {
      seen.push(req);
      listener(req, res);
    });
    open.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: new URL(`https://app.test:${(server.address() as AddressInfo).port}/app.json`), seen };
  }
  /** Every name leads to `address`. Only the test's allow list lets the first one through. */
  const names = (address: string, allow?: string): LookupFunction =>
    createSafeLookup(allow ? parseAllowList([allow]) : undefined, ((_h: string, _o: unknown, cb: (e: null, a: object[]) => void) =>
      cb(null, [{ address, family: 4 }])) as never);
  const here = names("127.0.0.1", "127.0.0.0/8");
  const load = (url: URL, lookup = here, timeoutMs = 2000) => fetchDocument(url, { lookup, ca: cert.cert.toString(), timeoutMs });
  const json = { "content-type": "application/json; charset=utf-8" };

  it("sends no cookie and says what it wants", async () => {
    const { url, seen } = await serve((_req, res) => res.writeHead(200, { ...json, "cache-control": "max-age=600" }).end('{"a":"é"}'));
    expect(await load(url)).toEqual({ text: '{"a":"é"}', cacheControl: "max-age=600" });
    expect(seen[0]!.headers).toEqual({
      accept: "application/json", "accept-encoding": "identity", "user-agent": "keepalive-connect/1", host: url.host, connection: "close",
    });
  });

  it("never connects to a private address, also when the name changed after a check", async () => {
    const { url, seen } = await serve((_req, res) => res.writeHead(200, json).end("{}"));
    for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "100.64.0.1"]) {
      await expect(load(url, names(address)), address).rejects.toMatchObject({ code: "EUNSAFEURL" });
    }
    expect(seen).toEqual([]);
  });

  it("the loader of production refuses them itself", async () => {
    const { url, seen } = await serve((_req, res) => res.writeHead(200, json).end("{}"));
    // A name that leads to this machine everywhere, without a network.
    await expect(safeFetch(undefined)(new URL(`https://localhost:${url.port}/app.json`))).rejects.toMatchObject({ code: "EUNSAFEURL" });
    expect(seen).toEqual([]);
  });

  it("follows no redirect and takes only status 200", async () => {
    const target = await serve((_req, res) => res.writeHead(200, json).end("{}"));
    for (const status of [301, 302, 307, 308, 204, 201, 404, 500]) {
      const { url } = await serve((_req, res) => res.writeHead(status, { ...json, location: target.url.href }).end(status === 204 ? undefined : "{}"));
      await expect(load(url), String(status)).rejects.toThrow(`status ${status}`);
    }
    expect(target.seen).toEqual([]);
  });

  it("takes only JSON", async () => {
    for (const type of ["text/html", "text/plain", "application/jsonp", ""]) {
      const { url } = await serve((_req, res) => res.writeHead(200, type ? { "content-type": type } : {}).end("{}"));
      await expect(load(url), type).rejects.toThrow("not JSON");
    }
    const { url } = await serve((_req, res) => res.writeHead(200, { "content-type": "application/cimd+json" }).end("{}"));
    expect((await load(url)).text).toBe("{}");
  });

  it("stops after 10 KB", async () => {
    const { url } = await serve((_req, res) => res.writeHead(200, json).end("x".repeat(10 * 1024 + 1)));
    await expect(load(url)).rejects.toThrow("too large");
    const fits = await serve((_req, res) => res.writeHead(200, json).end("x".repeat(10 * 1024)));
    expect((await load(fits.url)).text).toHaveLength(10 * 1024);
  });

  it("stops when time is up: no answer, or one that comes a byte at a time", async () => {
    const silent = await serve(() => {});
    await expect(load(silent.url, here, 200)).rejects.toThrow();
    const drip = await serve((_req, res) => {
      res.writeHead(200, json);
      const timer = setInterval(() => res.write(" "), 20);
      res.on("close", () => clearInterval(timer));
    });
    const started = Date.now();
    await expect(load(drip.url, here, 300)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("refuses an answer that breaks off, and a certificate that isn't valid", async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(200, { ...json, "content-length": "100" }).write("{}");
      setTimeout(() => req.socket.destroy(), 20);
    });
    await expect(load(url)).rejects.toThrow();
    const ok = await serve((_req, res) => res.writeHead(200, json).end("{}"));
    await expect(fetchDocument(ok.url, { lookup: here })).rejects.toThrow(/self-signed/);
  });
});
