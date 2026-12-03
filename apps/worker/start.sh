#!/bin/sh
set -eu

# These fire only BETWEEN the startup steps below, not during them: POSIX sh defers
# a trap until the running foreground command returns, and the platform signals PID
# 1 only, so `prisma` never receives it either. A SIGTERM arriving mid-migration is
# therefore NOT aborted — the shell waits for prisma to finish, then runs this.
# What that buys is worth having anyway: the script will not fall through to
# `exec node` after an aborted shutdown, and the abort is logged rather than silent.
# Interrupting a migration in flight is deliberately not attempted; a half-applied
# migration is the P3009 state this script exists to diagnose.
trap 'echo "[worker] SIGTERM received between startup steps, aborting" >&2; exit 143' TERM
trap 'echo "[worker] SIGINT received between startup steps, aborting"  >&2; exit 130' INT

# The schema-drift guard is shared with apps/web/start.sh. web and worker migrate
# the SAME database, so they have to agree about what that database looks like: a
# guard only one of them applies leaves the other free to serve traffic against a
# schema the guarded service refuses to run against.
#
# The path is resolved relative to this script, so the image can place the guard
# wherever it likes. OUTPOST_SCHEMA_GUARD_SCRIPT overrides it, which is how CI
# runs a copy of this script from a temporary directory.
OUTPOST_SERVICE=worker
OUTPOST_DRIFT_WARNING="TRACKER_SYNC may write wrong statuses to Linear until this is repaired"
OUTPOST_SCHEMA_GUARD_SCRIPT="${OUTPOST_SCHEMA_GUARD_SCRIPT:-$(dirname "$0")/../../packages/outpost/db/schema-drift-guard.sh}"
if [ ! -f "$OUTPOST_SCHEMA_GUARD_SCRIPT" ]; then
    echo "[worker] FATAL: the schema-drift guard is missing at ${OUTPOST_SCHEMA_GUARD_SCRIPT}." >&2
    exit 1
fi
# shellcheck source=packages/outpost/db/schema-drift-guard.sh
. "$OUTPOST_SCHEMA_GUARD_SCRIPT"

# Applies the pending migrations, then checks that the database really matches
# schema.prisma. `migrate deploy` alone only compares the migrations directory
# against the _prisma_migrations bookkeeping table and never looks at the actual
# schema, so a migration recorded as applied but never executed is invisible to
# it. The guard's own comments explain the rest; the CI step "Verify the startup
# guard" asserts every branch of it against a stub CLI.
outpost_migrate_and_verify

echo "[worker] Starting worker..."
exec node apps/worker/dist/index.js
