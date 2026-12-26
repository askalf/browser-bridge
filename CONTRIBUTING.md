# Contributing to browser-bridge

Thanks for your interest in improving **browser-bridge** — stealth headless
Chromium in a container that exposes the Chrome DevTools Protocol on port 9222,
so Playwright, Puppeteer, MCP browser tools, or any agent can connect to a
remote browser without bundling one. Part of
[Own Your Stack](https://github.com/askalf).

## Ground rules

- Be respectful. This project follows our [Code of Conduct](CODE_OF_CONDUCT.md).
- Found a security issue? **Do not open a public issue** — follow
  [SECURITY.md](SECURITY.md) to report it privately.

## Development setup

browser-bridge ships as a Docker image; the Node.js code (`launch.mjs`,
`cdp-proxy.mjs`, `session-broker.mjs`, the MCP server) is the runtime. You need
Node.js **22.12+** to run the unit tests, and Docker to build and boot the image.

```bash
git clone https://github.com/askalf/browser-bridge.git
cd browser-bridge
npm ci        # install from the frozen lockfile (no browser is downloaded)
npm test      # unit tests: cdp-proxy + session-broker + mcp-server

# Build and boot the actual image:
docker build -t browser-bridge:dev .
docker run -d --name bb --shm-size=512m -p 9222:9222 browser-bridge:dev
curl -sf http://127.0.0.1:9222/json/version   # CDP should answer
```

## Making a change

1. Branch off `master`.
2. Keep the change focused — one concern per PR.
3. Add or update unit tests for behavior changes to the proxy, session broker,
   or MCP server. A module imported by `launch.mjs` but never `COPY`'d into the
   image passes unit tests yet crashes at boot, so the CI boot smoke matters —
   run the image locally after Dockerfile changes.
4. If you touch anything that affects what a site sees (`launch.mjs`, `ua.mjs`,
   `client-hints.mjs`, Chromium/puppeteer versions, `stealth-score.mjs`), run the
   stealth battery. It gates a headline claim and must stay at or above the score
   floor.
5. Open a pull request against `master`.

## What CI requires

Every PR must pass these checks to merge:

- `unit-tests` — the cdp-proxy + session-broker + mcp-server suite
- `docker-build` — builds the image and runs a **boot smoke** (the container
  must actually start and reach "stealth Chromium running")
- `hygiene`: no em dash in added text, and no model identity or attribution
  trailer in the PR's commits or its description. Run `npm run hygiene` before
  pushing. A cloud coding session's GitHub proxy appends a credit line to every
  description the session writes, which fails this check while the PR is open.
  `pr-description-footer.yml` lists the PRs of this repository whose description
  ends with that line, hourly for those closed in the last week and on dispatch
  for the PR numbers given; it never edits a description, so the line comes off
  by hand. Fork PRs are skipped in both modes.
- `analyze (javascript-typescript)` — **CodeQL** static analysis
- `stealth` — the bot-detection battery, run when you touch the browser/launch
  files; **fails if the stealth score drops below the floor**

OpenSSF Scorecard and actionlint also run on the repo.

## Conventions

- GitHub Actions are **pinned to a commit SHA**, never a mutable tag. New or
  updated workflow steps must keep this.
- Commit messages: short imperative subject, with a wrapped body explaining the
  *why* when it isn't obvious.

## Releases

Releases are cut by pushing a `vX.Y.Z` tag: `release.yml` builds the multi-arch
image (linux/amd64 + linux/arm64) and pushes it to GHCR with a Sigstore build
attestation. A normal PR needs no release steps.

`release.yml` can also create the tag itself. Dispatch it from the default
branch with `tag` and the full sha of the release commit as `commit`:

```
gh workflow run release.yml -f tag=vX.Y.Z -f commit=<full sha>
```

`scripts/release-tag.mjs` refuses unless that commit is the first on the default
branch's first-parent history where `package.json` says the version and
`CHANGELOG.md` has its section: the commit the release PR landed as, not one
inside it and not a later one. It never moves a tag that exists. A release
that does not fit (a version re-cut from a later commit, as 0.8.0 was) is
still a tag pushed by hand. Whoever can dispatch a workflow here can cut a
release this way, and only of a version a merged release PR already declared.

Dispatch it straight after the release PR merges. The job token has no
`workflows` permission, and the dispatch for 0.9.0 was refused (HTTP 403) two
merges after its commit, both of which had changed `.github/workflows`.
