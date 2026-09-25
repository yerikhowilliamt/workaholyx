# Error Log: ERR-004 — Prisma Migrate generates a DROP for a raw DEFERRABLE unique constraint

**Date:** 2026-09-25
**Context:** Phase B0, task B0.4 (persistence spike), capability 7, `spikes/prisma`
**Severity:** Major

## 1. Symptom

A hand-written migration added `UNIQUE (board_id, status, column_position) DEFERRABLE INITIALLY DEFERRED` as the constraint `spike_cards_position_key`. The next `prisma migrate dev --create-only`, after an unrelated schema change (new nullable columns), generated:

```sql
-- DropIndex
DROP INDEX "spike_cards_position_key";
```

Applying that line fails:

```
ERROR:  cannot drop index spike_cards_position_key because constraint spike_cards_position_key on table spike_cards requires it
```

The other raw objects in the same migration were left alone: the partial UNIQUE indexes, the `COALESCE` expression index, the JSON expression index, the CHECKs, the trigger, and the FKs altered to `DEFERRABLE`.

## 2. Root Cause

Prisma Migrate diffs the database state (the shadow database built from the migrations) against the Prisma schema. It skips partial and expression indexes, CHECKs and triggers, because its schema language cannot represent them. A plain column-list UNIQUE constraint is something the schema language *can* represent (`@@unique`), so an undeclared one counts as drift, and Prisma plans to remove it. Deferrability is not part of the comparison.

## 3. How It Was Found

The capability 7 check read the generated SQL before applying it and searched for `DROP` and for every raw object name. A scratch transaction confirmed that PostgreSQL rejects the DROP.

## 4. Fix Applied

- The schema declares the constraint with its exact name: `@@unique([boardId, status, columnPosition], map: "spike_cards_position_key")`.
- With that declaration, the regenerated migration contains only the intended `ADD COLUMN`/`CREATE INDEX` statements.
- `prisma migrate diff` reports no difference from migrations to schema and from database to schema.
- The spike keeps a regression check: removing the `@@unique` line from a copy of the schema reproduces the DROP.

See the [B0.4 handoff](../tasks/2026-09-25-B0.4-persistence-spike.md).

## 5. Lesson Learned

The rule is not "Prisma ignores what it cannot express". Anything the schema language **can** express must be declared in the schema, even when the SQL that creates it is hand-written for a property Prisma cannot express, such as `DEFERRABLE`. Otherwise Prisma treats it as drift.

## 6. Prevention

- The B0.5 migration README should state the rule:
  - Every raw object Prisma can partly represent (a plain UNIQUE, a plain index, an FK) is declared in `schema.prisma` with `map:` set to the raw name.
  - Its creating migration is generated and then hand-edited, for example into `ADD CONSTRAINT … UNIQUE … DEFERRABLE INITIALLY DEFERRED`.
- Every generated migration is reviewed for `DROP` before it is applied.
- CI runs `prisma migrate diff --from-migrations … --to-schema … --exit-code` so that drift fails the build.
- Where this applies in the ERD: `Card (boardId, status, columnPosition)` and any other deferrable UNIQUE.
