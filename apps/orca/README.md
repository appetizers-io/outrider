# Outrider for Orca

Native [Orca](https://www.onorca.dev) plugin for [Outrider](https://github.com/appetizers-io/outrider). Watches GitHub PR activity using the `outrider` Go CLI and launches isolated PR review sessions directly in Orca worktrees.

## Features

- **PR Review Queue**: Scans watched GitHub repositories (`outrider crew scan`) for your PRs, mentions, review replies, and opt-in reactions (`👀`), with repository/group filtering and one-click clear pending.
- **Native Orca Worktree Sessions**: Fetches and verifies the exact PR head commit, creates an isolated Orca worktree launching your chosen agent directly (defaulting to Orca's configured default agent), reuses existing PR workspaces on new snapshots, and automatically links PRs to Orca's **Tasks → PRs** view (`in-review` status).
- **3-Tier Workflows & Triggers (`Global → Group → Per-Repo`)**: Configure triggers (`own_prs`, `opt_in`, `review_replies`, `mentions`) and ordered review workflows (`activity`, `ci_passed`, `discussions_resolved`) globally, per named group (e.g. `OCM`, `Appetizers`), or per repository via Form or YAML.
- **Concurrency & Lifecycle Tracking**: Enforces `maxSessions`, prevents duplicate launches for the same PR, and listens to `agent.status.changed` and `workspace.removed` events to release slots automatically.
- **Manual PR Review**: Paste any GitHub PR URL to capture (`outrider crew capture`) and launch a review immediately.
- **Standalone CLI Config Import**: Import watched repositories and workflow settings from `~/.config/outrider/config.yaml`.
- **MCP Server**: Contributes the `outrider` stdio MCP server (`outrider mcp --config-format crew`) to Orca-launched agents.

## Prerequisites

- [Orca](https://www.onorca.dev) `>= 1.4.276` with Plugins enabled (**Settings → Plugins**)
- `git` and authenticated [GitHub CLI](https://cli.github.com/) (`gh auth login`)
- `outrider` Go CLI on `PATH` or `~/.local/bin` — or install the SHA-256-verified pinned binary directly from the **Doctor** tab (**Install Outrider Runtime**)

## Installation

### From the Orca catalog (recommended)

```bash
orca plugin catalog add appetizers-io/outrider --json
orca plugin install appetizers-io.outrider --json
```

Future releases update automatically via **Settings → Plugins → Update** or `orca plugin update --all --json`.

### From a local checkout (development)

```bash
orca plugin dev load ./apps/orca --json
# Review the requested capabilities and re-run with the printed --approve <fingerprint>
orca plugin open local.outrider --panel outrider
```

### Verification

```bash
orca plugin types ./apps/orca
orca plugin validate ./apps/orca --json
orca plugin check ./apps/orca --json
orca plugin test ./apps/orca --json
```
