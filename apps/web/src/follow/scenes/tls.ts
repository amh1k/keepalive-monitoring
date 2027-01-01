import { isAddress } from "../round";

/*
 * Sources. TLS 1.3 is RFC 9846, which replaces RFC 8446: message flow section 2 and figure 1, ClientHello 4.2.2,
 * supported_versions 4.3.1, key_share 4.3.8, EncryptedExtensions 4.4.1, Certificate 4.5.1, CertificateVerify 4.5.2,
 * Finished 4.5.3, alerts 6.2 and 7.3. TLS 1.2 is RFC 5246, section 7.3, figure 1. SNI is RFC 6066, section 3, and its
 * encryption (ECH) RFC 9849. The probe is Go's crypto/tls with its defaults: TLS 1.2 and 1.3 (common.go), X25519MLKEM768
 * first (defaults.go), ALPN "h2, http/1.1" (net/http with ForceAttemptHTTP2), the certificate checked before
 * CertificateVerify is read, and alert 42 for every failed check (handshake_client.go, verifyServerCertificate).
 */

export type Part = { name: string; value: string; says: string };
export type Flight = {
  name: string;
  from: "probe" | "server";
  /** Encrypted on the way. */
  sealed: boolean;
  says: string;
  parts: Part[];
  /** How long it is on its way in the drawing. */
  ms: number;
  bad?: boolean;
};

export function handshake(host: string, until: string): Flight[] {
  const ip = isAddress(host);
  return [
    {
      name: "ClientHello", from: "probe", sealed: false, ms: 1700,
      says: "The first message offers what the probe supports. There is no shared key yet, so anyone on the way can read it.",
      parts: [
        { name: "Key share", value: "1,216 bytes", says: "The probe's public half of a key exchange. It combines two methods: X25519, and ML-KEM-768, which is designed to withstand quantum computers. An older kind (P-384, 97 bytes) is sent along for servers that don't know the first." },
        ip
          ? { name: "Server name", value: "no name", says: "The target is an address, so no name is sent here. The certificate must then list the address itself." }
          : { name: "Server name", value: host, says: "Called SNI. One server can hold many sites, and this says which certificate is needed. It is readable on the way. An extension, ECH, can hide it; the probe doesn't use it." },
        { name: "Protocols", value: "h2, http/1.1", says: "Called ALPN: the versions of HTTP the probe can use next. Choosing one here saves a trip later." },
        { name: "TLS versions", value: "1.3, 1.2", says: "The TLS versions the probe accepts. The server picks one. Older ones are refused." },
      ],
    },
    {
      name: "ServerHello", from: "server", sealed: false, ms: 1500,
      says: "The server picks a version and sends its own public half. With both halves exchanged, each side can compute the same secret.",
      parts: [
        { name: "Key share", value: "1,120 bytes", says: "The server's half of the key exchange. Someone who has read both halves still can't compute the secret. The Key tab shows why." },
        { name: "Version", value: "1.3", says: "The version the server picked. With 1.2 the order of messages is different: see the Versions tab." },
        { name: "Cipher", value: "AES-128-GCM", says: "How everything after this message is encrypted. This is an example: the server picks from the probe's list." },
      ],
    },
    {
      name: "EncryptedExtensions", from: "server", sealed: true, ms: 1000,
      says: "The first encrypted message. It holds the server's remaining choices.",
      parts: [{ name: "Protocol", value: "h2", says: "The server's answer to the ALPN list. h2 is HTTP/2, so the request will be sent in that form." }],
    },
    {
      name: "Certificate", from: "server", sealed: true, ms: 1100,
      says: "A signed statement that a public key belongs to a name. The probe checks it here, before reading on.",
      parts: [
        { name: "Name", value: host, says: "The certificate must list the host the probe asked for. Otherwise the check fails with TLS_HOSTNAME." },
        { name: "Valid until", value: until, says: "After this moment the certificate is refused with TLS_EXPIRED." },
        { name: "Issuer", value: "signed by a CA", says: "A CA, or certificate authority, checks who controls a name and signs the certificate. The Certificate tab follows the signatures." },
      ],
    },
    {
      name: "CertificateVerify", from: "server", sealed: true, ms: 900,
      says: "Certificates are public, so anyone can copy one. This message shows that the server also has the private key that belongs to it.",
      parts: [{ name: "Signature", value: "over all messages so far", says: "Made with the private key and checked with the public key in the certificate. It covers this handshake only, so an old one can't be used again." }],
    },
    {
      name: "Finished", from: "server", sealed: true, ms: 900,
      says: "A checksum over every message so far, made with the shared secret. If anything was changed on the way, it doesn't match.",
      parts: [{ name: "Checksum", value: "over all messages so far", says: "It also covers the two readable messages at the top, so changes to those are found too." }],
    },
    {
      name: "Finished", from: "probe", sealed: true, ms: 1100,
      says: "The same checksum from the probe's side. The handshake took one trip, and the probe doesn't wait for a reply to this.",
      parts: [{ name: "Checksum", value: "over all messages so far", says: "The server compares it with its own. Both sides have now seen the same handshake." }],
    },
    {
      name: "Request", from: "probe", sealed: true, ms: 1300,
      says: "The request goes out right behind Finished. The next step looks inside it.",
      parts: [{ name: "HTTP", value: "GET /", says: "The address of the page, the headers and later the answer are all encrypted. Someone on the way still sees the addresses, the host name from the first message, and how much is sent and when." }],
    },
  ];
}

/** The same handshake with an expired certificate: the probe stops at it and sends an alert. */
export function expiredHandshake(host: string, until: string): Flight[] {
  const [hello, reply, extensions, certificate] = handshake(host, until) as [Flight, Flight, Flight, Flight];
  return [
    hello, reply, extensions,
    {
      ...certificate, bad: true, ms: 1500,
      says: "The last valid day has passed, so the probe stops here. The server's remaining messages are not read.",
      parts: certificate.parts.map((p) => (p.name === "Valid until" ? { ...p, says: "This is in the past. The probe compares it with its own clock and refuses the certificate." } : p)),
    },
    {
      name: "Alert", from: "probe", sealed: true, bad: true, ms: 1500,
      says: "The alert gives the reason, and the probe closes the connection. No request is sent.",
      parts: [{ name: "Reason", value: "42, bad certificate", says: "TLS has number 45 for an expired certificate. Go's library, which the probe uses, sends 42 for every certificate it refuses." }],
    },
  ];
}

/* ---------- the key exchange with small numbers ---------- */

/** 5 to the powers 1 to 22 gives every number from 1 to 22 once when only the remainder after dividing by 23 is kept. */
export const P = 23;
export const G = 5;
export function powers(base: number, n: number): number[] {
  const out: number[] = [];
  for (let v = 1, i = 0; i < n; i++) out.push((v = (v * base) % P));
  return out;
}
export const power = (base: number, n: number) => powers(base, n).at(-1)!;
