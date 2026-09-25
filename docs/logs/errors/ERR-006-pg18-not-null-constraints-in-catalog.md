# Error Log: ERR-006 — PostgreSQL 18 lists NOT NULL columns as rows in `pg_constraint`

**Date:** 2026-09-25
**Context:** Phase B0, task B0.5 (migration convention), `apps/api/src/database/migrations.int-spec.ts`
**Severity:** Minor

## 1. Symptom

The migration integration test listed the constraints on `harness_counters` and expected two rows, the raw CHECK and the primary key. It got five:

```
+     "conname": "harness_counters_id_not_null",
+     "contype": "n",
...
      "conname": "harness_counters_name_nonblank",
      "contype": "c",
```

The extra rows were `harness_counters_id_not_null`, `harness_counters_name_not_null` and `harness_counters_value_not_null`, all with `contype = 'n'`.

## 2. Root Cause

Starting with PostgreSQL 18, a `NOT NULL` column constraint is stored as a named row in `pg_constraint` with `contype = 'n'`. Earlier versions kept it only as `pg_attribute.attnotnull`. The test's expectation was written from the pre-18 behavior. The Compose database is PostgreSQL 18.6 (B0.2).

## 3. How It Was Found

The Jest diff showed the unexpected rows and their `contype`.

## 4. Fix Applied

The test now filters `contype <> 'n'`, and it also asserts the CHECK's text through `pg_get_constraintdef(oid)`. NOT NULL is still covered: the generated `CREATE TABLE` declares it, and the drift check (`migrate:diff`) compares the columns.

## 5. Lesson Learned

On PostgreSQL 18, a query over `pg_constraint` returns NOT NULL constraints unless it filters them. Constraint counts and name lists written from older documentation or habit will be wrong.

## 6. Prevention

- Catalog assertions (B0.7's lock tests, the Backend Gate's schema-against-ERD check) filter by `contype` explicitly, or assert NOT NULL deliberately through the `'n'` rows.
- NOT NULL names follow `<table>_<column>_not_null`. A check that compares constraint names should expect them.
