/**
 * EchoGuard — loop prevention layer for bidirectional sync.
 *
 * Wraps SyncEvent table checks to prevent echo loops where a change
 * pushed to system A bounces back as a webhook from A and gets
 * pushed again.
 *
 * Usage:
 *   const guard = new EchoGuard(deps);
 *   if (await guard.shouldSync('github', ticketId, hash)) {
 *       await doPush();
 *       await guard.recordSync('outpost', 'github', ticketId, 'status_change', hash, 'success');
 *   }
 */

import { createHash } from 'crypto';

// ─── Types ────────────────────────────────────────────────────────────────

export interface EchoGuardDeps {
    prisma: {
        syncEvent: {
            findFirst: (args: {
                where: Record<string, unknown>;
                orderBy?: Record<string, unknown>;
            }) => Promise<{ id: string; createdAt: Date } | null>;
            create: (args: { data: Record<string, unknown> }) => Promise<{ id: string }>;
            /**
             * Optional so a caller that only ever records events keeps working.
             * Without it, a pending row is left as it is and the outcome is
             * recorded as a second row.
             */
            update?: (args: {
                where: Record<string, unknown>;
                data: Record<string, unknown>;
            }) => Promise<unknown>;
        };
    };
}

export type SyncEventStatus = 'pending' | 'success' | 'failure' | 'conflict';

// ─── Default Config ───────────────────────────────────────────────────────

const DEFAULT_ECHO_WINDOW_MS = 60_000;

/**
 * The statuses that mean "this change is already in flight or already
 * delivered", and therefore must not be pushed again.
 *
 * A `failure` is deliberately NOT here: a push that failed has to be
 * retryable, so it must not block the next attempt.
 */
const BLOCKING_STATUSES: SyncEventStatus[] = ['pending', 'success'];

// ─── EchoGuard ────────────────────────────────────────────────────────────

export class EchoGuard {
    private readonly deps: EchoGuardDeps;
    private readonly echoWindowMs: number;

    constructor(deps: EchoGuardDeps, echoWindowMs?: number) {
        this.deps = deps;
        this.echoWindowMs =
            echoWindowMs ??
            (parseInt(process.env.SYNC_ECHO_WINDOW_MS ?? '', 10) || DEFAULT_ECHO_WINDOW_MS);
    }

    /**
     * Check whether this change may be pushed to `targetPlugin`.
     *
     * Returns false if a SyncEvent for this exact change and this exact
     * target exists within the echo window, meaning the change is already
     * in flight or has already been delivered to that plugin.
     *
     * The query matches the direction pushes are actually RECORDED in. A
     * push is recorded with the plugin it was pushed TO as the target (see
     * `recordSync`), so the record that matters is the one whose target is
     * the destination of the push. The old query looked for the reverse
     * pair — source = destination, target = origin — which no push has ever
     * produced, so the guard could not fire no matter what was in the table.
     *
     * The source is deliberately not part of the match: a push is a push
     * whichever plugin the change came from, and the records are written
     * with different sources by different callers.
     */
    async shouldSync(
        targetPlugin: string,
        entityId: string,
        payloadHash: string,
    ): Promise<boolean> {
        const cutoff = new Date(Date.now() - this.echoWindowMs);

        const existing = await this.deps.prisma.syncEvent.findFirst({
            where: {
                entityId,
                targetPlugin,
                payloadHash,
                status: { in: [...BLOCKING_STATUSES] },
                createdAt: { gte: cutoff },
            },
            orderBy: { createdAt: 'desc' },
        });

        return existing === null;
    }

    /**
     * Record a SyncEvent for a sync operation.
     *
     * `pending` is written BEFORE the work is enqueued, so a second change
     * that arrives while the first is still in flight finds the row and is
     * not pushed a second time. The outcome (`success` / `failure`) then
     * resolves that same row rather than adding another one, so a push
     * leaves one row behind, not two.
     */
    async recordSync(
        sourcePlugin: string,
        targetPlugin: string,
        entityId: string,
        action: string,
        payloadHash: string,
        status: SyncEventStatus,
        error?: string,
    ): Promise<void> {
        const where = {
            entityId,
            sourcePlugin,
            targetPlugin,
            action,
            payloadHash,
            status: 'pending',
        };

        const pending = await this.deps.prisma.syncEvent.findFirst({
            where,
            orderBy: { createdAt: 'desc' },
        });

        if (status === 'pending') {
            // Already recorded as in flight. A second identical change does
            // not need a second row.
            if (pending) return;
        } else if (pending && this.deps.prisma.syncEvent.update) {
            await this.deps.prisma.syncEvent.update({
                where: { id: pending.id },
                data: { status, error: error ?? null },
            });
            return;
        }

        await this.deps.prisma.syncEvent.create({
            data: {
                sourcePlugin,
                targetPlugin,
                entityType: 'ticket',
                entityId,
                action,
                payloadHash,
                status,
                error: error ?? null,
            },
        });
    }

    /**
     * Compute a deterministic hash for a sync payload.
     * Used as the payloadHash for echo detection.
     *
     * The payload is serialised with its keys sorted at EVERY level, so the
     * hash depends only on the content and not on the order the fields were
     * written in. The old implementation passed the top-level key list as
     * the JSON.stringify replacer, and an array replacer applies to every
     * nested object too — so any key that was not in the top-level list
     * was dropped from nested objects, and two different changes could
     * collide on one hash.
     */
    static computeHash(parts: Record<string, unknown>): string {
        const canonical = JSON.stringify(sortKeysDeep(parts));
        return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
    }
}

// ─── Canonical Serialisation ──────────────────────────────────────────────

/**
 * Recursively sort object keys so the JSON is stable.
 *
 * Arrays keep their order: a list of labels is a set in meaning, but its
 * order is part of what was pushed, and reordering it here would make a
 * reordered list look like a different change.
 */
function sortKeysDeep(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortKeysDeep);
    }
    if (value !== null && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(source).sort()) {
            // `undefined` is dropped by JSON.stringify, which is what makes
            // "field absent" and "field present but unset" hash the same.
            if (source[key] === undefined) continue;
            sorted[key] = sortKeysDeep(source[key]);
        }
        return sorted;
    }
    return value;
}
