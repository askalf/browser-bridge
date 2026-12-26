// scripts/release-tag.mjs: the rules a dispatched release must meet before the
// workflow creates its tag. The rules run against plain facts, then against a
// real throwaway git repository, then the workflow file is read for the wiring
// the rules depend on.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAG_RE, SHA_RE, gather, githubApi, main, problems, runGit, versionOf } from "../scripts/release-tag.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const good = () => ({ tag: "v1.2.0", commit: A, refName: "master", defaultBranch: "master", shallow: false, onDefault: true, versionAt: "1.2.0", versionBefore: "1.1.0", hasSection: true, existing: null });

test("the facts of a merged release commit allow the tag", () => {
  assert.deepEqual(problems(good()), []);
  assert.deepEqual(problems({ ...good(), existing: A }), [], "a tag already on the commit is not a problem");
  assert.deepEqual(problems({ ...good(), versionBefore: null }), [], "a parent with no package.json did not say the version");
});

test("each rule refuses on its own", () => {
  const one = (change, re) => {
    const found = problems({ ...good(), ...change });
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0], re);
  };
  one({ refName: "feature" }, /a release is cut from master/);
  one({ shallow: true }, /shallow/);
  one({ onDefault: false }, /is not on master/);
  one({ versionAt: "1.1.0" }, /says 1\.1\.0, not 1\.2\.0/);
  one({ versionAt: null }, /says nothing, not 1\.2\.0/);
  one({ versionBefore: "1.2.0" }, /tag the commit that set the version/);
  one({ hasSection: false }, /no "## \[1\.2\.0\]" section/);
  one({ existing: B }, /already exists at b{40}; a tag is never moved/);
});

test("a tag or commit of the wrong shape is refused before anything else is judged", () => {
  for (const tag of ["1.2.0", "v1.2", "v1.2.0-rc1", "v01.2.0", "v1.2.0\n::notice::x", "", undefined, "refs/tags/v1.2.0"]) {
    const found = problems({ ...good(), tag });
    assert.equal(found.length, 1, String(tag));
    assert.match(found[0], /is not vX\.Y\.Z/);
    assert.doesNotMatch(found[0], /\n/, "the message stays on one line");
  }
  for (const commit of ["abc1234", A.toUpperCase(), `${A}0`, "master", "HEAD", "", undefined, `${A}\n`]) {
    const found = problems({ ...good(), commit });
    assert.equal(found.length, 1, String(commit));
    assert.match(found[0], /not a full 40-character sha/);
    assert.doesNotMatch(found[0], /\n/);
  }
  assert.equal(problems({ ...good(), tag: "x", commit: "y" }).length, 2);
  assert.ok(TAG_RE.test("v0.9.0") && TAG_RE.test("v10.20.30") && SHA_RE.test(A));
});

test("versionOf reads a version and nothing else", () => {
  assert.equal(versionOf('{"version":"0.9.0"}'), "0.9.0");
  assert.equal(versionOf('{"version":9}'), null);
  assert.equal(versionOf('{"name":"x"}'), null);
  assert.equal(versionOf("not json"), null);
  assert.equal(versionOf(""), null);
});

test("gather hands a malformed input to neither git nor the API", async () => {
  const touched = [];
  const deps = { git: (a) => (touched.push(a), ""), api: { tagCommit: async () => (touched.push("api"), null) } };
  await gather({ tag: "v1.2.0; rm -rf", commit: A, refName: "master", defaultBranch: "master", repo: "o/r" }, deps);
  await gather({ tag: "v1.2.0", commit: "--upload-pack=x", refName: "master", defaultBranch: "master", repo: "o/r" }, deps);
  assert.deepEqual(touched, []);
});

// ---- a real repository: master 1.1.0 -> 1.2.0 (the release) -> a later commit, and a side branch ----

function repoFixture() {
  const upstream = mkdtempSync(join(tmpdir(), "release-tag-up-"));
  const dir = mkdtempSync(join(tmpdir(), "release-tag-"));
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (version, changelog, message) => {
    writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "x", version }));
    writeFileSync(join(upstream, "CHANGELOG.md"), changelog);
    g(upstream, "add", "-A");
    g(upstream, "commit", "-q", "-m", message);
    return g(upstream, "rev-parse", "HEAD");
  };
  g(upstream, "init", "-q", "-b", "master");
  const before = commit("1.1.0", "## [Unreleased]\n\n## [1.1.0] - a\n\n- old\n", "1.1.0");
  const release = commit("1.2.0", "## [Unreleased]\n\n## [1.2.0] - b\n\n- new\n\n## [1.1.0] - a\n\n- old\n", "release 1.2.0");
  writeFileSync(join(upstream, "later.txt"), "x");
  g(upstream, "add", "-A");
  g(upstream, "commit", "-q", "-m", "later");
  const later = g(upstream, "rev-parse", "HEAD");
  g(upstream, "checkout", "-q", "-b", "side", before);
  const side = commit("1.3.0", "## [1.3.0] - c\n\n- side\n", "side 1.3.0");
  g(upstream, "checkout", "-q", "master");
  const noSection = commit("1.4.0", "## [Unreleased]\n\n- not dated yet\n", "1.4.0 without a section");
  g(dir, "clone", "-q", upstream, ".");
  return { dir, upstream, before, release, later, side, noSection, clean: () => { rmSync(dir, { recursive: true, force: true }); rmSync(upstream, { recursive: true, force: true }); } };
}

test("against a real repository, only the commit that set the version passes", async () => {
  const r = repoFixture();
  try {
    const git = (args) => runGit(args, r.dir);
    const api = (existing = null) => ({ tagCommit: async () => existing });
    const facts = (tag, commit, existing) => gather({ tag, commit, refName: "master", defaultBranch: "master", repo: "o/r" }, { git, api: api(existing) });

    assert.deepEqual(problems(await facts("v1.2.0", r.release)), []);
    assert.match(problems(await facts("v1.2.0", r.later)).join("|"), /tag the commit that set the version/);
    assert.match(problems(await facts("v1.2.0", r.before)).join("|"), /says 1\.1\.0, not 1\.2\.0/);
    assert.match(problems(await facts("v1.3.0", r.side)).join("|"), /is not on master/);
    assert.match(problems(await facts("v1.4.0", r.noSection)).join("|"), /no "## \[1\.4\.0\]" section/);
    assert.match(problems(await facts("v1.2.0", B)).join("|"), /is not on master/, "a sha the repository does not have");
    assert.match(problems(await facts("v1.2.0", r.release, r.later)).join("|"), /a tag is never moved/);
  } finally {
    r.clean();
  }
});

test("main creates the tag once, creates nothing when refused, and nothing when it is already there", async () => {
  const r = repoFixture();
  try {
    const run = async (env, existing = null) => {
      const created = [];
      const lines = [];
      const code = await main(
        { GITHUB_REPOSITORY: "o/r", DEFAULT_BRANCH: "master", GITHUB_REF_NAME: "master", ...env },
        { git: (args) => runGit(args, r.dir), api: { tagCommit: async () => existing, createTag: async (...a) => created.push(a) }, log: (l) => lines.push(l) },
      );
      return { code, created, lines };
    };

    const ok = await run({ TAG: "v1.2.0", COMMIT: r.release });
    assert.equal(ok.code, 0);
    assert.deepEqual(ok.created, [["o/r", "v1.2.0", r.release]]);

    const there = await run({ TAG: "v1.2.0", COMMIT: r.release }, r.release);
    assert.equal(there.code, 0);
    assert.deepEqual(there.created, []);
    assert.match(there.lines.join("\n"), /already at/);

    for (const env of [
      { TAG: "v1.2.0", COMMIT: r.later },
      { TAG: "v1.2.0", COMMIT: r.release, GITHUB_REF_NAME: "side" },
      { TAG: "v1.3.0", COMMIT: r.side },
      { TAG: "v1.2.0", COMMIT: "master" },
      { TAG: "latest", COMMIT: r.release },
      { COMMIT: r.release },
      { TAG: "v1.2.0", COMMIT: r.release, DEFAULT_BRANCH: "" },
    ]) {
      const no = await run(env);
      assert.equal(no.code, 1, JSON.stringify(env));
      assert.deepEqual(no.created, [], JSON.stringify(env));
      assert.ok(no.lines.every((l) => l.startsWith("::error::")), no.lines.join("\n"));
    }
    const moved = await run({ TAG: "v1.2.0", COMMIT: r.release }, r.later);
    assert.equal(moved.code, 1);
    assert.deepEqual(moved.created, []);
  } finally {
    r.clean();
  }
});

test("the API client reads a lightweight or annotated tag, treats 404 as absent and fails on anything else", async () => {
  const calls = [];
  const fake = (routes) => async (url, init) => {
    calls.push([init.method, url.replace("https://api.github.com", ""), init.body ?? null]);
    const hit = routes[`${init.method} ${url.replace("https://api.github.com", "")}`] ?? { status: 404, json: {} };
    return { status: hit.status, json: async () => hit.json };
  };
  const light = githubApi("t", fake({ "GET /repos/o/r/git/ref/tags/v1.2.0": { status: 200, json: { object: { type: "commit", sha: A } } } }));
  assert.equal(await light.tagCommit("o/r", "v1.2.0"), A);
  const annotated = githubApi("t", fake({
    "GET /repos/o/r/git/ref/tags/v1.2.0": { status: 200, json: { object: { type: "tag", sha: B } } },
    [`GET /repos/o/r/git/tags/${B}`]: { status: 200, json: { object: { type: "commit", sha: A } } },
  }));
  assert.equal(await annotated.tagCommit("o/r", "v1.2.0"), A);
  assert.equal(await githubApi("t", fake({})).tagCommit("o/r", "v1.2.0"), null);
  await assert.rejects(githubApi("t", fake({ "GET /repos/o/r/git/ref/tags/v1.2.0": { status: 500, json: {} } })).tagCommit("o/r", "v1.2.0"), /HTTP 500/);

  calls.length = 0;
  await githubApi("t", fake({ "POST /repos/o/r/git/refs": { status: 201, json: {} } })).createTag("o/r", "v1.2.0", A);
  assert.deepEqual(calls, [["POST", "/repos/o/r/git/refs", JSON.stringify({ ref: "refs/tags/v1.2.0", sha: A })]]);
  await assert.rejects(githubApi("t", fake({ "POST /repos/o/r/git/refs": { status: 422, json: {} } })).createTag("o/r", "v1.2.0", A), /HTTP 422/);
});

test("the script only ever creates a ref: no update, no delete, no force", () => {
  const src = readFileSync(new URL("../scripts/release-tag.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /"(PATCH|PUT|DELETE)"/);
  assert.doesNotMatch(src, /force/i);
  assert.equal((src.match(/"POST"/g) ?? []).length, 1);
});

test("release.yml wires the tag job the way the rules assume", () => {
  const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const tagJob = yml.slice(yml.indexOf("\n  tag:\n"), yml.indexOf("\n  publish:\n"));
  assert.ok(tagJob.length > 0, "a tag job ahead of publish");
  assert.match(tagJob, /if: github\.event_name == 'workflow_dispatch' && inputs\.commit != ''/, "only a dispatch that names a commit");
  assert.match(tagJob, /permissions:\n\s+contents: write[^\n]*\n\s+runs-on:/, "contents: write is its only scope");
  assert.match(tagJob, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/, "the script comes from the default branch");
  assert.match(tagJob, /fetch-depth: 0/, "full history for the ancestry and parent checks");
  assert.match(tagJob, /persist-credentials: false/);
  assert.match(tagJob, /run: node scripts\/release-tag\.mjs\n/);
  assert.doesNotMatch(tagJob, /run:[^\n]*\$\{\{/, "inputs reach the script through env, never the shell line");
  for (const v of ["TAG: ${{ inputs.tag }}", "COMMIT: ${{ inputs.commit }}", "DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}"]) assert.ok(tagJob.includes(v), v);
  const publish = yml.slice(yml.indexOf("\n  publish:\n"));
  assert.match(publish, /needs: tag\n/);
  assert.match(publish, /if: \$\{\{ !cancelled\(\) && \(needs\.tag\.result == 'success' \|\| needs\.tag\.result == 'skipped'\) \}\}/, "publish runs after a pushed tag too, and not after a refused one");
  assert.match(yml, /\npermissions:\n  contents: read\n/, "the top-level token stays read-only");
});
