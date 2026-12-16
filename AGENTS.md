# Repository hygiene

Keep these shared instructions here. The root `CLAUDE.md` imports this file.

## Before changing files

- Check the branch, `git status --short --branch` and relevant diffs. Preserve other contributors’ work, including untracked files. Stage only the paths you changed for this task.
- Search for an existing module, test, npm script or document before adding one. Keep each PR focused. Avoid unrelated formatting, dependency updates and generated lockfile changes.

## What belongs in Git

- Put user-facing changes and release notes in `ReadMe.md`, release procedures in `docs/RELEASING.md`, and database operations in `supabase/README.md`. Update the existing section when behaviour changes.
- Keep working notes, progress reports and investigation results in the PR. Use `docs/plans/` only for decisions that still need follow-up. When a decision is settled, move lasting guidance to the relevant document and retire the superseded plan. Git preserves its history.
- Use the system temporary directory for one-off scripts, downloads and comparisons. Keep builds, coverage reports, VSIX files, credentials, raw telemetry and agent session state out of Git. Remove only temporary files you created. Never use a blanket clean on a shared checkout.
- Prefer built-in APIs and existing dependencies. For a new dependency, explain its purpose, choose runtime or development scope, and update the lockfile with npm. When removing a tool, check CI, scripts, hooks and config for remaining callers.
- Preserve applied migrations, rollback scripts, checks and compatibility tests. Make schema changes in new timestamped migrations. Record deployment only after verification. Keep database operations separate from extension releases.

## Before handing off

- Review `git status --short`, the staged and unstaged diffs, and `git diff --check` (also `--cached` after staging). Check for stale references, private data and unexpected files.
- For code changes, run lint and relevant tests. For dependency changes, verify `npm ci` and `npm audit`. Use [the release checklist](docs/RELEASING.md) for full verification.
- For new repository files or packaging changes, check both `.gitignore` and `.vscodeignore`. Run `npm run package` and inspect the VSIX. Keep agent instructions, SQL, tests and internal docs out of the package. Preserve the privacy statement.
- Report remaining checks and unresolved decisions in the handoff. After merging, identify obsolete branches and confirm before deleting shared branches.
