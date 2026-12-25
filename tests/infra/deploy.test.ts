import {
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, exec } from "./helpers";

const DEPLOY = join(ROOT, "infra/bootstrap/deploy.sh");

/** A KA_ROOT already on release /tmp/rel-old with tag sha-old. */
function deployedRoot(): string {
  const kaRoot = mkdtempSync(join(tmpdir(), "ka-deploy-"));
  writeFileSync(join(kaRoot, "release.env"), "KA_IMAGE_TAG=sha-old\n");
  symlinkSync("/tmp/rel-old", join(kaRoot, "current"));
  return kaRoot;
}

function deploy(kaRoot: string, fail?: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    KA_ROOT: kaRoot,
    KA_DEPLOY_DRY_RUN: "1",
  };
  if (fail) env.KA_DEPLOY_DRY_RUN_FAIL = fail;
  return exec("bash", [DEPLOY, "/tmp/rel", "sha-test"], { env });
}

describe("deploy.sh", () => {
  it("deploy runs migrations before the API starts", async () => {
    const kaRoot = mkdtempSync(join(tmpdir(), "ka-deploy-"));
    const { stdout } = await deploy(kaRoot);
    const compose = stdout
      .split("\n")
      .filter((l) => l.startsWith("docker compose -p keepalive "));
    const steps = [
      "pull",
      "up -d --wait db redis",
      "run --rm migrate",
      "run --rm db-roles",
      "up -d --wait --remove-orphans",
    ];
    expect(compose.map((l) => steps.find((s) => l.endsWith(` ${s}`)))).toEqual(
      steps,
    );
    for (const l of compose) {
      expect(l).toContain(
        // The release's own folder, not "current": otherwise a changed Caddyfile never reaches the container.
        "-f /tmp/rel/infra/compose/docker-compose.prod.yml",
      );
      expect(l).toContain(
        `--env-file ${kaRoot}/.env --env-file ${kaRoot}/release.env`,
      );
    }
    expect(readFileSync(join(kaRoot, "release.env"), "utf8").trim()).toBe(
      "KA_IMAGE_TAG=sha-test",
    );
  });

  it("a successful deploy switches the release", async () => {
    const kaRoot = deployedRoot();
    await deploy(kaRoot);
    expect(readFileSync(join(kaRoot, "release.env"), "utf8").trim()).toBe(
      "KA_IMAGE_TAG=sha-test",
    );
    expect(readlinkSync(join(kaRoot, "current"))).toBe("/tmp/rel");
  });

  it.each([
    ["pull", false],
    ["run --rm migrate", true],
    ["up -d --wait --remove-orphans", true],
  ])("a failed %s keeps the previous release", async (step, reUp) => {
    const kaRoot = deployedRoot();
    const err = await deploy(kaRoot, step).then(
      () => null,
      (e: { code: number; stdout: string }) => e,
    );
    expect(err?.code).toBe(1);
    expect(readFileSync(join(kaRoot, "release.env"), "utf8").trim()).toBe(
      "KA_IMAGE_TAG=sha-old",
    );
    expect(readlinkSync(join(kaRoot, "current"))).toBe("/tmp/rel-old");
    const lines = err!.stdout.trim().split("\n");
    expect(lines.at(-1)!.endsWith(" up -d --wait --remove-orphans")).toBe(reUp);
    if (reUp) expect(lines.at(-1)).toContain("-f /tmp/rel-old/infra/compose/docker-compose.prod.yml");
    expect(err!.stdout).not.toContain("image prune");
  });
});
