#!/bin/sh
set -e

# The schema-drift guard is shared with apps/worker/start.sh. web and worker
# migrate the SAME database, so they have to agree about what that database looks
# like: a guard only one of them applies leaves the other free to serve traffic
# against a schema the guarded service refuses to run against.
#
# The path is resolved relative to this script, so the image can place the guard
# wherever it likes. OUTPOST_SCHEMA_GUARD_SCRIPT overrides it, which is how CI
# runs a copy of this script from a temporary directory.
OUTPOST_SERVICE=web
OUTPOST_DRIFT_WARNING="the web app keeps serving traffic against a schema it does not match until this is repaired"
OUTPOST_SCHEMA_GUARD_SCRIPT="${OUTPOST_SCHEMA_GUARD_SCRIPT:-$(dirname "$0")/../../packages/outpost/db/schema-drift-guard.sh}"
if [ ! -f "$OUTPOST_SCHEMA_GUARD_SCRIPT" ]; then
    echo "[web] FATAL: the schema-drift guard is missing at ${OUTPOST_SCHEMA_GUARD_SCRIPT}." >&2
    exit 1
fi
# shellcheck source=packages/outpost/db/schema-drift-guard.sh
. "$OUTPOST_SCHEMA_GUARD_SCRIPT"

# Apply the pending migrations, then check that the database really matches
# schema.prisma. `migrate deploy` alone only compares the migrations directory
# against the _prisma_migrations bookkeeping table and never looks at the actual
# schema, so a migration recorded as applied but never executed is invisible to
# it — and web would then serve every page against a schema it does not match.
# The guard's own comments explain the rest; the CI step "Verify the startup
# guard" asserts every branch of it against a stub CLI.
outpost_migrate_and_verify

# Start Next.js
# Bind all interfaces. Docker sets HOSTNAME to the container id, which Next's
# standalone server would otherwise bind to — making the loopback healthcheck
# (wget localhost:3000/api/health) fail even though the app serves fine.
export HOSTNAME=0.0.0.0
exec node apps/web/server.js
