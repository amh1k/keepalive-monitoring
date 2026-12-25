// Helpers for the infra policy tests (docs/M3-PLAN Task 8). They need Docker.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";

export const exec = promisify(execFile);
export const ROOT = resolve(import.meta.dirname, "../..");
export const PROD_COMPOSE = resolve(ROOT, "infra/compose/docker-compose.prod.yml");
export const PROD_ENV = resolve(ROOT, "infra/compose/prod.env.example");
export const CADDY_IMAGE = "caddy:2.11.9-alpine";
export const COLLECTOR_IMAGE = "otel/opentelemetry-collector-contrib:0.167.0";

export type Port = { target: number; published?: string; host_ip?: string; protocol?: string };
export type Service = {
  image?: string;
  command?: string[];
  entrypoint?: string[];
  environment?: Record<string, string | null>;
  ports?: Port[];
  volumes?: { type: string; source?: string; target: string }[];
  network_mode?: string;
  restart?: string;
  logging?: { driver?: string; options?: Record<string, string> };
  profiles?: string[];
};
export type ComposeConfig = { name: string; services: Record<string, Service>; volumes?: Record<string, unknown> };

/** The production compose file as Docker resolves it, with the example env and every profile. */
export async function composeConfig(env: Record<string, string> = {}): Promise<ComposeConfig> {
  const { stdout } = await exec(
    "docker",
    ["compose", "-f", PROD_COMPOSE, "--env-file", PROD_ENV, "--profile", "tools", "config", "--format", "json"],
    { env: { ...process.env, ...env, KA_IMAGE_TAG: "sha-test" }, maxBuffer: 16 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as ComposeConfig;
}

export function readYaml<T = unknown>(path: string): T {
  return parse(readFileSync(resolve(ROOT, path), "utf8")) as T;
}

/** The user name in a postgres:// URL. */
export function dbUser(url: string): string {
  return decodeURIComponent(new URL(url).username);
}
