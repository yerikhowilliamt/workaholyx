# Logs — Workaholyx

Working records written during implementation. They preserve context between agent sessions and keep lessons and deliberate shortcuts from being lost. They are not product or design documents: a rule found here never overrides the [PRD](../prd.md), [System Design](../system-design.md), [ERD](../erd.md) or [ADRs](../adrs/README.md).

| Folder | What goes in it | Written with | When |
| --- | --- | --- | --- |
| [tasks/](tasks/README.md) | One handoff per finished task, handoff group or phase close | `tasks-writer` skill | After every task or handoff group in a micro-task plan, before starting the next one |
| [errors/](errors/README.md) | Engineering failures worth learning from: root cause, fix, lesson | `error-writer` skill | When a non-trivial error is diagnosed and fixed |
| [tech-debts/](tech-debts/README.md) | Deliberate shortcuts and deferred work, with impact and proposed fix | `tech-debt-writer` skill | When the user accepts a shortcut, and when it is paid down |

## Rules for every folder

1. **Newest first.** Each folder's `README.md` holds an index table. A new entry is added as the **first row** under the header, never at the bottom. An agent that needs recent context reads only the top rows.
2. **One entry, one file.** The index row holds a one-line summary and a link; the details live in the entry file.
3. **English**, regardless of the conversation language, matching the rest of `docs/`.
4. **Link, do not restate.** Entries refer to PRD/System Design/ERD sections, ADRs, micro-task IDs and other log entries by link or ID instead of copying them.
5. **Cross-reference.** A task handoff lists the error and tech-debt IDs created during that task; error and tech-debt entries name the task ID they came from.
6. **No secrets or content.** Never paste tokens, passwords, cookies, connection strings, card contents or comment bodies into a log, even from a test run.
7. **If a skill is unavailable** to the agent, follow the entry structure given in the folder's README; it mirrors the skill.

## How an agent should read these logs

To save tokens, read in this order and stop as soon as you have what you need:

1. [tasks/README.md](tasks/README.md) → the **Current status** block and the top row of the index.
2. The entry file of that top row only.
3. Earlier task entries only if the top entry points to them, or if the task depends on work from a specific earlier task.
4. [tech-debts/README.md](tech-debts/README.md) → open items in the module you are about to touch.
5. [errors/README.md](errors/README.md) → only when debugging something similar to an existing entry.
