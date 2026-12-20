# Registry stack distribution verification · 2026-12-19

**Current evidence is in section 9.** Sections 0–8 document the initial
candidate and earlier review corrections. Retain their hashes for comparison.

## 0–1. Baseline and scope

High risk because the installer replaces executable code and can move user data.
CLI base `08501c818223ed354740d65642f9d42130e06d39` was clean on
`codex/registry-dist-1219`. The Platform manager owns integration, independent
review and worktree closeout for regdist-20261219, CLI attempt cli-1.
The approved interface (SHA-256 `f9ad8fe5daf3f39f1aa3c43f1b277e37e210c24afe1288ffa0e4dff0164f2dac`)
identifies Registry base `cc6d2e048cb2ac08343d4dc2bbc0c33aa6c7a0d7`.
Only the CLI checkout and synthetic registry inputs are in scope here.

The manual index, testing guidance, quick reference, co-pilot and horizontal
standards informed the following review slices.

1. Carry optional v1 inventory on schema 2 stacks through registry-client and
   core. Validate identity and paths, then verify original bytes before normalization.
   Share delivery checks across local and raw sources. Bound the legacy route.
2. Reuse the installer’s deferred replacement contract for registry stacks.
   Protect the old tree, lock and mutable state through preparation and validation.
   Keep pinned GitHub handling separate. Verify core and CLI paths with fixtures.
3. Update current install documentation and evidence. Review tracked build output
   separately. Run tests, build twice, package and run both debt gates.

The initial scan covered registry-client downloads, resolver projection, skill,
runtime and GitHub transactions, lockfile checksums, install and update commands.
Standardize the registry contract here. Unrelated package transactions have
different ownership rules and remain separate. No publication or remote changes
are authorized. Retain the worktree until the manager accepts the combined
snapshot and records disposition. Withhold both patches to roll back before release.

## 2–4. Regression tests and implementation

Each row lists the command used for both the failing test and the passing
rerun. Tests were added incrementally. The registry uses the exact approved
inventory shape and fixture bytes. Source files, the index, HTTP responses,
the operator skill and an executable MCP server are synthetic. No sibling
registry checkout is required.

| Command | Failures observed before the corresponding fixes | Passing behavior |
| --- | --- | --- |
| `node --test packages/registry-client/src/__tests__/unit/stack-inventory.test.js` | Invalid inventory accepted, Contents API used for inventory, corrupt body accepted, manifest identity unchecked, explicit local fixture fetched remotely, nested legacy file and listed size mishandled, index could inject GitHub source, direct manifest lookup accepted drift | Original lengths and hashes checked before normalization. Both raw and local sources use portable paths. Legacy delivery is bounded and independent of any listing URLs. |
| `node --test packages/core/src/__tests__/unit/registry-stack.test.js` | Inventory lost in resolution, invalid explicit index fell back, replacement attempted the populated destination, rollback left a migrated file, dependency lock lacked the receipt, concurrent update accepted, old outputs removed | Direct and transitive installs use staged files. Reversible state moves and exact prior lock bytes survive rollback. Existing root outputs survive successful replacement. |
| `node --test src/__tests__/unit/registry-distribution.test.js` | Missing entry lost the previous runs, post-build checksum invalid, failed discovery replaced cached tools, corrupt update replaced the untouched directory inode | Remote installation and local updates run the CLI dispatcher, build, registration, MCP initialization and tools/list. Failure checks cover the prior tree, config entry, cached tools, user state and lock. |
| `node --test packages/core/src/__tests__/unit/resolver-github-source.test.js` | Clean-home GitHub test requested an unmocked runtime index | The fixture now serves a separate registry runtime and verifies the pinned stack and operator source. |

The newer-cache check and injected dependency and lock failure checks passed
when added as supplemental coverage. Fake package managers record their real
working directory before failing in the stage. The lock test fails the pending
file rename. Both retain the installed tree. The install and update commands
reuse deferred transactions, and source receipts and installed checksums
have separate meanings. The current guide describes the limits and recovery.

After simplifying finalization and sharing source reads, this serial command
passed 162 tests with no skips.

```sh
node --test --test-concurrency=1 packages/registry-client/src/__tests__/unit/*.test.js packages/core/src/__tests__/unit/{registry-stack,installer-*,resolver-*}.test.js src/__tests__/unit/{registry-distribution,install-*,update-*}.test.js
```

## 5. Verification on local Darwin arm64

- Node 24.22.0 from the official Darwin arm64 archive passed SHA-256
  verification against the release checksum list. Archive digest
  `6a9724d9b50a5f22b4816cded441b5a8d9ddae546191a5e5b7efa5a5e2ee26d5`.
  pnpm 10.22.0 installed the frozen lockfile with a worktree-local store.
  The shell default Node 24.21.0 is below the CLI requirement.
- Used the supported runtime first on PATH, `RUDI_CLI_TEST_WRAPPER_ACTIVE=1`
  and disposable HOME, RUDI_HOME and TMPDIR. Initial in-repository temporary
  fixtures inherited project Git and module settings, breaking non-Git and
  CommonJS tests. Moving temporary data outside Git resolved those failures.
  A clean-home retry exposed the GitHub test's registry cache dependency.
  The final `pnpm test` passed 985 of 995 with zero failures and 10 existing
  skips covering native audit custody and native fixture compilation.
- Two `pnpm build` runs passed SQLite teardown, worker exit and 30 reopen
  checks. SHA-256 comparisons matched across all tracked distribution files
  and `src/packages-manifest.json`. Existing esbuild CommonJS warnings for
  `import.meta` in task audit, custody and capsule modules remain.
- `node dist/index.cjs --version` reported 1.11.0-rc.1.
  `RUDI_TEST_BUILT_CLI=1 node --test src/__tests__/unit/registry-distribution.test.js`
  passed all four tests against the actual bundle. The quality workflow repeats
  this after building. Hosted CI has not run here.
- An offline fixture loop called `resolveRegistryPackageForPlatform` for
  darwin-arm64, darwin-x64, linux-arm64, linux-x64 and win32-x64. Each kept
  stack inventory, rejected an unsupported download, selected an exact URL
  and rejected an invalid selected checksum. This checks selection logic only.
- `node scripts/agent-debt-runner.mjs --changed-since origin/main --no-log`
  and `--edited` with all 13 authored JS files reported no findings. RUDI
  `swe_debt_scan` with the pr-review profile reported 5 registry-client,
  5 core and 3 command files, zero errors, warnings or informational findings.
  The profile excludes generated bundles. Their verification used hashing,
  actual CLI execution and package comparison.
- `npm pack --dry-run` and offline `npm pack --ignore-scripts` contained the
  expected ten files. Both changed bundles compared byte-for-byte to their
  tar entries. Local tarball SHA-256
  `3ceaff157d30036c940cd3cddab810fd7a08af1176c5110e3cd7fa9c12b1dc1e`.
  `git diff --check` passed. The README link resolves to the guide heading.

## 6. Handoff and remaining gates

The working tree has three review slices. All changes remain unstaged.

- Registry delivery and tests under `packages/registry-client/src/` include
  `index.js`, `registry-contract.js`, `stack-inventory.js`,
  `__tests__/stack-fixture.js` and `__tests__/unit/stack-inventory.test.js`.
- Core under `packages/core/src/` includes `resolver.js`, `installer.js`,
  `lockfile.js`, `__tests__/unit/registry-stack.test.js` and
  `__tests__/unit/resolver-github-source.test.js`. Command paths are
  `src/commands/install.js`, `src/commands/update.js`,
  `src/__tests__/unit/registry-distribution.test.js`, `.github/workflows/quality.yml`,
  `README.md`, `docs/cli-layout-and-installation.md` and this record.
- Tracked build output is limited to `dist/index.cjs` and
  `dist/task-capsule-worker.cjs`. The worker change contains shared constants.

For each group, hash the sorted sequence of lines containing the lowercase
SHA-256 of each changed file, two spaces, repository-relative path and LF.
Exclude this evidence file. The 16 authored files have group SHA-256
`6a3432bb9156eee51dc27caf2c3bb1ca934e58d05c609bfbd6135c6f05dc17c0`.
The two generated files have group SHA-256
`229597a413da85e9202c24567be86de818cd0dc4c37dcfd6ea220fe052827677`.

**Ready for integration review.** The Platform manager owns real generated
index and full catalog qualification, including OpenCounter and the Projects
editor, independent review, and the worktree receipt after acceptance.
CLI-only fixtures cannot establish that every producer file ships, or that
other OSes, Node 22, authenticated providers or hosted services work. No
live provider validation, commits, pushes, remote sync, release or deployment.
Retain the CLI worktree and both change groups for review. No separate
consolidation work identified. Verify both sides again if the inventory
shape or the portable path rules change.

## 7. Installer review corrections · installer-fix-1

This section supersedes the initial CLI candidate and its handoff hashes.
The working branch and base were verified again before writing. All 19 files
matched the manager's saved patch
`ad81478bf34cd6182528372ac658beab20e5901318ed5d72fd989ca74b19bd19`.
The focus is both P1 issues and the three CLI P2 issues in the manager's
review. The Registry owner handles extraction selection and generation.
I compared the working producer's `src/catalog-artifacts.ts` (SHA-256
`a1e3dabafbf0cbc930e22b131796671889398789792c1e37f07cef1edd509096`)
and `src/catalog-source.ts`
(`2e8a33e20f7ebe0efa8571c430ed484978200a921b414826e7de05625badf619`).
The Notion and Google state layouts were checked against their catalog code.
Tests use synthetic state only.

### Failing cases and passing reruns

These are the same three test commands from sections 2–4, targeting
`registry-distribution.test.js`, `registry-stack.test.js` and
`stack-inventory.test.js`. Each was run with `node --test` during repair.
The final serial command in sections 2–4 passed all 180 tests.

| Behavior | Observed before repair | Verified after repair |
| --- | --- | --- |
| Registration rollback | Permanent EISDIR at the tool-cache temporary file kept v2 registration with v1 files. | Update and forced reinstall restore the prior command, configuration except its write timestamp, tools and lock bytes. The restored launch lists the original tool. A separate test reports three simultaneous restoration errors. |
| Local state | Default update lost databases.json. Replacement accepted a claim on an unexpected local file. A build could insert reserved files and ignored Git metadata could disappear. | Three real command variants retain Notion and Google data, hidden environment and profile data, outputs and the correct runs location. Changes to retained data during failed startup roll back. Unexpected files, Git metadata, build collisions, migration collisions and unknown lock modes stop replacement. Package state declarations cannot carry old code forward. |
| Legacy recovery | A legacy lock created before a build gave only the generic local changes error. | A fixture adds generated output after taking a legacy lock. Update and forced install refuse, retaining the original output, state, lock, registration and tools. After moving the identified output aside, an update succeeds without bypassing verification. |
| Skill dependency | Skill install succeeded without dist/index.cjs. A successful script producing no entry also got a lock. | The dependency builds in staging and validates a regular file. Nonzero builds, missing output and directory entrypoints leave no stack, lock or installed skill. A successful install passes verification and a subsequent stack install. |
| File exclusions | Inventory accepted state.json and legacy enumeration read excluded files. | Both reject or omit private and generated paths before reading contents. Legacy delivery still handles dist and encoded filenames. |
| Executability | Malformed executablePaths passed selection. Both transports installed declared scripts as 0644. | Empty, malformed, duplicate, unsorted, absent-inventory, unknown and non-stack declarations fail. Local and simulated raw delivery launch a listed 0755 script subject to umask, leave a second script nonexecutable and roll back a bad shebang. Skill resolution retains the mode list. |

The red cases guided a shared build and entrypoint module in core, independent
rollback actions, one reserved-root policy shared by delivery, replacement and
checksums, and a common path filter. The stale-code test now installs the
obsolete file as part of the prior inventory. A separate test covers unexplained
local files. The current [recovery guide](../cli-layout-and-installation.md#registry-stack-delivery-and-recovery)
documents the new lock mode, the preserved roots and conservative legacy
recovery. Keep the old tree if previous build output cannot be accounted for.
The installer cannot undo external side effects, guarantee concurrent edits,
or recover automatically from process termination.

### Final command evidence

- The final `pnpm test` on Node 24.22.0 and pnpm 10.22.0 passed 1,003 of
  1,013 tests in 43 suites. There were zero failures, no cancellations and
  10 existing native custody and fixture skips. A disposable home and
  non-Git temporary directory isolated this run as in section 5.
- Two `pnpm build` runs passed SQLite teardown and matched SHA-256 across
  six tracked files, including the source package manifest. Only the two
  previously identified bundles differ from HEAD. The same esbuild warnings
  remain. The built CLI reports `1.11.0-rc.1`.
- `RUDI_TEST_BUILT_CLI=1 node --test src/__tests__/unit/registry-distribution.test.js`
  passed all 12 tests, comprising 11 command scenarios and a direct source
  test for simultaneous rollback errors.
- `npm pack --dry-run` and offline `npm pack --ignore-scripts` produced
  the expected 10-file inventory. Both changed bundles matched the extracted
  bytes using `tar xOf` and `cmp`. Tarball SHA-256
  `f8f1c5615a2669f07b76115515dbb3a8f507977291c03991bc0f3fbd964d941e`.
- The repository debt runner passed with `--changed-since origin/main --no-log`
  and `--edited` for all 15 source and test JS paths. RUDI `swe_debt_scan`
  with profile `pr-review` reported 5 registry, 7 core and 3 command files,
  with zero errors, warnings or informational findings. Generated bundles
  remain separate. `git diff HEAD --check` passed.

Compared with the earlier file list, core adds `packages/core/src/index.js`
and the new `packages/core/src/stack-build.js`. The other 19 paths remain.
Using the sorted digest procedure in section 6, the 18 authored files
excluding this record have SHA-256
`bd0606a7f3d0eab56961128cef57214b7eff9adf6a8145ec01be703535e51f37`.
The two tracked build files have SHA-256
`b3b6333bfd991ba5781fd4619e3f472995a5fe0c73aecfe5e16bd10e2fe0c3f9`.
All paths are unstaged. The manager owns independent confirmation, integrated
catalog and archive verification, review acceptance and worktree disposition.
No release or Admin adoption was attempted.

## 8. Legacy environment template · installer-fix-2

The manager identified a second cause of refusal in an older Notion install.
The original CLI explicitly downloaded the root `.env.example` and included
it in the installed checksum. The first correction treated every `.env.*`
file as mutable and omitted that shipped file from the upgrade check.
All 21 input hashes matched the saved first-pass patch
`e1773fb09e9ab0c6f553901562328079bc0253014df0ead4ee369399694b9cf4`.
The assigned worktree, base, owner and branch were unchanged.

**Red.** The following test wrote the original mode-free lock over a
synthetic installation including the template, verified it and then added
Notion data and private environment fixtures. Even after restoring the
original template, the CLI returned 1 with unverified local changes.

```sh
node --test --test-name-pattern='legacy shipped template' src/__tests__/unit/registry-distribution.test.js
```

**Green and refactor check.** One exact-name exception in the existing
`isStackStateRoot` predicate keeps the template in the checksum and out of
state migration. The new case passed in source and in the built CLI.
A local edit to that template still blocks replacement and preserves the
prior lock, tools and edit. Restoring the template allows the update.
The new installation retains `databases.json`, `.env`, `.env.local` and
`.env.example.local`, omits the old template and has a valid new lock.
The existing tests for hidden download paths, unverified changes and
pre-build locks still pass. No checksum fallback or additional state
migration code was introduced.

**Final proof.** The same isolated Node 24.22.0 and pnpm 10.22.0 setup
and commands from sections 2–7 yielded the following results.

- `pnpm test` passed 1,004 of 1,014 tests across 43 suites with zero
  failures or cancellations and 10 existing native fixture and custody skips.
- Serial focused suite passed 181 tests. The built suite passed 13 tests,
  comprising 12 command scenarios and one direct rollback helper test.
- Two builds matched across six tracked files and passed SQLite teardown.
  Existing esbuild CommonJS warnings remain. The new `dist/index.cjs`
  SHA-256 is `72a5595d9f738f06a539a12b24bd54c7f0feaaaa46a767e8ca7e8a63acc035e6`.
- Both npm pack checks reported 10 files. The offline archive SHA-256 is
  `2f0d83c3928c26f424058a046b295316bd7aa1994e0255143b00c93baf28ae33`.
  The CLI and task capsule bundles matched their archive entries.
- Both local debt commands and RUDI `swe_debt_scan` passed. Explicit coverage
  matched all 15 authored JS files, including new files, with zero findings.
  `git diff HEAD --check` passed.

Only `packages/registry-client/src/stack-inventory.js`,
`src/__tests__/unit/registry-distribution.test.js`, `README.md`,
`docs/cli-layout-and-installation.md`, this record and generated
`dist/index.cjs` changed relative to pass one. The 21 unstaged paths
against the base are unchanged. Section 6's sorted digest procedure gives
`54956227c1206a609c0614826bdf444c7c0ad0d88fe6e775dc25dba9add5c512`
for authored files excluding this record and
`c4f1d3efe6aa23da718196ccbceda15cd7989ac8fac4311a3169e2d7bc1187f9`
for generated files. The manager owns real old-client to new-client Notion
verification and acceptance. No release or external action was taken.

## 9. Migrated runs during failed activation · rollback-fix-1

Focused confirmation identified a P1 in the CLI rollback path. All 21 files
matched input patch `1a105737ac66a72662284213ca4e3aa40ede7d826e2f6e07653423b25dfee410`
on the assigned CLI branch and base before editing. This change covers
only the installer finding. Registry qualification is separate.

### Reproduction and fix

The regression launches a synthetic MCP server from the actual CLI. It writes
to the migrated `runs/user`, deletes a nested binary file, records the path it
used and exits 7. The preserved-state control writes to the installation copy.
All homes, files and registry responses are disposable fixtures.

```sh
RUDI_TEST_BUILT_CLI=1 node --test --test-name-pattern='MCP startup failure' src/__tests__/unit/registry-distribution.test.js
node --test --test-name-pattern='rollback leaves unrelated|rollback skips missing' packages/core/src/__tests__/unit/registry-stack.test.js
```

- **Red.** With the incoming bundle, forced installation restored
  `changed at startup` instead of `keep`. Update with a partial directory
  merge failed rollback with ENOENT on the deleted copy. The preserved-state
  control passed. A core regression also showed that rollback moved a new
  unrelated file into the restored installation. An intermediate cleanup
  rejected a replacement symlink and stopped before finishing.
- **Green.** The backup now retains original runs through activation. Copies
  are created exclusively and can merge into existing directories without
  replacing files. Failure restores the package and lock from the backup.
  Cleanup works backwards through entries created by the transaction. It
  checks file identity, skips missing or replaced entries and symlinked
  branches, and removes only empty directories it created.
- **Refactor verification.** Shared path checks and the final cleanup passed
  nine targeted tests covering the three CLI variants, partial merges,
  unrelated state, deleted and replaced copies, collision handling, successful
  migration and lock failure. The rebuilt CLI verified the exact original
  text and binary bytes, registration, lock, tools and unrelated state. The
  path marker confirmed writes at the external migration target in both
  default migration cases.

### Verification and handoff

Used Node 24.22.0 and pnpm 10.22.0 on Darwin arm64 with isolated homes,
as in section 5. The serial command from sections 2–4 passed 185 tests.
`pnpm test` passed 1,008 of 1,018 in 43 suites with zero failures,
zero cancellations and 10 existing native fixture and custody skips.
`RUDI_TEST_BUILT_CLI=1 node --test src/__tests__/unit/registry-distribution.test.js`
passed all 15 checks, including 14 command cases and one direct helper test.

Two `pnpm build` runs passed SQLite teardown and matched across all six
tracked outputs. Existing CommonJS warnings for `import.meta` remain.
`npm pack --dry-run` and `npm pack --offline --ignore-scripts` reported
10 files. Both changed bundles matched their archive bytes. SHA-256 of
the offline archive is
`71f55a7c684d4bbc67b1b89e12095ec92c1232ac8300d9f90e5cf2b40d94a70f`.
Both repository debt commands and RUDI `swe_debt_scan` passed with zero
findings. Explicit coverage matched all 15 authored JavaScript files,
including new files. The scoped groups reported 7 core, 5 registry-client
and 3 command files. `git diff HEAD --check` passed.

The 21 unstaged paths against the base are unchanged. Relative to the
input patch, this pass changes `packages/core/src/installer.js`,
`packages/core/src/__tests__/unit/registry-stack.test.js`,
`src/__tests__/unit/registry-distribution.test.js`, `README.md`,
`docs/cli-layout-and-installation.md`, this record and generated
`dist/index.cjs`. Section 6's sorted digest procedure gives
`ba7681b9289d6157bcf3c16976213a771471700c960c919f6eef4efa850356ed`
for authored files excluding this record and
`fa0ad18909878336cef995fafb7badc03dd801c9d91c8d2c57aed575a70f7e5e`
for generated files.

Migration requires space for the copies. Independent replacement files
may remain at the destination and require reconciliation before retrying.
There is no automatic crash recovery or general reversal of external
writes by launched processes. The manager owns independent confirmation
and acceptance. No commits, release or external actions were taken.

## 10. Explicit local index cache during integration

The coordinator rehearsed the corrected CLI on 5dcd93a5792a4dc603fc3c1e7446ecb7a898106d
against Registry f4c72ec452559d2b9df92a0e68bf5ba2df80dad5. Three existing
skill search tests failed because the new explicit-local branch returned
the correct index without persisting it. A new stack-inventory test
reproduced the stale cache after a persistent lookup. A separate environment
test matched the substring /cli in the temporary home name. Rerunning under
a neutral home required no test change.

Keep explicit index selection independent of cached metadata. Validate it
before writing to the selected home and honor persist false for read-only
calls. The older feature base also needs the registry client's workspace
environment dependency and the matching lock entry already present in
5dcd93a. These two files match upstream exactly. The current CLI guide
describes the observable cache policy.

Run `node --test packages/registry-client/src/__tests__/unit/{stack-inventory,skill-facets,registry-index}.test.js packages/env/src/__tests__/unit/env.test.js`
from Bash with isolated HOME and RUDI_HOME. All 57 cases passed on the newer
base, including the original three search tests. Two offline builds on
each base produced the same six tracked hashes per base. The CLI package
contained 10 files and all bundled bytes matched. RUDI swe_debt_scan
checked the 15 authored JS files against both 341-file graphs, zero
findings. The repository's changed-since and edited-list checks passed.
See the local registry-distribution initiative's release report for
final combined counts and patch identities.
