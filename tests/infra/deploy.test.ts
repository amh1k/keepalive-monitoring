import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, exec } from "./helpers";

describe("deploy.sh", () => {
  it("deploy runs migrations before the API starts", async () => {
    const kaRoot = mkdtempSync(join(tmpdir(), "ka-deploy-"));
    const { stdout } = await exec("bash", [join(ROOT, "infra/bootstrap/deploy.sh"), "/tmp/rel", "sha-test"], {
      env: { ...process.env, KA_ROOT: kaRoot, KA_DEPLOY_DRY_RUN: "1" },
    });
    const compose = stdout.split("\n").filter((l) => l.startsWith("docker compose -p keepalive "));
    const steps = ["pull", "up -d --wait db redis", "run --rm migrate", "run --rm db-roles", "up -d --wait --remove-orphans"];
    expect(compose.map((l) => steps.find((s) => l.endsWith(` ${s}`)))).toEqual(steps);
    for (const l of compose) {
      expect(l).toContain(`-f ${kaRoot}/current/infra/compose/docker-compose.prod.yml`);
      expect(l).toContain(`--env-file ${kaRoot}/.env --env-file ${kaRoot}/release.env`);
    }
    expect(readFileSync(join(kaRoot, "release.env"), "utf8").trim()).toBe("KA_IMAGE_TAG=sha-test");
  });
});
