import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export type Asset = { type: string; body: Buffer };

// apps/api/assets/status, seen from src/status and from dist/src/status.
const DIR = [new URL("../../assets/status/", import.meta.url), new URL("../../../assets/status/", import.meta.url)].find(
  (d) => existsSync(d),
);
if (!DIR) throw new Error("the status page's assets are missing");

const files = new Map<string, Asset>();

/** Keeps a file in memory and returns the name it is served under: its content's hash is part of it. */
function add(file: string, type: string, edit: (text: string) => string = (t) => t): string {
  const raw = readFileSync(new URL(file, DIR));
  const body = type.startsWith("text/") ? Buffer.from(edit(raw.toString("utf8"))) : raw;
  const dot = file.lastIndexOf(".");
  const name = `${file.slice(0, dot)}.${createHash("sha256").update(body).digest("hex").slice(0, 12)}${file.slice(dot)}`;
  files.set(name, { type, body });
  return name;
}

const chakra = add("chakra.woff2", "font/woff2");
const funnel = add("funnel.woff2", "font/woff2");

/** The served names that the HTML links to. */
export const ASSETS = {
  css: add("page.css", "text/css; charset=utf-8", (t) => t.replace("chakra.woff2", chakra).replace("funnel.woff2", funnel)),
  js: add("page.js", "text/javascript; charset=utf-8"),
};

/** A request is only ever looked up here; it never becomes a path on disk. */
export const findAsset = (name: string): Asset | undefined => files.get(name);
