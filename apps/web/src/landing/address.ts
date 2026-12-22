export type Address = { target: string; name: string } | { error: string };

const HINT = "for example shop.example.com";

/**
 * Reads a typed web address. A missing scheme becomes https://. Only clear mistakes are caught here:
 * whether the host exists and is public is the API's decision.
 */
export function readAddress(typed: string): Address {
  const text = typed.trim();
  if (!text) return { error: `Type the address of your site, ${HINT}.` };
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(text)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") {
    return { error: "Keepalive checks addresses that start with http:// or https://." };
  }
  const target = scheme ? text : `https://${text.replace(/^\/+/, "")}`;
  const wrong = { error: `That isn't a web address. Try one like the address in your browser, ${HINT}.` };
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return wrong;
  }
  // "ada@example.com" parses as a user name, and "shop" as a host.
  if (url.username || url.password || (!scheme && !url.hostname.includes("."))) return wrong;
  return { target, name: url.hostname.slice(0, 100) };
}
