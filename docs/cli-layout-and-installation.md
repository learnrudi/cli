# CLI layout and installation

The editable CLI lives at `RUDI/apps/platform/cli`. It produces the npm package
`@learnrudi/cli`. A user's `~/.rudi` is a separate directory for installed
capabilities and local state. Building this checkout does not replace an
already installed `rudi` command.

## Using Admin connectors

This source adds an opt-in connection to the RUDI gateway. Initial sign-in
requires a desktop browser on macOS or Linux, a configured public client and
an active account with tool grants. The router itself uses outbound HTTPS.
Only the CLI sign-in temporarily listens on the loopback address
`http://127.0.0.1:53683/callback`. The browser must run on the same device.

```sh
rudi connectors login
rudi connectors list
rudi connectors info hamilton-county-auditor
rudi connectors enable hamilton-county-auditor
rudi connectors enable cagis
rudi connectors connect brave-search work
rudi connectors enable brave-search
rudi connectors connect google-calendar work
rudi connectors enable google-calendar
rudi connectors use google-calendar work
rudi connectors disable cagis
rudi connectors disconnect brave-search work
rudi connectors logout
```

Run each example only for the capabilities you need. Finish browser setup
before enabling a provider. The browser signs in independently of the CLI.
Use the same RUDI account on every device. Choose a non-sensitive alias of
1–32 letters, digits, hyphens or underscores. Saving an existing alias replaces
its credentials. Connect again to renew or change them. Disconnect removes
RUDI's saved access. Revoke the provider grant separately if needed.

- `list` includes local installations separately. `list --json` returns the
  authenticated connector catalog. `info <id> --json` includes aliases and
  exact tool names. Use `rudi list stacks --json` for installed packages.
- Start a fresh router session after login or logout. Refresh MCP discovery
  after changing settings on any device. Some agent hosts require a new
  session. A grant alone leaves the original local tool in place.
- Discovery reserves an exact managed name, including after disabling.
  A remote failure, inactive connection or revoked grant blocks that route.
  The router neither retries nor selects another account. Other local tools
  remain available. A timeout can leave the outcome uncertain.
- The device stores a short-lived RUDI access token and reserved names in
  `$RUDI_HOME/state/connectors/session.json` with mode 0600. Keep the enclosing
  directory private. Provider keys and refresh tokens stay on the service.
  Sign in again on expiry. Logout removes the device session and leaves
  account preferences intact.
- Use `RUDI_ROUTER_LOCAL_ONLY=1` in an explicitly local process for recovery
  or scheduled jobs with their own configuration. The private Admin router
  must use this mode to prevent recursive routing. Keep service homes separate
  from interactive logins. Never copy a home directory across devices.

## Annotated repository tree

```text
RUDI/                                  Workspace; not a parent Git repository
└── apps/
    └── platform/
        └── cli/                       This Git repository: @learnrudi/cli
            ├── src/                   Editable CLI and runtime implementation
            │   ├── index.js           Parses argv and dispatches CLI commands
            │   ├── commands/          Command validation, orchestration, output
            │   ├── connectors/              Browser login, device session, hosted client and routing
            │   ├── agent-host/        Native host adapters and launch/workspace lifecycle
            │   ├── daemon/            Local HTTP routes and daemon lifecycle
            │   ├── contracts/         Source of the daemon OpenAPI contract
            │   ├── native-skills/     Native host skill metadata/rendering
            │   ├── utils/             CLI-local process and instruction helpers
            │   ├── __tests__/         CLI unit and end-to-end tests
            │   ├── router-mcp.js      MCP routing to installed stacks
            │   ├── router-settings.js Router settings validation/loading
            │   ├── router-results.js  Durable late-result persistence helper
            │   ├── runtime-inspection.js  Runtime discovery helpers
            │   └── packages-manifest.json Checked-in package bootstrap metadata
            ├── packages/              Shared libraries bundled into the CLI
            │   ├── core/              Resolve, install/remove, locks, shims, index
            │   ├── env/               Paths, platform, local discovery
            │   ├── manifest/          Package schema parsing and validation
            │   ├── mcp/               MCP configuration and router utilities
            │   ├── registry-client/   Registry lookup and verified downloads
            │   ├── runner/            Process execution and streaming
            │   ├── secrets/           Secret storage and resolution
            │   ├── utils/             Argument parsing and help
            │   ├── db/                Legacy Studio compatibility; retained separately
            │   ├── .gitignore         Package-local ignore rules
            │   └── README.md          Package responsibilities and retirement boundary
            ├── scripts/               Test, build-support, contract, debt/release checks
            │   ├── run-tests.js        Node test runner and native-runtime selection
            │   ├── agent-debt-runner.mjs  Repository scanner entrypoint
            │   ├── agent-debt-scan.cjs Packaged scanner implementation
            │   ├── generate-manifest.js  Refresh bootstrap metadata from registry
            │   ├── generate-daemon-openapi.js  Regenerate daemon contract JSON
            │   └── validate-publish-runtime.mjs  Check trusted-publishing npm support
            ├── docs/                  Current guides and historical engineering evidence
            │   ├── adr/               Architectural decisions
            │   ├── daemon/            Generated OpenAPI JSON
            │   ├── swe-compliance/    Dated change and verification records
            │   ├── cli-layout-and-installation.md  This guide
            │   ├── frontier-agent-hosts.md  Native host integration reference
            │   ├── rudi-local-daemon-architecture.md  Local service architecture
            │   └── public-readiness-checklist.md  Historical June readiness plan
            ├── dist/                  Tracked release bundles generated from src/
            ├── node_modules/          Local, reinstallable development dependencies
            ├── .github/workflows/     CI quality and publication workflows
            │   ├── quality.yml        Tests, reproducible build, debt, package checks
            │   ├── publish-npm.yml    CLI npm publication
            │   └── publish-mcp-npm.yml MCP workspace-package publication
            ├── .git/                  Repository history and worktree metadata
            ├── .claude/               Optional ignored workstation agent settings
            ├── .debt-scan.json        Repository debt-scan policy
            ├── .gitignore            Ignore rules; not a deletion policy
            ├── AGENTS.md             Engineering instructions and boundaries
            ├── CLAUDE.md             Claude-specific entry instructions
            ├── package.json          Version, executable, scripts, dependencies, pack list
            ├── pnpm-workspace.yaml   Workspace membership and build approvals
            ├── pnpm-lock.yaml        Reproducible dependency resolution
            ├── README.md             Public installation and usage entrypoint
            └── LICENSE               Package license
```

Tests live beside their owning code under `src/__tests__` inside workspace
packages too. There is no separate root `tests/` directory.

`dist/` is tracked despite the ignore rule: CI compares rebuilt bundles with
the checked-in distribution. Keep it. `node_modules/` is recreatable, but
removing it only forces the next development command to reinstall dependencies.

Ignored `.agent-scans/` may be regenerated by the debt runner when logging is
enabled. The October 15 cleanup removed its old generated history and empty
`tmp/`, `src/adapters/`, and `.rudi/worktrees/` directories on the primary Mac.
The ignored CLI `_archive/` was preserved under the workspace's
`_archive/2026-10-15-cli-folder-cleanup/`, outside active source.

## From source to a user's command

```text
src/index.js + active packages/*
  └─ pnpm build → dist/index.cjs
src/router-mcp.js + its imports
  └─ pnpm build → dist/router-mcp.js
src/packages-manifest.json
  └─ pnpm build → dist/packages-manifest.json
src/agent-host/task-custody-worker.js + task-capsule-worker.js
  └─ pnpm build → dist/task-custody-worker.cjs + dist/task-capsule-worker.cjs
native task-audit helper
  └─ scripts/build-task-audit.mjs → dist/task-audit-darwin

npm package: package.json files allowlist + npm's standard metadata/license files
  └─ npm install -g @learnrudi/cli
      ├─ <npm-prefix>/lib/node_modules/@learnrudi/cli/  (macOS/Linux)
      └─ <npm-prefix>/bin/rudi → package's dist/index.cjs
          ├─ dispatches to command implementations bundled from src/commands/
          └─ reads/writes the selected RUDI home (normally ~/.rudi)

installed stacks/skills/runtimes/tools
  └─ ~/.rudi/...             Downloaded separately as requested
      └─ ~/.rudi/bins/...    Optional command shims and MCP router entrypoint
```

The package includes the task workers, native audit helper and
`scripts/verify-sqlite-teardown.mjs` as well as the CLI/router bundles. Its exact
payload is defined by `package.json` and verified with `npm pack --dry-run`.
The stable npm workflow runs on macOS, checks both arm64 and x86_64 slices
of the executable, and compares the ten packed files with an explicit allowlist.
It publishes that tarball to `latest` only for a matching, unpublished stable version.
The universal build does not expand task containment beyond the qualified
Darwin 24 x64 host. Local non-macOS builds omit the native helper.
It does not ship the source tree, workspace `packages/db`, tests, other
development scripts, archives, or your installed stacks, credentials, and data.
Production dependencies are installed by npm. `better-sqlite3` remains required
by the current Agent Host launch store even though the older database package
is isolated.

To trace a command, start with `package.json`'s `bin` field, then
`src/index.js`, the matching `src/commands/` file, and the workspace library it
imports. For example, `rudi install` reaches core installation/registry/shim
logic; `rudi run` reaches the runner; MCP clients invoke the separate router.

## Registry stack delivery and recovery

A schema `"2"` index can include `inventory` on each official stack package.
Version 1 lists files in strictly increasing JavaScript string order, relative
to `catalog/stacks/<slug>`. Each record contains exactly `path`, byte `size`
and a lowercase hexadecimal `sha256`. The list includes the original
`manifest.json`. A stack can contain up to 4,096 files, 32 MiB per file and
128 MiB total. Unsafe paths, case collisions, file/directory conflicts and
unsupported inventory formats fail before delivery. Each path segment must
start with an ASCII letter, digit or underscore. It can also contain periods
and hyphens after the first character, cannot end in a period and has a
255-character limit. Hidden entries, local state, secret files, dependency
directories and generated paths such as `src/build/` are excluded.

An official stack package in the index can also declare `executablePaths`.
When present, it is a nonempty sorted list of unique paths in that inventory.
Keep it out of authored manifests. Registry derives the list from tracked
executable scripts. The CLI verifies the bytes and requires a shebang with
an absolute interpreter path. It creates only those scripts with mode
`0755` on POSIX, subject to the process umask. Other downloaded files are
regular nonexecutable files. Local source permissions do not override the
index. Files from older indexes receive no execute bits at download.

The CLI reads the index from the configured registry. It downloads official
files from `https://raw.githubusercontent.com/learnrudi/registry/main/` with
encoded path segments and a 30-second timeout per request. It rejects redirects,
partial responses and byte mismatches. A changed file on `main` can interrupt
an install. Rerun the command to refresh the index. The hashes check consistency
with the selected index. They do not authenticate its publisher. An explicit
GitHub tree URL continues to use its own commit-pinned download and script policy.

For a local registry, regenerate its index after editing stack files and run
the following from a shell with the intended RUDI home selected.

```bash
USE_LOCAL_REGISTRY=true RUDI_REGISTRY_ROOT=/path/to/registry rudi install stack:demo
```

Replace `demo` with an indexed stack. The explicit root takes precedence over
cached and auto-discovered indexes. Searches refresh the cache under the
selected RUDI home. Read-only lookups with `persist: false` leave that cache
untouched. An unavailable explicit index stops
resolution. The CLI checks local inventory bytes and refuses symbolic links.
Unlisted assets and prepared dependencies from the source checkout stay out
of the download. Dependency installation can still require network access.

**Transition for older schema 2 indexes.** Directory enumeration requires
both `inventory` and `executablePaths` to be absent. Local enumeration and
remote GitHub Contents listings use the same file and byte limits, with
at most 256 directories including the
root and 32 nested levels. Remote listings must be smaller than 1,000 entries
and at most 4 MiB each. The CLI ignores dependency directories, private files
and generated state before reading their contents. This compatibility path
accepts legacy `dist/` directories. It reads listed portable files as bytes
and checks sizes when provided. Failed listings or
file reads stop installation. This mode lacks a trusted file list and SHA-256
coverage. A malformed or mismatched inventory never activates it.

**Replacement and locks.** The installer prepares dependencies in
`stacks/.<slug>.install-lock/next` under the RUDI home. The command retains
the previous tree through build, entrypoint checks, registration and MCP
discovery. Missing credentials can defer discovery. A stack required by a
skill goes through the same build and entrypoint checks in staging before
its lock is written. For example, `rudi install skill:github --no-sync-skills`
can build the required GitHub stack even when native skill sync is disabled.

The stack lock records the verified inventory version, file count and
SHA-256 of compact JSON with
fields ordered as `version, files` and `path, size, sha256`. Its separate
`checksum` covers the installed tree after manifest normalization and build
and tracks POSIX executability. New catalog stack locks use
`catalog-stack-v1`. Dependency directories such as `node_modules` and
virtual environments stay outside this checksum and the source receipt.

**User data on replacement.** By default the CLI copies `runs/` to
`state/stacks/<slug>/runs/` before tool discovery. Directories can merge,
but a file collision stops replacement. The original runs stay in the backup
until activation commits. Allow space for the copies during installation.
Use `rudi update stack:demo --preserve-state` to keep runs inside the stack.
The following local paths stay under the install root and are excluded from
the catalog stack checksum.

- `databases.json` for Notion, plus `accounts/`, `state.json`, `token.json`,
  `credentials.json`, `secrets.json` and `config.local.json`
- `.env` and `.env.*` except the exact name `.env.example`
- `.chrome-profiles/` and `.state/`
- `output/`, `outputs/`, `downloads/` and `clips/`

The CLI copies retained state before activation, keeping originals for
rollback. A package cannot add to that list or supply files in those paths.
Use a separate data directory for other persistent files. A stale or missing
lock, unverified local changes, a state collision or an unsafe state copy
can stop replacement even with `--force`. Preserve the old tree, review the
differences and reconcile it with the previously installed version before
retrying. Unknown checksum modes stop replacement.

**Legacy environment templates.** Older clients included the root
`.env.example` in the package checksum. The CLI verifies it with the
previous code and leaves it behind after a successful upgrade. An edited,
missing or unexpected template stops replacement. Private files such as
`.env` and `.env.local` stay in place alongside user data such as Notion's
`databases.json`. New inventory and legacy listing downloads both exclude
hidden environment files, including the template.

**Recovering an older install.** Some legacy CLI versions wrote a lock
before building. An untouched stack can therefore report unverified local
changes. A lock without a checksum mode is accepted when the previous
code checksum matches after excluding the reserved data paths. Neither
`--preserve-state` nor `--force` bypasses verification.

1. Stop using the stack while recovering it. Make a private backup outside
   the installation of the complete tree, its `locks/stacks/<slug>.lock.yaml`
   and `state/stacks/<slug>/` if present. Protect any local credentials.
2. Compare the tree with the exact prior version. If you can account for
   extra build output such as `dist/`, move just that output to a separate
   private location. Keep the original lock intact. The old stack may need
   that output to run.
3. Retry the update. On refusal, restore the set-aside files to their
   original paths before using the old stack again. If you cannot explain
   the changes or the lock is missing, keep the backup and old installation
   intact and resolve ownership before retrying. After success, verify your
   data and the new entrypoint before retiring any backup.

When replacement fails, the CLI restores the original package, runs, lock
and registration. Edits or deletions of the migrated copies during startup
do not affect those originals. Cleanup removes the copies it can still
identify and any directories it created that are now empty. Other files
and replacements at the same paths remain in place. Inspect any conflicts
before retrying. The CLI restores changed cached tools separately and reports
rollback errors. Related packages have separate transactions. The installer
cannot undo external side effects such as a stack writing to existing files
outside the installation.

If a process is interrupted, another install stops at the existing lock
directory. Inspect its `previous/` and `next/` trees and the active installation
before attempting recovery. There is no automatic crash recovery.

## Fresh installation procedure

Use a supported Node 22 or 24.22+ installation with npm. pnpm is needed only when
building the source checkout; the repository declares pnpm 10.22.0.

```bash
npm install -g @learnrudi/cli
rudi --version
rudi init --skip-downloads
rudi home
rudi install npm:typescript --with-shims
"$HOME/.rudi/bins/tsc" --version
rudi remove npm:typescript -y
```

`--skip-downloads` initializes directories/settings without claiming to provision
managed interpreters. Initialization also creates/updates the Codex managed
instruction block; use `--no-agent-instructions` to opt out.

For a fresh source build:

```bash
git clone https://github.com/learnrudi/cli.git
cd cli
pnpm install --frozen-lockfile
pnpm test
pnpm build
git diff --exit-code -- dist src/packages-manifest.json
npm pack --dry-run
node dist/index.cjs --version
```

This is a Git checkout/build workflow, not a claim that `npm install -g` from a
Git URL is supported. Test the generated tarball with `npm pack` and an isolated
npm install prefix to verify the source-to-package boundary.

## October 15, 2026 installation audit

This section preserves the October 15 observations. It is not a current
publication inventory. At the October 20 source review, Registry `main` already
selects Node 24.21.0; this CLI source requires Node 22 or 24.22+. The remaining
compatibility gap is the Node 24 minimum, not an unpublished move from Node 20.
See [the current installation guidance](../README.md#installation) and inspect
the installed package separately before a rollout.

Public npm version tested: **1.10.29**. Tests use empty temporary homes, separate
npm prefixes/caches/config files, an allowlisted environment, and a working
directory outside the source checkout. The existing RUDI bins and user
configuration are excluded. Node 24.21.0 and OS utilities were prerequisites
for this audit. The October 16 teardown correction below raises the current
Node 24 minimum to 24.22; it does not change what this earlier audit tested.
The same public package is installed independently as `hoff` on the primary Mac
and as `admin` over SSH on the admin Mac.

Verified on both hosts: npm installation, version/help, empty inventory before
installing a tool, home inspection, and TypeScript installation, execution, and
removal. The npm install
alone does not create `~/.rudi`. The published payload contains six files,
excluding its npm dependencies. No legacy `rudi.db` is created. A successful
`doctor` exit is only evidence for the checks it actually performs.

**Published 1.10.29 bootstrap defect (fixed in this checkout):** plain `rudi init` reports Node, Python, SQLite,
and ripgrep as missing from the registry, then prints success and exits 0. None
of those four managed packages is installed. The command still looks for the
old nested `index.packages.<kind>.official` layout; registry consumers elsewhere
use the current schema's package lookup helpers. It also collects failures
without returning a failing exit status. The original audit recorded this defect; the follow-up implementation replaces
that path with the shared verified installer and fails when setup is incomplete.

Follow-up regression tests cover schema-v2 bootstrap, checksum rejection,
missing registry entries, repeat/forced initialization, and opting into system
binary shims after a previous initialization.

**Published 1.10.29 inventory defect (fixed in this checkout):** after TypeScript installs and its shim runs
successfully, `rudi list --json` still returns `[]` on both hosts and in the
packed-source smoke. Dynamic npm tools live under `binaries/npm/<package>`;
the released listing path does not report this nested installation. Successful
empty-inventory checks before installation do not prove installed-package
inventory correctness. The follow-up now discovers this directory level in shared inventory,
preserves `npm:` IDs with binary classification, and tests inclusion followed
by absence after removal. It does not descend into dependencies or directory
symlinks, and rejects mismatched npm manifest identities.

This is clean user-state testing on two existing macOS hosts, not a new OS
account, VM, Linux/Windows run, or permission-isolation test. Provider login,
authenticated stacks, model execution, daemon startup, and Node 22 are outside
this smoke test. See the [audit ledger](swe-compliance/2026-10-15-cli-cleanup-and-fresh-install.md)
for command evidence, source-build results, database disposition, and review.

## Follow-up candidate verification

The unpublished candidate was built on each Mac and installed from its npm
tarball into a new temporary home/prefix/cache. Both hosts passed full
initialization, execution of Node/Python/SQLite/ripgrep and their shims,
idempotent reinitialization, TypeScript install/run/list/remove, and general
and binary-filtered inventory assertions. The tests also invoked the CLI after
putting the new shims first on PATH. These results validate the two CLI fixes;
they do not certify every command under the registry's default runtime.

**Public registry compatibility gap (candidate update prepared):** public `runtime:node` resolves to
20.10.0. The CLI declares Node 22/24 support; putting the managed Node shim first
on PATH therefore selects an unsupported major. The bootstrap package and its
checksum are valid, but the registry default needs its own update and native
dependency/daemon verification before claiming complete onboarding readiness.
No registry definitions or installed user environments were changed here.

See the [fix verification ledger](swe-compliance/2026-10-15-cli-onboarding-fixes.md)
for red/green commands, both-host evidence and publication status.

## Node 24 candidate follow-up

**Teardown correction (October 16):** the 24.21.0 candidate described below is
historical evidence, not the current adoption target. Node 24.22.0 fixes the
native cleanup regression reproduced by the Agent Host suite. Opening a database
once is insufficient acceptance: run the packaged SQLite teardown probe with
the exact selected runtime and dependency closure, followed by the full suite.
The isolated candidate does not replace the installed runtime or registry entry.
See [the teardown ledger](swe-compliance/2026-10-16-sqlite-teardown.md).

The companion registry change pins `runtime:node` to Node 24.21.0 using the
official Darwin/Linux arm64/x64 archives and SHA-256 values. The versioned
Node 20 entry remains available under its separate ID. These local commits
do not update the public registry or npm package.

Fresh-install verification uses the candidate index over loopback HTTP through
`RUDI_REGISTRY_URL`, with local-registry development mode disabled. Archive and
npm downloads still come from their public sources. The expanded smoke checks
require the installed Node and PATH shim to report 24.21.0, open an in-memory
SQLite database with the installed CLI's native dependency, and run a disposable
daemon on an ephemeral loopback port. Existing user services are untouched.

See the [Node 24 follow-up ledger](swe-compliance/2026-10-15-node24-fresh-install-and-commits.md)
for results and commit/publication state.

## 1Password references

Install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) and enable desktop integration. Verify that the intended account is active and that the CLI and router both have a trusted PATH containing `op`. To configure a stack's declared key, use its short installation name.

```sh
op --version
rudi secrets link github GITHUB_TOKEN 'op://Work/GitHub/token'
rudi secrets list
rudi index
```

The link saves the provider, target stack and reference in the active RUDI home's `secrets.json` (0600). Existing local strings keep their behavior. One entry per key is supported. Use `--force` only to replace an existing entry. Use `rudi secrets remove GITHUB_TOKEN --force` to unlink locally. Neither command edits 1Password. References can appear in shell history and process arguments. Prefer IDs for private names. Supported paths have vault, item, optional section and field segments using ASCII letters, digits, spaces, periods, underscores or hyphens. No query parameters.

Only `secrets link` creates a binding. `secrets set` saves a literal. Listing and readiness checks do not verify live access. `secrets get` exits with status 1 for links. Stack launch via the router, direct MCP, runner and OAuth resolves declared links via `op read --no-newline`. A wrong stack, failed lookup, empty value, NUL, timeout (60 seconds per reference) or oversized output (64 KiB) stops launch. The target receives a plaintext environment variable and must protect its own logs, outputs and children. This is a trusted local process boundary. It does not isolate malicious software or override ordinary inherited environment access.

Tool indexing omits linked values. Stacks must support discovery before authentication. Use the cache for linked stacks. Restart the router after rotating or removing links to replace pooled processes. Agent host credentials are separate. Optional metadata discovery uses `rudi install stack:1password` with a registry that includes the stack, operator and `binary:op`. No discovery package is needed to resolve links.

## Local skill links

Registry lookup and skill discovery share the same RUDI home. With
`RUDI_HOME` set, registry searches use `$RUDI_HOME/cache/registry.json`.
A temporary test home therefore has its own catalog cache.

Use the optional `$RUDI_HOME/skill-links.json` (default `~/.rudi/skill-links.json`)
to associate installed skills with stacks on this machine. Keep private names
out of registry manifests. For example, a locally installed review workflow
can appear alongside two stacks.

```json
{
  "schemaVersion": 1,
  "skills": {
    "skill:document-review": ["stack:ms-office", "stack:web-export"]
  }
}
```

Use package IDs for configured aliases. Each list contains unique stack IDs.
The CLI ignores links with a missing endpoint and rejects malformed settings.
The file must be a regular file of at most 1 MiB, with no symlink redirection.

- `rudi list skills --json` shows local links under `related.stacks`.
- `rudi list stacks --json` includes these IDs in `related.skills` and identifies
  the local additions in `related.localSkills`.
- `rudi which web-export` labels local additions separately from registry companions.

These links leave operator selection, required dependencies, installation,
updates and native sync unchanged. Removing a link only changes discovery.
