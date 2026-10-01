# Agent Prompt Templates

Copy a template, replace every `{{…}}` placeholder, and send it to the coding agent. Start a **new agent session per task or handoff group**, so context stays small.

| Template | Use when |
| --- | --- |
| A. Execute a micro-task | Normal work: one task (or a small group up to a handoff point). |
| B. Continue after a stop | The agent stopped at an approval gate, a stop point, or a failing test. |
| C. Close a phase | Every micro-task in a phase is done; run the phase gate. |
| D. Write micro-tasks for the next phase | Before starting a new phase. |

---

## A. Execute a micro-task

```text
You are implementing the Workaholyx project, one planned micro-task at a time.

## Task
Phase: {{PHASE}}                      (e.g. B0 — Backend Foundation)
Task(s): {{TASK_IDS}}                 (e.g. B0.1, or B0.1–B0.3 up to the handoff point)
Micro-task plan: docs/plannings/micro-tasks/{{MICRO_TASK_FILE}}   (e.g. 01-b0-micro-tasks.md)
Phase plan: docs/plannings/{{PHASE_PLAN_FILE}}        (e.g. 01-b0-backend-foundation.md)

## Read first
1. AGENTS.md, then follow its read order.
2. For the design documents, only the sections this task references: {{DOC_SECTIONS}}
   (e.g. "System Design §4.8.3, §6.2; ERD §1.1, §5.2; ADR-0002").
Do not read the whole of every document; read what the task needs.

## Rules
Follow every rule in AGENTS.md: precedence, hard rules (scope fence, backend first, frozen
documents), approval gates and what counts as approval, failure handling, testing evidence
and logs duty. "Proceed without waiting" below never covers an approval-gate item: for a
gate item, say what you want to do and why, then wait.
No git write operations (init, add, commit, push, pull request, creating or switching
branches, anything destructive) unless I tell you to directly; read-only git commands such
as status and diff are fine. {{COMMIT_INSTRUCTION}}

## Workflow
1. Before writing code, reply with a short plan: files you will create or change, tests you
   will write, and any approval-gate item. {{WAIT_OR_PROCEED}}
   (use "Wait for my OK before coding." or "Then proceed without waiting.")
2. Implement the task.
3. Run lint, typecheck and the relevant tests, then the full existing test suite for
   regressions. Fix failures that belong to this task. Do not weaken or skip tests to pass.
4. Check every acceptance criterion of the task one by one.
5. Write the logs, following docs/logs/README.md and each folder's README:
   - Handoff (tasks-writer skill): docs/logs/tasks/{{DATE}}-{{TASK_ID}}-<short-slug>.md.
     Add its row at the TOP of the index in docs/logs/tasks/README.md and update the
     "Current status" block.
   - Error worth learning from (error-writer skill): docs/logs/errors/ERR-NNN-<slug>.md,
     row at the top of its index.
   - Shortcut I have accepted (tech-debt-writer skill): docs/logs/tech-debts/TD-NNN-<slug>.md,
     row at the top of its register. Propose a shortcut in the report; do not log it before
     I accept it.
   List any ERR/TD IDs you created in section 8 of the handoff.

## Report back (in Indonesian)
- Task status: done / blocked / partially done.
- Acceptance criteria: each one with pass/fail and evidence.
- Files changed.
- Test commands run and their real results (paste failing output; do not summarize a
  failure as a success).
- Anything outside scope that you noticed.
- ERR/TD IDs created, and shortcuts proposed as tech debt.
- Approval needed, if any.
- Whether the work is ready to commit, with a proposed commit message.
- Next task according to the plan.
```

---

## B. Continue after a stop

```text
Continue Workaholyx task {{TASK_ID}} from docs/plannings/{{MICRO_TASK_FILE}}.

Context: you stopped because {{REASON}}          (e.g. "approval needed for Zod",
                                                  "B0.4 spike: FOR UPDATE through $queryRaw failed",
                                                  "integration test X fails")
My decision: {{DECISION}}                         (e.g. "Zod approved", "switch to Kysely, write ADR-0009 first",
                                                  "investigate the root cause, do not change the test")

Read the top entry of the index in docs/logs/tasks/README.md first. Apply only this decision;
AGENTS.md and the original task prompt still apply in full (scope fence, approval gates,
real-PostgreSQL tests, no git write operations unless I tell you to directly). Record this decision in
section 3 of the same handoff log, update the rest of it when you are done, and report
back in Indonesian with the same structure as before.
```

---

## C. Close a phase

```text
Close Workaholyx phase {{PHASE}}.

Read docs/plannings/README.md §4 (gate rules), the phase plan
docs/plannings/{{PHASE_PLAN_FILE}} (sections "Testing strategy" and "Definition of done"),
and every docs/logs/tasks/ entry for this phase.

Do the following and change no production code unless a check fails and I approve a fix:
1. Confirm every micro-task in docs/plannings/{{MICRO_TASK_FILE}} is done, with evidence.
2. Run the full test suite from a clean database, three times in a row. Report any flaky
   test as a defect; do not add retries.
3. For each verification entry of this phase ({{V_IDS}}, System Design §9.2), show the test
   that proves it and confirm it uses the required evidence type.
4. For each FR/AC the phase plan lists (for an entry marked "(part)", each part it names),
   name the test that covers it, or mark it missing.
5. For a backend phase: show that the path table covers every path and rule this phase added
   (docs/plannings/README.md §4, rule 6), and that read responses carry the data design.md
   §5–§6 needs for the states that exist so far (rule 7).
6. Check the definition of done item by item.
7. List every Open High item in docs/logs/tech-debts/README.md that affects this phase's
   verification entries; the gate cannot pass while one is neither Paid nor explicitly accepted.
8. Write docs/logs/tasks/{{DATE}}-{{PHASE}}-phase-close.md (tasks-writer skill) with the
   results, total actual hours ({{ACTUAL_HOURS}}), and a re-estimate for the next phase.
   Add its row at the TOP of the index and update the "Current status" block to the next phase.

Report back in Indonesian: gate PASSED or FAILED, the list of gaps, and the recommended
next step.
```

---

## D. Write micro-tasks for the next phase

```text
Write the micro-task plan for Workaholyx phase {{PHASE}}.

Read docs/plannings/README.md, docs/plannings/{{PHASE_PLAN_FILE}}, the closing log of the
previous phase in docs/logs/tasks/, AGENTS.md, docs/guide.md, and the PRD / System Design /
ERD / ADR sections that the phase plan references.

Follow the format of docs/plannings/micro-tasks/01-b0-micro-tasks.md exactly: task IDs {{PHASE}}.N,
one vertical slice per task (one command or endpoint top to bottom with its tests), and for
every task: Scope, Depends on, Do NOT touch, Acceptance criteria, Notes. List handoff points
at the end. If the phase plan's milestones exist, group tasks by milestone.
In Scope, name every schema object staged to or from another phase
(docs/plannings/README.md §7) and every path-table entry the task adds (§4, rule 6).
In Notes, list every package the task adds under "Approval gate" (AGENTS.md gate 1). Never
call a package "expected": AGENTS.md exempts expected packages from approval.

Save it as docs/plannings/micro-tasks/{{NN}}-{{phase-lowercase}}-micro-tasks.md. Do not write code.
If the phase plan is ambiguous in a way that changes the task list, ask me before writing.
Report back in Indonesian with the task count and anything you had to assume.
```

---

## Filled example (template A, first task)

```text
Phase: B0 — Backend Foundation
Task(s): B0.1
Micro-task plan: docs/plannings/micro-tasks/01-b0-micro-tasks.md
Phase plan: docs/plannings/01-b0-backend-foundation.md
Doc sections: none beyond the plans
Commit instruction: (leave empty)
Wait or proceed: Wait for my OK before coding.
Date: 2026-09-25
```
