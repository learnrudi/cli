# 1Password approval window

Codex task op-timeout-1219. Bases CLI ca53fee and registry fc2c086. Preserve both worktrees for review through rollout. Credential boundary change limited to timing. Keep the current operation, no automatic retry or credential migration.

- Prove 60 seconds for op read and discovery, sharing a single status budget. Allow 65 seconds at the router for delivery while retaining explicit overrides and unrelated defaults.
- Run focused red/green, repository gates and debt checks. Update the current guides and generated artifacts. Review CLI source and generated bundles separately from the registry stack.
- Verify the installed router using delayed synthetic approval. Preserve real credentials. Roll back by reverting the scoped changes and reinstalling accepted packages.

Focused node --test src/__tests__/unit/onepassword.test.js observed the old 20000 ms read and missing deadline selector. All nine passed after wiring the overrides and defaults. pnpm test on Node 24.22 passed 962 and skipped 10. pnpm build repeated with identical JS checksums. Focused debt scan, repository debt runner and pack preview passed. Independent review confirmed the timeout policy. Registry test now verifies the shared deadline with simulated elapsed time.
