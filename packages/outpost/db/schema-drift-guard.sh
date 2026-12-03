# Schema-drift guard for the services that migrate the outpost database.
#
# SOURCED, not executed. The functions below run in the caller's shell, so a
# fatal failure exits the caller with its own exit status, its own traps and its
# own log prefix. Both apps/web/start.sh and apps/worker/start.sh use it.
#
# Why it exists
# -------------
# web and worker migrate the SAME database, and `prisma migrate deploy` only
# compares the migrations directory against the _prisma_migrations bookkeeping
# table. It never inspects the actual schema, so a migration recorded as
# applied but never executed is invisible to it — it cheerfully reports "No
# pending migrations to apply" against a database missing the tables that
# migration declares.
#
# That is exactly what happened in production: 0001_init was recorded as
# applied while the SystemConfig table it declares did not exist. Every deploy
# from 2026-08-07 failed with nothing but "1/1 replicas never became healthy" —
# nine days of a five-minute healthcheck timeout that looked like a broken
# image. CI now runs this same comparison against a real database on every PR,
# so the repo-side version of that gap fails there rather than here.
#
# Why both services run it
# ------------------------
# A guard that only one of the two services applies leaves the other one free
# to serve traffic against a schema the guarded service refuses to run against.
# The two migrate the same database, so they have to agree about what that
# database looks like — otherwise a drifted deploy half-succeeds: the worker
# stays down while web keeps answering.
#
# `migrate diff --exit-code`: 0 = identical, 2 = they differ, anything else =
# the CLI itself failed. Those last two are different problems and must not
# share a message — a script whose purpose is naming the real cause should not
# send the on-call hunting for drift that was never detected.
#
# ANY difference is fatal, deliberately. An earlier revision classified the diff
# and failed only on missing objects, so a sibling service mid-rollout would
# not block the worker. That classifier silently passed real drift — missing
# enum values and wrong column types both escaped it — and printed "schema
# matches" against a drifted database, which is the exact failure mode of the
# `migrate deploy` bookkeeping this guard compensates for. A guard that can be
# wrong in the reassuring direction is worse than no guard, so the crude check
# stands and OUTPOST_ALLOW_SCHEMA_DRIFT is the release valve for the skew case.
#
# Usage
# -----
#   OUTPOST_SERVICE=worker . packages/outpost/db/schema-drift-guard.sh
#   outpost_migrate_and_verify
#
# The caller sets OUTPOST_SERVICE (the label every line is prefixed with) and
# may set OUTPOST_DRIFT_WARNING (what this service gets wrong while the drift
# is unrepaired).

# ─── Configuration ──────────────────────────────────────────────────────────

# The label every line is prefixed with. Each service sets its own so the
# messages name the service that failed.
OUTPOST_SERVICE="${OUTPOST_SERVICE:-service}"

# The prisma CLI to invoke. Overridable so CI can execute the calling script
# against a stub that returns canned exit codes. Nothing previously ran
# start.sh at all — CI re-implemented the prisma calls in bash — which is
# exactly why a busybox-vs-GNU exit-code difference in the timeout handling went
# unnoticed.
OUTPOST_PRISMA_CMD="${OUTPOST_PRISMA_CMD:-node /opt/prisma/node_modules/prisma/build/index.js}"

# The schema the live database is compared against.
OUTPOST_SCHEMA_PATH="${OUTPOST_SCHEMA_PATH:-packages/outpost/db/prisma/schema.prisma}"

# What this service gets wrong while it runs against a schema it does not
# match. Named per service because the consequence differs: the worker writes
# statuses to Linear from the database, web serves every page from it.
OUTPOST_DRIFT_WARNING="${OUTPOST_DRIFT_WARNING:-this service keeps running against a schema it does not match until this is repaired}"

# ─── Output ─────────────────────────────────────────────────────────────────

# Progress goes to stdout; everything else (NOTE, WARNING, FATAL) to stderr. web
# and worker migrate into the same database and their Railway logs interleave, so
# "something needs attention" has to be machine-distinguishable and not merely
# prefixed. Note this is a two-way split, not three severity levels — an alert rule
# keyed on stderr alone will also catch NOTE lines.
outpost_fatal() {
    echo "" >&2
    while [ "$#" -gt 0 ]; do
        echo "[$OUTPOST_SERVICE] $1" >&2
        shift
    done
}

# ─── Timeout ────────────────────────────────────────────────────────────────

# The drift check is bounded. Against a black-holing endpoint (a dropped packet
# rather than a refusal) the CLI can hang far past any TCP timeout, and a hang
# produces NO log line at all — indistinguishable from a slow migration and from
# a healthy-but-slow boot, which defeats the point of putting the reason in the
# log.
#
# `migrate deploy` is deliberately NOT bounded. Killing it mid-migration leaves
# _prisma_migrations holding a row with finished_at = NULL, which is the P3009
# failed-migration state this guard exists to diagnose — a bound there would
# manufacture the very condition it reports. Same reasoning as the signal traps
# in the worker's start.sh: a slow migration is survivable, a half-applied one
# is not.
outpost_resolve_step_timeout() {
    OUTPOST_STEP_TIMEOUT="${OUTPOST_STARTUP_STEP_TIMEOUT:-120}"
    OUTPOST_UNBOUNDED=no
    case "$OUTPOST_STEP_TIMEOUT" in
        '' | *[!0-9]*)
            echo "[$OUTPOST_SERVICE] NOTE: OUTPOST_STARTUP_STEP_TIMEOUT='${OUTPOST_STARTUP_STEP_TIMEOUT:-}' is not a whole number of seconds; using 120." >&2
            OUTPOST_STEP_TIMEOUT=120
            ;;
        0)
            # GNU timeout reads 0 as "no limit"; busybox reads it as "kill immediately",
            # which would SIGKILL the drift check at t=0 and report it as a database
            # failure. Honour the GNU reading, since that is what an operator means.
            echo "[$OUTPOST_SERVICE] NOTE: OUTPOST_STARTUP_STEP_TIMEOUT=0 — the drift check will run unbounded." >&2
            OUTPOST_UNBOUNDED=yes
            ;;
    esac

    if [ "$OUTPOST_UNBOUNDED" = no ] && command -v timeout >/dev/null 2>&1; then
        # BusyBox returns the child's exit status even after a timeout. A child
        # that catches TERM and exits 0 could therefore falsely pass verification.
        # KILL cannot be caught; normalize its status alongside GNU's timeout status.
        outpost_run_step() {
            if timeout -s KILL "$OUTPOST_STEP_TIMEOUT" "$@"; then
                return 0
            else
                _st=$?
                if [ "$_st" -eq 137 ]; then
                    return 124
                fi
                return "$_st"
            fi
        }
    else
        # Not the deployed path (busybox provides timeout in node:*-alpine), but a
        # missing applet must not fail every startup step closed.
        if [ "$OUTPOST_UNBOUNDED" = no ]; then
            echo "[$OUTPOST_SERVICE] NOTE: timeout(1) is unavailable; the drift check will run unbounded." >&2
        fi
        outpost_run_step() { "$@"; }
    fi
}

# ─── The incident override ──────────────────────────────────────────────────

# Recognised spellings of the incident override. Anything else fails closed, but
# says so — an operator who sets OUTPOST_ALLOW_SCHEMA_DRIFT=on under pressure must
# not get output byte-identical to having never set it at all.
outpost_drift_override_set() {
    _drift_value=$(printf '%s' "${OUTPOST_ALLOW_SCHEMA_DRIFT:-0}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]"')
    case "$_drift_value" in
        1 | true | yes | y | on | enabled) return 0 ;;
        '' | 0 | false | no | n | off) return 1 ;;
        *)
            echo "[$OUTPOST_SERVICE] NOTE: OUTPOST_ALLOW_SCHEMA_DRIFT is set to '${OUTPOST_ALLOW_SCHEMA_DRIFT:-}', which is not recognised." >&2
            echo "[$OUTPOST_SERVICE] NOTE: use 1, true, yes, or on. Treating it as NOT set." >&2
            return 1
            ;;
    esac
}

# ─── The check ──────────────────────────────────────────────────────────────

# Apply the pending migrations, then verify that the database that results
# actually matches schema.prisma. Exits the calling shell when the database does
# not match and no override is in effect.
outpost_migrate_and_verify() {
    outpost_resolve_step_timeout

    echo "[$OUTPOST_SERVICE] Running database migrations..."
    if $OUTPOST_PRISMA_CMD migrate deploy --schema "$OUTPOST_SCHEMA_PATH"; then
        DEPLOY_STATUS=0
    else
        DEPLOY_STATUS=$?
    fi

    if [ "$DEPLOY_STATUS" -ne 0 ]; then
        # A migrate deploy failure is far more common than drift and, left to bare
        # `set -e`, dies with Prisma's output and no framing — in a script whose
        # whole purpose is naming the real cause.
        outpost_fatal "FATAL: prisma migrate deploy failed (see the error above)." \
            "Common causes: a migration recorded as failed in _prisma_migrations (P3009)," \
            "a migration file edited after it was applied (P3006), or an unreachable database." \
            "The service will not start against a database whose migrations did not apply."
        exit 1
    fi

    # Fatal because the sync mappings and the pages both come from the database,
    # and one running against a schema it does not match reads and writes the
    # wrong columns. Failing the deploy leaves the previously-deployed replica
    # running — note that replica is already serving against this same database
    # and was never re-checked, so this buys "no NEW bad service", not "the
    # database is fine".
    #
    # NOTE: every exit below happens before the caller execs its server, so
    # nothing binds its health endpoint and the platform sees only a healthcheck
    # timeout. The deploy log is the sole channel.
    OUTPOST_SCHEMA_VERIFIED=yes
    echo "[$OUTPOST_SERVICE] Checking for schema drift..."
    if outpost_run_step $OUTPOST_PRISMA_CMD migrate diff \
        --from-schema-datasource "$OUTPOST_SCHEMA_PATH" \
        --to-schema-datamodel "$OUTPOST_SCHEMA_PATH" \
        --exit-code; then
        DRIFT_STATUS=0
    else
        DRIFT_STATUS=$?
    fi

    if [ "$DRIFT_STATUS" -eq 2 ]; then
        if outpost_drift_override_set; then
            echo "[$OUTPOST_SERVICE] WARNING: schema drift detected, but OUTPOST_ALLOW_SCHEMA_DRIFT is set — starting anyway." >&2
            echo "[$OUTPOST_SERVICE] WARNING: $OUTPOST_DRIFT_WARNING." >&2
            echo "[$OUTPOST_SERVICE] WARNING: unset this variable as soon as the schema is fixed." >&2
            OUTPOST_SCHEMA_VERIFIED=no
        else
            outpost_fatal "FATAL: the database does not match schema.prisma (migrate diff printed the differences on stdout, above)." \
                "A migration may be recorded as applied without having run." \
                "Compare models in schema.prisma against the live tables before redeploying." \
                "If this is transient skew from a sibling service mid-rollout, or you need the" \
                "$OUTPOST_SERVICE up during an incident, set OUTPOST_ALLOW_SCHEMA_DRIFT=1."
            exit 1
        fi
    elif [ "$DRIFT_STATUS" -ne 0 ]; then
        # The override covers this branch too. A check that could not RUN is a
        # strictly weaker guarantee than one that ran and found drift, so an
        # operator who accepts drift necessarily accepts this. Without it, any
        # CLI-level breakage — a schema the pinned CLI rejects, a missing engine
        # binary, an unreadable /opt/prisma — is an unbreakable crash loop under
        # restartPolicyType="ALWAYS", with no recourse short of a code change and
        # a rebuild. A guard added to unblock deploys must not become the thing
        # that blocks them.
        if [ "$DRIFT_STATUS" -eq 124 ]; then
            reason="the schema-drift check timed out after ${OUTPOST_STEP_TIMEOUT}s; the database accepted the connection but never answered"
        else
            reason="prisma migrate diff exited $DRIFT_STATUS without comparing the database"
        fi
        # The override is consulted BEFORE emitting FATAL. Calling fatal() first would
        # page on every successfully-overridden boot, which is exactly what the
        # stdout/stderr split above exists to avoid.
        if outpost_drift_override_set; then
            echo "[$OUTPOST_SERVICE] WARNING: $reason." >&2
            echo "[$OUTPOST_SERVICE] WARNING: this is NOT confirmed drift — OUTPOST_ALLOW_SCHEMA_DRIFT is set, starting unverified." >&2
            OUTPOST_SCHEMA_VERIFIED=no
        else
            outpost_fatal "FATAL: $reason." \
                "The database was NEVER COMPARED. This is NOT confirmed drift." \
                "Causes, roughly by likelihood: DATABASE_URL unset or wrong; database unreachable" \
                "from this container; the pinned prisma CLI in this image rejecting" \
                "schema.prisma; a missing or unloadable schema engine binary." \
                "To boot without the guard, set OUTPOST_ALLOW_SCHEMA_DRIFT=1."
            exit 1
        fi
    fi

    # The success line must not claim verification on either override path — one starts
    # against known drift, the other against a database that was never compared.
    if [ "$OUTPOST_SCHEMA_VERIFIED" = yes ]; then
        echo "[$OUTPOST_SERVICE] Migrations complete and schema verified."
    else
        echo "[$OUTPOST_SERVICE] Migrations complete; schema NOT verified (override in effect)."
    fi
}
