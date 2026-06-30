#!/usr/bin/env bash
# pi-okf test harness. Hermetic: isolated XDG dirs + scratch bundles in a tmpdir.
# No external deps (no jq) — asserts on exit codes and JSON substrings.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/pi-okf"
TMP="$(mktemp -d)"
export XDG_CONFIG_HOME="$TMP/config"
export XDG_STATE_HOME="$TMP/state"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok()   { printf '  ok   %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  FAIL %s\n' "$1"; fail=$((fail+1)); }
# assert_exit <expected> <label> -- <cmd...>
assert_exit() { local exp="$1" label="$2"; shift 3; "$@" >/tmp/out.$$ 2>/tmp/err.$$; local rc=$?; [ "$rc" = "$exp" ] && ok "$label" || { bad "$label (exit $rc != $exp)"; sed 's/^/      /' /tmp/err.$$; }; }
# assert_has <needle> <label> -- <cmd...>
assert_has()  { local needle="$1" label="$2"; shift 3; local out; out="$("$@" 2>/dev/null)"; case "$out" in *"$needle"*) ok "$label";; *) bad "$label (missing: $needle)"; printf '      %s\n' "$out";; esac; }

# --- fixtures ---------------------------------------------------------------
GOOD="$TMP/good"; mkdir -p "$GOOD/tables"
cat > "$GOOD/tables/users.md" <<'EOF'
---
type: BigQuery Table
title: Users
description: Canonical user records
tags: [pii, core]
---
The source-of-truth user table. See [orders](orders.md).
EOF
cat > "$GOOD/tables/orders.md" <<'EOF'
---
type: BigQuery Table
title: Orders
description: Order ledger
---
Order rows. Joins [users](users.md).
EOF

BAD="$TMP/bad"; mkdir -p "$BAD"
cat > "$BAD/broken.md" <<'EOF'
---
title: No type here
---
This concept is missing the required type field.
EOF
cat > "$BAD/nofrontmatter.md" <<'EOF'
Just a plain markdown file, no frontmatter at all.
EOF

echo "pi-okf tests"

# --- consume ---------------------------------------------------------------
assert_exit 0 "validate conformant bundle"        -- node "$BIN" validate --bundle "$GOOD"
assert_has '"conformant":true' "conformant=true"  -- node "$BIN" validate --bundle "$GOOD"
assert_has '"conceptCount":2'  "counts 2 concepts" -- node "$BIN" validate --bundle "$GOOD"
assert_exit 1 "validate non-conformant exits 1"   -- node "$BIN" validate --bundle "$BAD"
assert_has 'missing required' "names the missing type error" -- node "$BIN" validate --bundle "$BAD"
assert_has '"id":"tables/users"' "survey lists concept ids" -- node "$BIN" survey --bundle "$GOOD"
assert_has '"type":"BigQuery Table"' "read returns frontmatter type" -- node "$BIN" read tables/users --bundle "$GOOD"
assert_exit 1 "read missing concept exits 1"      -- node "$BIN" read tables/missing --bundle "$GOOD"

# index generation
node "$BIN" index --bundle "$GOOD" --write >/dev/null 2>&1
assert_exit 0 "index --write created index.md"    -- test -f "$GOOD/index.md"
assert_has 'BigQuery Table' "index.md groups by type" -- cat "$GOOD/index.md"

# --- author ----------------------------------------------------------------
STAGE="$TMP/stage"; cp -r "$GOOD" "$STAGE"; rm -f "$STAGE/index.md" "$STAGE/log.md"
assert_exit 0 "enrich writes a concept"           -- node "$BIN" enrich tables/payments --type "BigQuery Table" --description "Payments" --staging "$STAGE"
assert_exit 0 "enriched concept exists"           -- test -f "$STAGE/tables/payments.md"
assert_exit 0 "enriched staging still conformant" -- node "$BIN" validate --bundle "$STAGE"
assert_has 'enriched tables/payments' "enrich appended to log.md" -- cat "$STAGE/log.md"

# --- trust gate ------------------------------------------------------------
# canonical is untrusted -> apply blocked
assert_has '"blocked":true' "apply blocked when canonical untrusted" -- node "$BIN" apply --canonical "$GOOD" --staging "$STAGE"
assert_exit 1 "apply exits 1 when blocked"        -- node "$BIN" apply --canonical "$GOOD" --staging "$STAGE"
# trust the canonical bundle
assert_exit 0 "trust a conformant bundle"         -- node "$BIN" trust --bundle "$GOOD" --label users-kb
assert_has 'users-kb' "bundle appears in registry" -- node "$BIN" bundles
# now apply lands the new concept
assert_has '"ok":true' "apply succeeds once trusted" -- node "$BIN" apply --canonical "$GOOD" --staging "$STAGE"
assert_exit 0 "applied concept landed in canonical" -- test -f "$GOOD/tables/payments.md"

# trust refuses a non-conformant bundle (without --force)
assert_exit 1 "trust refuses non-conformant bundle" -- node "$BIN" trust --bundle "$BAD"
# override lands despite untrusted target
NEW="$TMP/new"; cp -r "$GOOD" "$NEW"; rm -f "$NEW/index.md"
ST2="$TMP/st2"; cp -r "$NEW" "$ST2"; node "$BIN" enrich extra --type Reference --staging "$ST2" >/dev/null 2>&1
assert_has '"decision":"override"' "override lands on untrusted target" -- node "$BIN" apply --canonical "$NEW" --staging "$ST2" --override "test merge"

echo
printf 'pi-okf: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
