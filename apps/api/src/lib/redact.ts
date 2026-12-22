/** A path for the log, without the token of a link. Express routes ignore letter case, so this must too. */
export const redactPath = (p: string): string =>
  p.replace(/^(\/hb\/|\/api\/v2\/ack\/)[^/]+/i, "$1[token]");
