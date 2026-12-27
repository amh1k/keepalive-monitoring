// The API image (infra/docker/api.Dockerfile): it stays small, without build tools, and both commands find their files.
// Needs Docker; the first build takes a minute or two.
import { beforeAll, describe, expect, it } from "vitest";
import { ROOT, exec } from "./helpers";

const IMAGE = "keepalive-api:test";

describe("API image", () => {
  beforeAll(async () => {
    await exec("docker", ["build", "-q", "-f", `${ROOT}/infra/docker/api.Dockerfile`, "-t", IMAGE, ROOT], {
      maxBuffer: 16 * 1024 * 1024,
    });
  }, 10 * 60_000);

  it("is under 500 MB unpacked", async () => {
    // All layers together, so files copied or chowned twice count twice. About 370 MB, of which 250 is node:24-slim.
    const { stdout } = await exec("docker", ["history", "--human=false", "--format", "{{.Size}}", IMAGE]);
    const sizes = stdout.trim().split("\n").map(Number);
    expect(sizes.reduce((a, b) => a + b, 0) / 1e6).toBeLessThan(500);
  });

  it("has the runtime packages and no build tools", async () => {
    const { stdout } = await exec("docker", ["run", "--rm", IMAGE, "ls", "node_modules"]);
    const packages = stdout.trim().split("\n");
    expect(packages).toEqual(expect.arrayContaining(["@prisma", "bcrypt", "express", "pg"]));
    for (const tool of ["prisma", "typescript", "tsx", "vitest"]) expect(packages).not.toContain(tool);
  });

  // Without settings each command stops at its configuration, after Node has loaded every import.
  it.each(["index.js", "notifier/main.js"])("loads every module of %s", async (file) => {
    const run = exec("docker", ["run", "--rm", IMAGE, "node", `apps/api/dist/src/${file}`]);
    await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining("Invalid configuration") });
  });
});
