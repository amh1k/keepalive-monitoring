import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ROOT, exec, readYaml } from "./helpers";

const SCRIPT = join(ROOT, ".github/scripts/needs-deploy.sh");

// Answers `gh api --paginate <path>` from files: $FAKE_GH/<environment>.json or statuses-<id>.json,
// one JSON array per page. A missing file is an API error; <name>.fail fails after the output, as a
// request for a later page would.
const FAKE_GH = `#!/usr/bin/env bash
path=\${!#}
case $path in
  repos/o/r/deployments\\?environment=*) name=\${path#*environment=}; name=\${name%%&*} ;;
  repos/o/r/deployments/*/statuses*) name=\${path#*deployments/}; name=statuses-\${name%%/*} ;;
  *) exit 1 ;;
esac
cat "$FAKE_GH/$name.json" 2>/dev/null || { echo '{"message":"Server Error"}'; exit 1; }
[ ! -e "$FAKE_GH/$name.fail" ]
`;

let repo: string;
let api: string;
let clock: number;
let records: Record<"released" | "production", object[]>;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

function commit(files: Record<string, string | null>): string {
  for (const [name, text] of Object.entries(files)) {
    const path = join(repo, name);
    mkdirSync(dirname(path), { recursive: true });
    if (text === null) rmSync(path);
    else writeFileSync(path, text);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
}

/** Adds a deployment record a minute after the last one; the API lists the newest first. */
function record(environment: "released" | "production", sha: string, state = "success"): number {
  const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString().replace(".000", "");
  const id = 1000 + ++clock;
  records[environment].unshift({ id, sha, environment, created_at: at(clock) });
  writeFileSync(join(api, `${environment}.json`), JSON.stringify(records[environment]));
  const statuses = [
    { id: 2, state, created_at: at(clock) },
    { id: 1, state: "in_progress", created_at: at(clock) },
  ];
  writeFileSync(join(api, `statuses-${id}.json`), JSON.stringify(statuses));
  return id;
}

/** A complete deploy: the probes, vm and alerts jobs, then the record. */
function release(sha: string): number {
  for (let i = 0; i < 3; i++) record("production", sha);
  return record("released", sha);
}

async function needsDeploy(head = git("rev-parse", "HEAD")): Promise<{ out: string; reason: string }> {
  const { stdout, stderr } = await exec("bash", [SCRIPT, head], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${join(api, "bin")}${delimiter}${process.env.PATH}`,
      FAKE_GH: api,
      GITHUB_REPOSITORY: "o/r",
    },
  });
  return { out: stdout.trim(), reason: stderr };
}

describe("needs-deploy.sh", () => {
  let base: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "ka-needs-deploy-"));
    api = mkdtempSync(join(tmpdir(), "ka-fake-gh-"));
    clock = 0;
    records = { released: [], production: [] };
    mkdirSync(join(api, "bin"));
    writeFileSync(join(api, "bin/gh"), FAKE_GH);
    chmodSync(join(api, "bin/gh"), 0o755);
    for (const env of ["released", "production"]) writeFileSync(join(api, `${env}.json`), "[]");
    git("init", "-q");
    base = commit({ "main.go": "package main\n// one\n// two\n", "README.md": "a", "docs/a.md": "a", "docs/b.svg": "b" });
  });

  const expectSkip = async () => expect((await needsDeploy()).out).toBe("deploy=false");
  const expectDeploy = async (reason: string) => {
    const got = await needsDeploy();
    expect(got.out).toBe("deploy=true");
    expect(got.reason).toContain(reason);
  };

  it("skips when only documentation changed since the release", async () => {
    release(base);
    commit({ "README.md": "b" });
    commit({ "docs/a.md": null, "docs/new/p\u00fc \"q\"\n.png": "x", "odd\nname.md": "x" });
    await expectSkip();
  });

  it("skips when nothing changed since the release", async () => {
    release(base);
    await expectSkip();
  });

  it("deploys a code change, also when a documentation push follows it", async () => {
    release(base);
    commit({ "main.go": "package main\n// changed\n" });
    await expectDeploy("files other than documentation");
    commit({ "README.md": "b" });
    await expectDeploy("files other than documentation");
  });

  it.each(["failure", "waiting"])("deploys a documentation push after a deploy of code ended as %s", async (state) => {
    release(base);
    const code = commit({ "main.go": "package main\n// changed\n" });
    record("production", code, state);
    commit({ "README.md": "b" });
    await expectDeploy("started after the last complete deploy");
  });

  it("deploys when code was reverted after a half-applied deploy", async () => {
    release(base);
    const code = commit({ "main.go": "package main\n// changed\n" });
    record("production", code);
    record("production", code, "failure");
    git("revert", "--no-edit", code);
    expect(git("diff", "--name-only", base, "HEAD")).toBe("");
    await expectDeploy("started after the last complete deploy");
  });

  it("deploys after a partial re-run of the released commit", async () => {
    release(base);
    record("production", base, "failure");
    await expectDeploy("started after the last complete deploy");
  });

  it("deploys when the release record names a commit that production didn't get", async () => {
    release(base);
    record("released", commit({ "README.md": "b" }));
    await expectDeploy("for another commit");
  });

  it("deploys when there is no record", async () => {
    await expectDeploy("no complete deploy is recorded");
    record("production", base);
    await expectDeploy("no complete deploy is recorded");
  });

  it("deploys when the newest record is not a success", async () => {
    release(base);
    record("production", base);
    record("released", base, "failure");
    await expectDeploy("not a success (failure)");
  });

  it("deploys when any API call fails, also on a later page", async () => {
    const id = release(base);
    for (const name of ["released", "production", `statuses-${id}`]) {
      const fail = join(api, `${name}.fail`);
      writeFileSync(fail, "");
      await expectDeploy("can't be read");
      rmSync(fail);
      await expectSkip();
    }
    rmSync(join(api, "released.json"));
    await expectDeploy("can't be read");
  });

  it("deploys when the released commit is not in the repository", async () => {
    release("0123456789012345678901234567890123456789");
    await expectDeploy("is not in this repository");
  });

  it("finds the newest record on any page, in any order", async () => {
    release(base);
    const code = commit({ "main.go": "package main\n// changed\n" });
    // The newer production record is on the second page.
    appendFileSync(
      join(api, "production.json"),
      JSON.stringify([{ id: 5000, sha: code, environment: "production", created_at: "2026-01-02T00:00:00Z" }]),
    );
    commit({ "main.go": "package main\n// one\n// two\n" });
    await expectDeploy("started after the last complete deploy");
  });

  it("counts a file renamed from or to documentation as code", async () => {
    release(base);
    git("mv", "main.go", "main.md");
    git("commit", "-q", "-m", "c");
    await expectDeploy("files other than documentation");
    release(git("rev-parse", "HEAD"));
    git("mv", "main.md", "main.go");
    git("commit", "-q", "-m", "c");
    await expectDeploy("files other than documentation");
  });

  it.each(["apps/api/notes.md", "infra/compose/README.md", "docs.go", "apps/docs/a.ts", "x.md\n.go", "a\ndocs/x.md"])(
    "counts %j as code",
    async (name) => {
      release(base);
      commit({ [name]: "x" });
      await expectDeploy("files other than documentation");
    },
  );
});

// GitHub's expressions read as JavaScript here: only !, &&, ||, ==, != on strings and cancelled().
function evaluate(expression: string, github: object, needs: object, cancelled = false): boolean {
  return Boolean(new Function("github", "needs", "cancelled", `return ${expression}`)(github, needs, () => cancelled));
}

type Workflow = { jobs: Record<string, { if: string; needs: string[] }> };

describe("the workflow conditions", () => {
  const { deploy } = readYaml<Workflow>(".github/workflows/ci.yml").jobs;
  const { released } = readYaml<Workflow>(".github/workflows/deploy.yml").jobs;
  const push = { event_name: "push", ref: "refs/heads/v2" };
  const checks = deploy!.needs.filter((n) => n !== "changes");

  function deploys(changes: object, results: Record<string, string> = {}, github: object = push, cancelled = false) {
    const needs = Object.fromEntries(
      checks.map((n) => [n, { result: results[n] ?? (n === "e2e" ? "skipped" : "success"), outputs: {} }]),
    );
    return evaluate(deploy!.if, github, { ...needs, changes }, cancelled);
  }

  it("deploys unless the changes job says no", () => {
    expect(deploys({ result: "success", outputs: { deploy: "true" } })).toBe(true);
    expect(deploys({ result: "success", outputs: { deploy: "false" } })).toBe(false);
    expect(deploys({ result: "success", outputs: {} })).toBe(true);
    expect(deploys({ result: "failure", outputs: {} })).toBe(true);
  });

  it("never deploys when a check failed, on a pull request or after a cancel", () => {
    const changes = { result: "skipped", outputs: {} };
    for (const check of checks) {
      for (const result of ["failure", "cancelled"]) expect(deploys(changes, { [check]: result })).toBe(false);
    }
    expect(deploys(changes, {}, { event_name: "pull_request", ref: "refs/pull/1/merge" })).toBe(false);
    expect(deploys(changes, {}, { event_name: "push", ref: "refs/heads/main" })).toBe(false);
    expect(deploys(changes, {}, push, true)).toBe(false);
  });

  it("records a release only when every production job ran in this attempt", () => {
    const records = (probes: string, vm: string, alerts: string, run_attempt: string) =>
      evaluate(
        released!.if,
        { run_attempt },
        { probes: { outputs: { attempt: probes } }, vm: { outputs: { attempt: vm } }, alerts: { outputs: { attempt: alerts } } },
      );
    expect(records("1", "1", "1", "1")).toBe(true);
    expect(records("2", "2", "2", "2")).toBe(true);
    expect(records("1", "2", "2", "2")).toBe(false);
    expect(records("1", "1", "1", "2")).toBe(false);
  });
});
