import type { MonitorType } from "../api/types";

/** What the pages call the types whose target is host:port and not a URL. */
export const PORT_TYPES = { TCP: "Port (TCP)", TLS: "Certificate (TLS)" } as const;
export type PortType = keyof typeof PORT_TYPES;

export const isPortType = (type: MonitorType): type is PortType => type in PORT_TYPES;

/** The host of host:port, without an IPv6 address's brackets. Never new URL(): it reads "db.example.com:" as a scheme. */
export const hostOf = (target: string): string => (/^\[([^\]]*)\]/.exec(target) ?? /^([^:]*)/.exec(target))![1]!;

/** Whether the target is an address, which needs no DNS lookup. */
export const isIpTarget = (target: string) => target.startsWith("[") || /^\d+(\.\d+){3}$/.test(hostOf(target));

/** Every type by the name the monitor form gives it. */
export const TYPE_NAMES: Record<MonitorType, string> = { HTTP: "HTTP status", KEYWORD: "Keyword", ...PORT_TYPES, HEARTBEAT: "Cron job" };
