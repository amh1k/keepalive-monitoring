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

/** One line of visible text, at most `max` long. For a value that is shown to a person and holds no address. */
export const oneLine = (s: string, max: number): string => cutTo(visible(s), max);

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

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const PERCENT = /%(?:25)*([0-9a-f]{2})/iy;
const ENTITY = /&(?:#0*([0-9]{1,7})|#x0*([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/iy;
const JSON_ESCAPE = /\\u([0-9a-f]{4})/iy;

/** A text with, for each of its characters, where it was written in the original. */
type Mapped = { s: string; from: number[]; to: number[] };

function matchAt(re: RegExp, s: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(s);
}

/** The character that is percent-encoded at a place, one to four bytes, and where it ends. */
function percentAt(s: string, at: number): [string, number] | null {
  const bytes: number[] = [];
  let end = at;
  let size = 1;
  while (bytes.length < size) {
    const m = matchAt(PERCENT, s, end);
    if (m === null) break;
    bytes.push(parseInt(m[1]!, 16));
    end = PERCENT.lastIndex;
    const first = bytes[0]!;
    if (bytes.length === 1) {
      size = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
      // Not a character by itself: a private one for each byte, so that it is still found.
      if (first >= 0x80 && size === 1) return [String.fromCharCode(0xe000 + first), end];
    }
  }
  if (bytes.length === 0) return null;
  const c = Buffer.from(bytes).toString("utf8");
  if (bytes.length === size && !c.includes("\ufffd")) return [c, end];
  matchAt(PERCENT, s, at);
  return [String.fromCharCode(0xe000 + bytes[0]!), PERCENT.lastIndex];
}

/** What is written at a place, in any of the forms: the character and where it ends. */
function formAt(s: string, at: number): [string, number] {
  const c = s[at]!;
  if (c === "+") return [" ", at + 1];
  if (c === "%") return percentAt(s, at) ?? [c, at + 1];
  if (c === "\\") {
    const m = matchAt(JSON_ESCAPE, s, at);
    // Another backslash is an escaping one, or escaped itself: it doesn't count.
    return m === null ? ["", at + 1] : [String.fromCharCode(parseInt(m[1]!, 16)), JSON_ESCAPE.lastIndex];
  }
  if (c === "&") {
    const m = matchAt(ENTITY, s, at);
    if (m !== null) {
      const code = m[1] !== undefined ? Number(m[1]) : m[2] !== undefined ? parseInt(m[2], 16) : null;
      if (code === null) return [NAMED[m[3]!.toLowerCase()]!, ENTITY.lastIndex];
      if (code <= 0x10ffff) return [String.fromCodePoint(code), ENTITY.lastIndex];
    }
  }
  const low = c.toLowerCase();
  return [low.length === 1 ? low : c, at + 1];
}

/**
 * One plain form for all the ways to write the same thing: percent-encoded once or more, as HTML entities, escaped in a
 * JSON or Go string, in upper or lower case. Then a value is found by comparing, in a time that has a limit. A pattern
 * with all the forms has several ways to match the same text, and an address made for it keeps the process busy for minutes.
 */
function plain(original: string): Mapped {
  const places = Array.from({ length: original.length }, (_, i) => i);
  let now: Mapped = { s: original, from: places, to: places.map((i) => i + 1) };
  for (;;) {
    const next: Mapped = { s: "", from: [], to: [] };
    let start: number | null = null;
    for (let at = 0; at < now.s.length;) {
      const [c, end] = formAt(now.s, at);
      start ??= now.from[at]!;
      for (let i = 0; i < c.length; i++) {
        next.from.push(start);
        next.to.push(now.to[end - 1]!);
      }
      if (c !== "") start = null;
      next.s += c;
      at = end;
    }
    if (next.s === now.s) return next;
    now = next;
  }
}

/** The text without the values, in whatever form they are written. */
function without(s: string, values: string[]): string {
  const forms = plain(s);
  const low = s.toLowerCase();
  const gone = new Uint8Array(s.length);
  for (const value of values) {
    // As it is too: next to other characters it can look like a part of something else.
    const raw = value.toLowerCase();
    if (low.length === s.length) {
      for (let at = low.indexOf(raw); at >= 0; at = low.indexOf(raw, at + 1)) gone.fill(1, at, at + raw.length);
    }
    const form = plain(value).s;
    if (form.length < SHORTEST - 1) continue;
    for (let at = forms.s.indexOf(form); at >= 0; at = forms.s.indexOf(form, at + 1)) {
      gone.fill(1, forms.from[at]!, forms.to[at + form.length - 1]!);
    }
  }
  let kept = "";
  for (let i = 0; i < s.length; i++) {
    if (gone[i] === 0) kept += s[i];
    else if (i === 0 || gone[i - 1] === 0) kept += GONE;
  }
  return kept;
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
  const rest = without(s, values.filter((v) => v.length <= s.length));
  return text(withoutPart(rest, values), max);
}
