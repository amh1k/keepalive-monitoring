// Text that a user, a CI job or a monitored site wrote, made safe to hand to a model: one line, cut to a length, without
// characters a person can't see, and without query strings, which can hold keys. It is still not to be trusted.
// When in doubt these cut too much. docs/PRODUCT_SPEC.md 4.13 says what is guaranteed and what isn't.

/** Instead of a query string or a fragment. */
const CUT = "?…";
/** Instead of a value found elsewhere. */
const GONE = "…";

const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}\u2800]+/gu;
/** With the joiners and selectors of emoji: 👨‍👩‍👧 becomes the three people. */
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]+/gu;

/** A quoted address, as in Go's `Get "https://…": EOF`. It ends at its quote: a query string can hold spaces. */
const QUOTED = /"((?:https?:|[a-z][a-z0-9+.-]*:[\\/]|[\\/])(?:[^"\\]|\\.)*)/gi;
const QUERY = /(?:\?|%(?:25)*3f)[^\s"<>]+/gi;
/** Only after a slash: "Issue #12" is not an address. */
const FRAGMENT = /([\\/][^\s"<>#]*)#[^\s"<>]+/g;
/** What is left of a query string with spaces or quotes in it. */
const PARAMETER = /(?:&(?:amp;|#38;|#x26;)?|\\u0026|%(?:25)*26)[\w.~%[\]-]+=[^\s"<>&]*/gi;

const visible = (s: string): string => s.replace(BREAKS, " ").replace(INVISIBLE, "").replace(/ {2,}/g, " ").trim();

function cutTo(s: string, max: number): string {
  // A cut through a surrogate pair would leave half a character.
  return s.length <= max ? s : `${s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Free text. It has no address of the user's to look for, so it can only cut what looks like a query string. */
export function text(s: string, max: number): string;
export function text(s: string | null, max: number): string | null;
export function text(s: string | null, max: number): string | null {
  if (s === null) return null;
  const cut = visible(s)
    .replace(QUOTED, (whole, address: string) => {
      const at = address.search(/[?#]/);
      return at < 0 ? whole : `"${address.slice(0, at)}${CUT}`;
    })
    .replace(QUERY, CUT).replace(FRAGMENT, `$1${CUT}`).replace(PARAMETER, `&${GONE}`);
  return cutTo(cut, max);
}

/** A field that is one address and nothing else. A target is stored as typed, so it is cut at the first ? or #, whatever follows. */
export function link(s: string | null, max: number): string | null {
  if (s === null) return null;
  const at = s.search(/[?#]/);
  return cutTo(visible(at < 0 ? s : s.slice(0, at)) + (at < 0 ? "" : CUT), max);
}

/** Shorter values, such as 1 or en, are left: without them the text would be unreadable, and they are no secrets. */
const SHORTEST = 4;

const decode = (s: string): string => s.replace(/(?:%[0-9a-f]{2})+/gi, (m) => {
  try {
    return decodeURIComponent(m);
  } catch {
    return m;
  }
});

/** The values of the query string or fragment of an address, and each `name=value`, decoded. */
function valuesOf(address: string): string[] {
  const at = address.search(/[?#]/);
  if (at < 0) return [];
  const query = address.slice(at + 1);
  const found = new Set<string>();
  // Decoded as a whole too: a value can be an address with a query string of its own, and some servers split at a semicolon.
  for (const part of [...query.split("&").map(decode), ...decode(query).split(/[&;?#]/)]) {
    const eq = part.indexOf("=");
    const value = part.slice(eq + 1);
    if (value.length >= SHORTEST) found.add(value);
    if (eq > 0 && value !== "") found.add(part);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

const NAMED: Record<string, string> = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" };
const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/** A pattern for one character: itself, percent-encoded once or more, as an HTML entity, or escaped in a JSON or Go string. */
function anyForm(c: string): string {
  if (c === " " || c === "+") return "(?: |\\+|%(?:25)*2[0b])";
  const percent = [...Buffer.from(c)].map((b) => `%(?:25)*${b.toString(16).padStart(2, "0")}`).join("");
  if (/^[a-z0-9]$/i.test(c)) return `(?:${c}|${percent})`;
  const code = c.codePointAt(0)!;
  const units = Array.from({ length: c.length }, (_, i) => `\\\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
  const named = NAMED[c] === undefined ? "" : `|&${NAMED[c]};`;
  return `(?:\\\\?${escapeRegExp(c)}|${percent}|&#0*${code};|&#x0*${code.toString(16)};${named}|${units})`;
}

/** The end of a text that was cut in the middle of a value. */
function withoutPart(s: string, values: string[]): string {
  const low = s.toLowerCase();
  let keep = s.length;
  for (const v of values.flatMap((x) => [x, encodeURIComponent(x.replace(/\p{Cs}/gu, ""))])) {
    const start = v.toLowerCase();
    for (let n = Math.min(start.length, low.length); n >= SHORTEST; n--) {
      if (low.endsWith(start.slice(0, n))) {
        keep = Math.min(keep, s.length - n);
        break;
      }
    }
  }
  return keep === s.length ? s : s.slice(0, keep) + GONE;
}

/** Why a check failed: our probe quotes the monitor's address in it, and a site can repeat any part of it. */
export function errorText(s: string | null, target: string | null, max: number): string | null {
  if (s === null) return null;
  const values = valuesOf(target ?? "");
  if (values.length === 0) return text(s, max);
  // No form is shorter than the value, so a longer one can only be there in part.
  const whole = values.filter((v) => v.length <= s.length).map((v) => Array.from(v, anyForm).join(""));
  const rest = whole.length === 0 ? s : s.replace(new RegExp(whole.join("|"), "gi"), GONE);
  return text(withoutPart(rest, values), max);
}
