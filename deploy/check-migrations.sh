#!/usr/bin/env bash
# Checks that every migration newer than the previous release is additive, so that release can still
# run on the new schema (System Design §6.1, expand then migrate then contract). A migration folder
# that the previous release's commit does not have is scanned for DROP, RENAME, a column type change
# and SET NOT NULL: each would break a release that still reads or writes the old shape. A change
# like that waits for its contract step, after the rollback window, and then needs the project
# owner's decision.
#
# What it does not cover: a constraint or a NOT NULL column without a default added to an existing
# table (ADD CONSTRAINT CHECK, UNIQUE or FOREIGN KEY, CREATE UNIQUE INDEX) can still make the previous
# release's writes fail. Ship that kind of change one release after the code that fills the column,
# as the attachment-change CHECK was, and have the review confirm it. It reads statements, not data,
# so a new enum value that a migration writes into existing rows is not checked either: the previous
# release's client refuses to read a value it does not know. Backfill a new value one release after
# the code that reads it.
#
# Usage: check-migrations.sh <previous release commit> [<migrations folder>]
# The folder defaults to apps/api/prisma/migrations of this repository; the second argument lets a
# test point it at a throwaway folder outside the repository.
# Exit 0: every new migration is additive. Exit 1: a violation (folder, rule and statement printed).
# Exit 2: wrong use (unknown commit, missing folder or migration.sql).
# Runs under bash 3.2 (macOS) and bash 5.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
readonly REPO_ROOT
readonly MIGRATIONS_PATH=apps/api/prisma/migrations

usage() {
  printf 'ERROR %s\nusage: check-migrations.sh <previous release commit> [<migrations folder>]\n' "$1" >&2
  exit 2
}

[ $# -ge 1 ] && [ $# -le 2 ] || usage "expected one or two arguments"
previous=$1
folder=${2:-$REPO_ROOT/$MIGRATIONS_PATH}
git -C "$REPO_ROOT" cat-file -e "$previous^{commit}" 2>/dev/null || usage "unknown commit: $previous"
[ -d "$folder" ] || usage "not a folder: $folder"

# Folders the previous release already had; their SQL is history, never scanned.
known=$(git -C "$REPO_ROOT" ls-tree --name-only "$previous" "$MIGRATIONS_PATH/" | sed 's|.*/||')

# Each rule is "<name>|<extended regex>", matched case-insensitively against one statement.
# shortcut: a "--" inside a string literal hides the rest of its line, and a ";" inside one splits
# the statement; upgrade to a SQL parser if a migration ever carries such a literal.
readonly WORD_END='([^[:alnum:]_]|$)'
readonly RULES="DROP|(^|[^[:alnum:]_])DROP$WORD_END
RENAME|(^|[^[:alnum:]_])RENAME$WORD_END
column type change|ALTER[[:space:]]+[^[:space:]]+[[:space:]]+(SET[[:space:]]+DATA[[:space:]]+)?TYPE$WORD_END
SET NOT NULL|SET[[:space:]]+NOT[[:space:]]+NULL"

checked=0
violations=0
for dir in "$folder"/*/; do
  [ -d "$dir" ] || continue
  name=$(basename "$dir")
  if grep -qxF "$name" <<<"$known"; then continue; fi
  [ -f "$dir/migration.sql" ] || usage "new migration folder without migration.sql: $name"
  checked=$((checked + 1))
  # Comments out, one statement per line, whitespace squeezed. "ALTER COLUMN" is read as "ALTER" (the
  # same statement, since COLUMN is optional), so one rule sees both forms of a type change.
  statements=$(sed 's/--.*$//' "$dir/migration.sql" | tr '\n' ' ' | tr ';' '\n' | tr -s '[:blank:]' ' ' |
    sed -E 's/([Aa][Ll][Tt][Ee][Rr]) [Cc][Oo][Ll][Uu][Mm][Nn] /\1 /g')
  while IFS='|' read -r rule regex; do
    matched=$(printf '%s\n' "$statements" | grep -Ei -- "$regex" | cut -c1-140 || true)
    [ -z "$matched" ] && continue
    violations=$((violations + 1))
    while IFS= read -r statement; do
      printf 'FAIL  %s: %s: %s\n' "$name" "$rule" "$statement"
    done <<<"$matched"
  done <<<"$RULES"
done

if [ "$violations" -gt 0 ]; then
  printf '%s statement(s) in %s new migration(s) would break the previous release (%s)\n' \
    "$violations" "$checked" "${previous:0:12}"
  exit 1
fi
printf 'PASS  %s new migration(s) since %s, all additive\n' "$checked" "${previous:0:12}"
