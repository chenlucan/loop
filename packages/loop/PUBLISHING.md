# Publishing Loop at github.com/chenlucan/loop

This repository is a fork of OpenCode, so it carries OpenCode's own GitHub workflows (`.github/workflows`). OpenCode's deploy and release workflows check that they run in `anomalyco/opencode` and do nothing elsewhere, but others don't check:

- `triage-close-issues`, `triage-close-prs` and `triage-compliance-close` close issues and pull requests that don't follow OpenCode's contribution rules, on a schedule.
- `triage-contributor`, `triage-pr-standards`, `triage-slop` and `triage-close-linked` comment on or label new issues and pull requests.
- The `check-*` workflows run OpenCode's full CI on every push and pull request.

Don't edit those files: every OpenCode update you pull would conflict with the edits. Turn them off in GitHub instead, in this order, so none of them runs even once.

Run these as the `chenlucan` account (`gh auth login`, or `gh auth switch`).

## 1. Create the repository with Actions off

```bash
gh repo create chenlucan/loop --public --description "Run a team of AI agents on your project. Built on OpenCode."
```

```bash
gh api -X PUT repos/chenlucan/loop/actions/permissions -F enabled=false
```

## 2. Push the code as `main`

```bash
git remote add loop https://github.com/chenlucan/loop.git
```

```bash
git push loop loop-platform:main
```

Keep `upstream` (`anomalyco/opencode`) as a remote to pull OpenCode's updates later: `git fetch upstream && git merge upstream/dev`.

## 3. Turn Actions on and every OpenCode workflow off

Do this right after turning Actions on. Workflows that run on a push don't run for the earlier push, and the scheduled ones won't fire in the seconds between the two commands.

```bash
gh api -X PUT repos/chenlucan/loop/actions/permissions -F enabled=true
```

```bash
for f in .github/workflows/*.yml; do n=$(basename "$f"); [ "$n" = loop-desktop.yml ] || gh workflow disable "$n" -R chenlucan/loop; done
```

Check that only the Loop workflow is still active:

```bash
gh workflow list -R chenlucan/loop --all
```

Whenever an OpenCode update you merge adds a new workflow, disable it the same way.

## 4. Optional: signed and notarized macOS builds in CI

The Loop desktop workflow signs and notarizes the macOS app when these repository secrets are set (Settings → Secrets and variables → Actions):

| Secret | What |
|---|---|
| `LOOP_MACOS_CERT_P12` | Developer ID Application certificate, exported as `.p12` and base64-encoded |
| `LOOP_MACOS_CERT_PASSWORD` | The `.p12` password |
| `LOOP_NOTARY_APPLE_ID`, `LOOP_NOTARY_TEAM_ID`, `LOOP_NOTARY_PASSWORD` | Apple ID, team ID and app-specific password for notarization |

Without them, the workflow still builds unsigned apps for macOS, Linux and Windows. Run it from the Actions tab, or:

```bash
gh workflow run loop-desktop.yml -R chenlucan/loop --ref main
```

## Identity used in builds

| | Value |
|---|---|
| App name | Loop |
| macOS bundle ID, Windows family | `io.github.chenlucan.loop` |
| URL scheme | `loop://` |
| Site, docs and issue links | `https://github.com/chenlucan/loop` |
| Data folder | `rune-loop` (separate from OpenCode's) |

Change them in `packages/loop/desktop/package-mac.sh`, `package-mac-release.sh` and `.github/workflows/loop-desktop.yml` if the project moves.
