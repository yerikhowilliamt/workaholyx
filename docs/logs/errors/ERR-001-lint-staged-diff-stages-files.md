# Error Log: ERR-001 — `lint-staged --diff` staged a file during a hook test

**Date:** 2026-09-25
**Context:** Phase B0, task B0.1 (workspace and tooling), pre-commit hook verification
**Severity:** Major

## 1. Symptom

While proving the pre-commit hook without committing, the agent appended a badly formatted line to `AGENTS.md` and ran `pnpm exec lint-staged --diff HEAD`. The run failed as expected, but its output included:

```
⋯ Staging changes from tasks…
✔ Done staging changes from tasks!
```

Afterwards `git status` showed `MM AGENTS.md`: the index held the test version with the bad line. A second run, after the line was removed from the working tree, still failed because lint-staged checked the staged content. The index change was an unrequested git write operation (AGENTS.md hard rules).

## 2. Root Cause

The agent assumed that `--diff` only changes how lint-staged *selects* files ("implies `--no-stash`") and that a read-only task such as `prettier --check` leaves git untouched. In fact lint-staged 17 still runs its "stage changes from tasks" step (`git add` on the matched files) after the tasks, even with `--diff` and even when the tasks modified nothing. With `--diff HEAD`, a working-tree change to a tracked file is therefore added to the index.

## 3. How It Was Found

The "Staging changes from tasks" line in the output, then `git status --short` (`MM AGENTS.md`) and `git diff --cached AGENTS.md`, which showed the test line staged.

## 4. Fix Applied

With the user's direct instruction, `git restore --staged AGENTS.md` reset the index to `HEAD`; the working tree was not touched. The hook was then verified without lint-staged touching git: the exact task commands from the `lint-staged` config (`prettier --check --ignore-unknown`, `eslint --no-warn-ignored`) were run on a throwaway file (fail on bad input, pass on clean input), and the husky wrapper `.husky/_/pre-commit` was run with nothing staged to prove it reaches lint-staged. See the [B0.1 handoff](../tasks/2026-09-25-B0.1-workspace-tooling.md).

## 5. Lesson Learned

lint-staged is a git-writing tool in every mode, not a linter runner. Any flag that changes file selection does not make it read-only.

## 6. Prevention

- Never run `lint-staged` (with any flag) as a verification step unless the user has allowed git index changes in the current session; run the configured task commands directly instead.
- Check `git status --short` after any hook-related verification.
