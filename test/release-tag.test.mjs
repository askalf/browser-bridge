// scripts/release-tag.mjs: the rules a dispatched release must meet before the
// workflow creates its tag. The rules run against plain facts, then against a
// real throwaway git repository (a direct release commit, a release PR landed
// as a merge commit, a version said twice, a version ahead of its section),
// then the workflow file is read for the wiring the rules depend on.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAG_RE, SHA_RE, gather, githubApi, main, problems, runGit, versionOf } from "../scripts/release-tag.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const good = () => ({ tag: "v1.2.0", commit: A, ref: "refs/heads/master", defaultBranch: "master", shallow: false, onFirstParent: true, firstRelease: A, existing: null });

test("the facts of a merged release commit allow the tag", () => {
  assert.deepEqual(problems(good()), []);
  assert.deepEqual(problems({ ...good(), existing: A }), [], "a tag already on the commit is not a problem");
});

test("each rule refuses on its own", () => {
  const one = (change, re) => {
    const found = problems({ ...good(), ...change });
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.match(found[0], re);
  };
  one({ ref: "refs/heads/feature" }, /a release is cut from the master branch/);
  one({ ref: "refs/tags/master" }, /a release is cut from the master branch/);
  one({ ref: "master" }, /a release is cut from the master branch/);
  one({ ref: undefined }, /a release is cut from the master branch/);
  one({ shallow: true }, /shallow/);
  one({ onFirstParent: false }, /not on master's first-parent history/);
  one({ firstRelease: null }, /no commit on master's first-parent history has package\.json at 1\.2\.0 and a "## \[1\.2\.0\]" section/);
  one({ firstRelease: C }, /c{40} is the first commit on master with package\.json at 1\.2\.0 and its CHANGELOG\.md section/);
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
  await gather({ tag: "v1.2.0; rm -rf", commit: A, ref: "refs/heads/master", defaultBranch: "master", repo: "o/r" }, deps);
  await gather({ tag: "v1.2.0", commit: "--upload-pack=x", ref: "refs/heads/master", defaultBranch: "master", repo: "o/r" }, deps);
  assert.deepEqual(touched, []);
});

// ---- a real repository ----
// master, first-parent, oldest first:
//   before    1.1.0
//   release   1.2.0, a direct commit
//   later     still 1.2.0
//   merge     1.3.0, a merge commit of a release branch (bump, then fix)
//   noSection 1.4.0 with no changelog section, ever
//   five      1.5.0
//   six       1.6.0
//   revert    1.5.0 again
//   ahead     1.7.0 in package.json, no section yet
//   dated     1.7.0 gets its section
// and off to the side: `side` (1.9.0, never merged).

function repoFixture() {
  const upstream = mkdtempSync(join(tmpdir(), "release-tag-up-"));
  const dir = mkdtempSync(join(tmpdir(), "release-tag-"));
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const sections = (...versions) => "## [Unreleased]\n\n" + versions.map((v) => `## [${v}] - x\n\n- ${v}\n`).join("\n");
  const commit = (version, changelog, message) => {
    writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "x", version }));
    writeFileSync(join(upstream, "CHANGELOG.md"), changelog);
    g(upstream, "add", "-A");
    g(upstream, "commit", "-q", "-m", message);
    return g(upstream, "rev-parse", "HEAD");
  };
  const touch = (file, message) => {
    writeFileSync(join(upstream, file), message);
    g(upstream, "add", "-A");
    g(upstream, "commit", "-q", "-m", message);
    return g(upstream, "rev-parse", "HEAD");
  };
  g(upstream, "init", "-q", "-b", "master");
  const before = commit("1.1.0", sections("1.1.0"), "1.1.0");
  const release = commit("1.2.0", sections("1.2.0", "1.1.0"), "release 1.2.0");
  const later = touch("later.txt", "later");

  g(upstream, "checkout", "-q", "-b", "side", before);
  const side = commit("1.9.0", sections("1.9.0"), "side 1.9.0");

  // A release PR of two commits, landed as a merge commit.
  g(upstream, "checkout", "-q", "-b", "release-1.3", later);
  const bump = commit("1.3.0", sections("1.3.0", "1.2.0", "1.1.0"), "bump to 1.3.0");
  const fix = touch("fix.txt", "the fix the release needs");
  g(upstream, "checkout", "-q", "master");
  g(upstream, "merge", "-q", "--no-ff", "-m", "release 1.3.0", "release-1.3");
  const merge = g(upstream, "rev-parse", "HEAD");

  const noSection = commit("1.4.0", sections("1.3.0"), "1.4.0 without a section");
  const five = commit("1.5.0", sections("1.5.0", "1.3.0"), "1.5.0");
  const six = commit("1.6.0", sections("1.6.0", "1.5.0", "1.3.0"), "1.6.0");
  const revert = commit("1.5.0", sections("1.5.0", "1.3.0"), "back to 1.5.0");
  const ahead = commit("1.7.0", sections("1.5.0", "1.3.0"), "1.7.0 ahead of its section");
  const dated = commit("1.7.0", sections("1.7.0", "1.5.0", "1.3.0"), "release 1.7.0");
  g(dir, "clone", "-q", upstream, ".");
  return { dir, before, release, later, side, bump, fix, merge, noSection, five, six, revert, ahead, dated, clean: () => { rmSync(dir, { recursive: true, force: true }); rmSync(upstream, { recursive: true, force: true }); } };
}

test("against a real repository, only the first first-parent commit with the version and its section passes", async () => {
  const r = repoFixture();
  try {
    const git = (args) => runGit(args, r.dir);
    const found = async (tag, commit, existing = null) =>
      problems(await gather({ tag, commit, ref: "refs/heads/master", defaultBranch: "master", repo: "o/r" }, { git, api: { tagCommit: async () => existing } })).join(" | ");

    assert.equal(await found("v1.2.0", r.release), "");
    assert.match(await found("v1.2.0", r.later), new RegExp(`^${r.release} is the first commit on master with package\\.json at 1\\.2\\.0`));
    assert.match(await found("v1.2.0", r.before), new RegExp(`^${r.release} is the first commit on master with package\\.json at 1\\.2\\.0`));

    // The merged release PR: only the merge commit is the release.
    assert.equal(await found("v1.3.0", r.merge), "");
    assert.match(await found("v1.3.0", r.bump), /not on master's first-parent history; a commit inside a merged PR/, "the bump inside the PR has the version and lacks the fix");
    assert.match(await found("v1.3.0", r.bump), new RegExp(`${r.merge} is the first commit on master with package\\.json at 1\\.3\\.0`));
    assert.match(await found("v1.3.0", r.fix), /not on master's first-parent history/);

    // A version said twice on master: the first time is the release, the revert is not.
    assert.equal(await found("v1.5.0", r.five), "");
    assert.match(await found("v1.5.0", r.revert), new RegExp(`^${r.five} is the first commit on master with package\\.json at 1\\.5\\.0`));
    assert.equal(await found("v1.6.0", r.six), "");

    // A version that went up before its section: the commit that adds the section is the release.
    assert.equal(await found("v1.7.0", r.dated), "");
    assert.match(await found("v1.7.0", r.ahead), new RegExp(`^${r.dated} is the first commit on master with package\\.json at 1\\.7\\.0`));

    assert.match(await found("v1.9.0", r.side), /not on master's first-parent history.*no commit on master's first-parent history has package\.json at 1\.9\.0/);
    assert.match(await found("v1.4.0", r.noSection), /^no commit on master's first-parent history has package\.json at 1\.4\.0 and a "## \[1\.4\.0\]" section in CHANGELOG\.md$/);
    assert.match(await found("v1.2.0", B), /not on master's first-parent history/, "a sha the repository does not have");
    assert.match(await found("v1.2.0", r.release, r.later), /a tag is never moved/);
    assert.match(await found("v7.0.0", r.release), /no commit on master's first-parent history has package\.json at 7\.0\.0/);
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
        { GITHUB_REPOSITORY: "o/r", DEFAULT_BRANCH: "master", GITHUB_REF: "refs/heads/master", ...env },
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
      { TAG: "v1.2.0", COMMIT: r.release, GITHUB_REF: "refs/heads/side" },
      { TAG: "v1.2.0", COMMIT: r.release, GITHUB_REF: "refs/tags/master" },
      { TAG: "v1.3.0", COMMIT: r.bump },
      { TAG: "v1.9.0", COMMIT: r.side },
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
  await assert.rejects(githubApi("t", fake({ "POST /repos/o/r/git/refs": { status: 422, json: {} } })).createTag("o/r", "v1.2.0", A), /creating v1\.2\.0: HTTP 422$/);
});

test("a refusal carries what GitHub said, on one line, and a 403 says what to do", async () => {
  const fake = (status, json) => async () => ({ status, json: async () => json });
  await assert.rejects(
    githubApi("t", fake(422, { message: "Reference already exists" })).createTag("o/r", "v1.2.0", A),
    /^Error: creating v1\.2\.0: HTTP 422, "Reference already exists"$/,
  );
  await assert.rejects(githubApi("t", fake(403, { message: "Resource not accessible by integration" })).createTag("o/r", "v1.2.0", A), (err) => {
    assert.match(err.message, /HTTP 403, "Resource not accessible by integration"/);
    assert.match(err.message, /differ under \.github\/workflows.*dispatch before a merge changes them, or push the tag by hand$/);
    return true;
  });
  await assert.rejects(githubApi("t", fake(500, { message: "a\nb\r\n::notice::c " + "x".repeat(400) })).tagCommit("o/r", "v1.2.0"), (err) => {
    assert.doesNotMatch(err.message, /[\r\n]/, "one line, whatever the body holds");
    assert.match(err.message, /^reading v1\.2\.0: HTTP 500, "a b ::notice::c x+"$/);
    assert.ok(err.message.length < 360);
    return true;
  });
  await assert.rejects(githubApi("t", fake(500, { message: { not: "text" } })).tagCommit("o/r", "v1.2.0"), /reading v1\.2\.0: HTTP 500$/);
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
  assert.ok(publish.includes("ref: ${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.ref }}"), "publish checks out the tag by its full ref, never a branch of the same name");
  assert.match(publish, /if: \$\{\{ !cancelled\(\) && \(needs\.tag\.result == 'success' \|\| needs\.tag\.result == 'skipped'\) \}\}/, "publish runs after a pushed tag too, and not after a refused one");
  assert.match(yml, /\npermissions:\n  contents: read\n/, "the top-level token stays read-only");
});
