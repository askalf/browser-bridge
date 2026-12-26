// Cut a release from a dispatch: check that a commit is the one a release PR
// merged for this version, then create the vX.Y.Z tag on it.
//
//   TAG=v0.9.0 COMMIT=<full sha> node scripts/release-tag.mjs
//
// release.yml runs this before its build when it is dispatched with a commit.
// A pushed tag never comes through here. The rules are in problems(): every
// one of them is something the merged release PR already settled, so a
// dispatch can publish only what review let onto the default branch under
// that version. The release commit is the first one on the default branch's
// first-parent history where package.json says the version and CHANGELOG.md
// has its section: the commit a PR landed as, never one inside it, and never
// a later commit that says the version again. Both files, so a version that
// went up ahead of its changelog section is not a release yet. The script
// creates one lightweight tag. It never moves or deletes a tag.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractSection } from "./release-notes.mjs";

export const TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const SHA_RE = /^[0-9a-f]{40}$/;

/** The version a package.json text declares, or null. */
export function versionOf(packageJson) {
  try {
    const v = JSON.parse(packageJson).version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/** Why these facts do not allow the tag. Empty means it may be created. Pure. */
export function problems(f) {
  const out = [];
  if (!TAG_RE.test(f.tag ?? "")) out.push(`the tag ${JSON.stringify(f.tag ?? "")} is not vX.Y.Z`);
  if (!SHA_RE.test(f.commit ?? "")) out.push(`the commit ${JSON.stringify(f.commit ?? "")} is not a full 40-character sha`);
  if (out.length) return out;
  const version = f.tag.slice(1);
  if (f.ref !== `refs/heads/${f.defaultBranch}`) out.push(`dispatched from ${JSON.stringify(f.ref ?? "")}; a release is cut from the ${f.defaultBranch} branch`);
  if (f.shallow) out.push("the checkout is shallow, so the commit's history cannot be read");
  if (!f.onFirstParent) out.push(`${f.commit} is not on ${f.defaultBranch}'s first-parent history; a commit inside a merged PR is not the release commit`);
  if (!f.firstRelease) out.push(`no commit on ${f.defaultBranch}'s first-parent history has package.json at ${version} and a "## [${version}]" section in CHANGELOG.md`);
  else if (f.firstRelease !== f.commit) out.push(`${f.firstRelease} is the first commit on ${f.defaultBranch} with package.json at ${version} and its CHANGELOG.md section; that one is the release commit`);
  if (f.existing && f.existing !== f.commit) out.push(`${f.tag} already exists at ${f.existing}; a tag is never moved`);
  return out;
}

/**
 * Read the facts problems() judges. An input that is not a tag or a sha is
 * handed to neither git nor the API: problems() refuses it on its shape alone.
 */
export async function gather({ tag, commit, ref, defaultBranch, repo }, { git, api }) {
  const facts = { tag, commit, ref, defaultBranch, shallow: false, onFirstParent: false, firstRelease: null, existing: null };
  if (!TAG_RE.test(tag ?? "") || !SHA_RE.test(commit ?? "")) return facts;
  const head = `refs/remotes/origin/${defaultBranch}`;
  const lines = (out) => (out ?? "").split("\n").filter(Boolean);
  facts.shallow = (git(["rev-parse", "--is-shallow-repository"]) ?? "").trim() === "true";
  facts.onFirstParent = lines(git(["rev-list", "--first-parent", head])).includes(commit);
  // Oldest first, the first-parent commits that changed either file: the
  // first of them to hold both the version and its section is the release.
  const version = tag.slice(1);
  for (const sha of lines(git(["log", "--first-parent", "--reverse", "--format=%H", head, "--", "package.json", "CHANGELOG.md"]))) {
    if (versionOf(git(["show", `${sha}:package.json`]) ?? "") !== version) continue;
    if (!extractSection(git(["show", `${sha}:CHANGELOG.md`]) ?? "", version)) continue;
    facts.firstRelease = sha;
    break;
  }
  facts.existing = await api.tagCommit(repo, tag);
  return facts;
}

/** git's stdout, or null when it exits non-zero. No shell. */
export function runGit(args, cwd = process.cwd()) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

export function githubApi(token, fetchImpl = fetch) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "browser-bridge-release-tag",
  };
  const call = async (method, path, body) => {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  // What GitHub said, on one line, so a refusal explains itself in the log.
  const said = (r) => {
    const message = typeof r.json?.message === "string" ? r.json.message.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    return message ? `HTTP ${r.status}, ${JSON.stringify(message)}` : `HTTP ${r.status}`;
  };
  return {
    /** The commit a tag points at, or null when there is no such tag. */
    async tagCommit(repo, tag) {
      const ref = await call("GET", `/repos/${repo}/git/ref/tags/${tag}`);
      if (ref.status === 404) return null;
      if (ref.status !== 200 || !ref.json?.object?.sha) throw new Error(`reading ${tag}: ${said(ref)}`);
      if (ref.json.object.type !== "tag") return ref.json.object.sha;
      const annotated = await call("GET", `/repos/${repo}/git/tags/${ref.json.object.sha}`);
      if (annotated.status !== 200 || !annotated.json?.object?.sha) throw new Error(`reading the annotated ${tag}: ${said(annotated)}`);
      return annotated.json.object.sha;
    },
    async createTag(repo, tag, commit) {
      const made = await call("POST", `/repos/${repo}/git/refs`, { ref: `refs/tags/${tag}`, sha: commit });
      if (made.status === 201) return;
      // The job token has no workflows permission. The dispatch for 0.9.0 was
      // refused this way two merges after its commit, both of which had
      // changed .github/workflows.
      const hint = made.status === 403 ? `. If ${commit} and the default branch differ under .github/workflows, the job token may not put a ref there: dispatch before a merge changes them, or push the tag by hand` : "";
      throw new Error(`creating ${tag}: ${said(made)}${hint}`);
    },
  };
}

/** Exit code: 0 when the tag is at the commit afterwards, 1 when it is refused. */
export async function main(env, { git, api, log = console.log }) {
  const input = { tag: env.TAG, commit: env.COMMIT, ref: env.GITHUB_REF, defaultBranch: env.DEFAULT_BRANCH, repo: env.GITHUB_REPOSITORY };
  if (!input.repo || !input.defaultBranch) {
    log("::error::GITHUB_REPOSITORY and DEFAULT_BRANCH are required");
    return 1;
  }
  const facts = await gather(input, { git, api });
  const found = problems(facts);
  if (found.length) {
    for (const p of found) log(`::error::${p}`);
    return 1;
  }
  if (facts.existing === facts.commit) {
    log(`${input.tag} is already at ${input.commit}; nothing to create.`);
    return 0;
  }
  await api.createTag(input.repo, input.tag, input.commit);
  log(`Created ${input.tag} at ${input.commit}.`);
  return 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (!process.env.GITHUB_TOKEN) {
    console.error("::error::GITHUB_TOKEN is required");
    process.exit(1);
  }
  main(process.env, { git: runGit, api: githubApi(process.env.GITHUB_TOKEN) }).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`::error::${err.message}`);
      process.exit(1);
    },
  );
}
