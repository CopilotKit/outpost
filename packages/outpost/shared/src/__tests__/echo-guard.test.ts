/**
 * Tests for EchoGuard — loop prevention layer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EchoGuard, type EchoGuardDeps } from '../sync/echo-guard.js';

// ─── Mock Factory ─────────────────────────────────────────────────────────

function makeMockDeps(): EchoGuardDeps {
    return {
        prisma: {
            syncEvent: {
                findFirst: vi.fn().mockResolvedValue(null),
                create: vi.fn().mockResolvedValue({ id: 'se-1' }),
                update: vi.fn().mockResolvedValue({ id: 'se-1' }),
            },
        },
    };
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe('EchoGuard', () => {
    let deps: EchoGuardDeps;
    let guard: EchoGuard;

    beforeEach(() => {
        deps = makeMockDeps();
        guard = new EchoGuard(deps, 60_000);
    });

    describe('shouldSync', () => {
        it('returns true when no matching SyncEvent exists (no echo)', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue(null);

            const result = await guard.shouldSync('github', 'tkt-1', 'hash123');

            expect(result).toBe(true);
        });

        it('returns false when a matching SyncEvent exists (echo detected)', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue({
                id: 'se-existing',
                createdAt: new Date(),
            });

            const result = await guard.shouldSync('github', 'tkt-1', 'hash123');

            expect(result).toBe(false);
        });

        it('queries the direction pushes are recorded in', async () => {
            await guard.shouldSync('github', 'tkt-1', 'hash123');

            // A push is recorded with the plugin it was pushed TO as the
            // target, so that is what has to be matched. The old query asked
            // for the reverse pair, which no push has ever produced — which
            // is why the guard could not fire.
            expect(deps.prisma.syncEvent.findFirst).toHaveBeenCalledWith({
                where: {
                    entityId: 'tkt-1',
                    targetPlugin: 'github',
                    payloadHash: 'hash123',
                    status: { in: ['pending', 'success'] },
                    createdAt: { gte: expect.any(Date) },
                },
                orderBy: { createdAt: 'desc' },
            });
        });

        it('does not treat a failed push as an echo (the retry has to be allowed)', async () => {
            await guard.shouldSync('github', 'tkt-1', 'hash123');

            const callArgs = vi.mocked(deps.prisma.syncEvent.findFirst).mock.calls[0][0];
            const statuses = (callArgs.where.status as { in: string[] }).in;

            expect(statuses).toContain('pending');
            expect(statuses).toContain('success');
            expect(statuses).not.toContain('failure');
        });

        it('respects the configured echo window', async () => {
            const shortGuard = new EchoGuard(deps, 5_000);
            await shortGuard.shouldSync('github', 'tkt-1', 'hash123');

            const callArgs = vi.mocked(deps.prisma.syncEvent.findFirst).mock.calls[0][0];
            const cutoff = (callArgs.where.createdAt as { gte: Date }).gte;
            const now = Date.now();

            // The cutoff should be roughly 5 seconds ago (within 1 second tolerance)
            expect(now - cutoff.getTime()).toBeLessThan(6_000);
            expect(now - cutoff.getTime()).toBeGreaterThan(4_000);
        });
    });

    describe('recordSync', () => {
        it('creates a success SyncEvent', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue(null);

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'status_change',
                'hash123',
                'success',
            );

            expect(deps.prisma.syncEvent.create).toHaveBeenCalledWith({
                data: {
                    sourcePlugin: 'outpost',
                    targetPlugin: 'github',
                    entityType: 'ticket',
                    entityId: 'tkt-1',
                    action: 'status_change',
                    payloadHash: 'hash123',
                    status: 'success',
                    error: null,
                },
            });
        });

        it('creates a failure SyncEvent with error message', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue(null);

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'comment',
                'hash456',
                'failure',
                'API timeout',
            );

            expect(deps.prisma.syncEvent.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    status: 'failure',
                    error: 'API timeout',
                }),
            });
        });

        it('creates a conflict SyncEvent', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue(null);

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'status_change',
                'hash789',
                'conflict',
            );

            expect(deps.prisma.syncEvent.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    status: 'conflict',
                }),
            });
        });

        it('records a pending row before the work is enqueued', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue(null);

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'status_change',
                'hash123',
                'pending',
            );

            expect(deps.prisma.syncEvent.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ status: 'pending' }),
            });
        });

        it('does not record a second pending row for a change already in flight', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue({
                id: 'se-pending',
                createdAt: new Date(),
            });

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'status_change',
                'hash123',
                'pending',
            );

            expect(deps.prisma.syncEvent.create).not.toHaveBeenCalled();
        });

        it('resolves the pending row instead of adding a second one', async () => {
            vi.mocked(deps.prisma.syncEvent.findFirst).mockResolvedValue({
                id: 'se-pending',
                createdAt: new Date(),
            });

            await guard.recordSync(
                'outpost',
                'github',
                'tkt-1',
                'status_change',
                'hash123',
                'success',
            );

            expect(deps.prisma.syncEvent.update).toHaveBeenCalledWith({
                where: { id: 'se-pending' },
                data: { status: 'success', error: null },
            });
            expect(deps.prisma.syncEvent.create).not.toHaveBeenCalled();
        });
    });

    describe('computeHash', () => {
        it('produces deterministic hashes for the same input', () => {
            const h1 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'status_change',
                status: 'OPEN',
            });
            const h2 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'status_change',
                status: 'OPEN',
            });
            expect(h1).toBe(h2);
        });

        it('produces different hashes for different inputs', () => {
            const h1 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'status_change',
                status: 'OPEN',
            });
            const h2 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'status_change',
                status: 'CLOSED',
            });
            expect(h1).not.toBe(h2);
        });

        it('returns a 16-character hex string', () => {
            const hash = EchoGuard.computeHash({ entityId: 'tkt-1', comment: 'hello' });
            expect(hash).toMatch(/^[0-9a-f]{16}$/);
        });

        it('does not depend on the order the keys were written in', () => {
            const h1 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'comment',
                comment: 'hi',
            });
            const h2 = EchoGuard.computeHash({
                comment: 'hi',
                action: 'comment',
                entityId: 'tkt-1',
            });
            expect(h1).toBe(h2);
        });

        it('hashes an absent field the same as an undefined one', () => {
            const h1 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'comment',
                comment: 'hi',
            });
            const h2 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'comment',
                comment: 'hi',
                status: undefined,
            });
            expect(h1).toBe(h2);
        });

        it('covers nested keys', () => {
            // The old serialiser passed the top-level key list as the
            // JSON.stringify replacer, and an array replacer applies to
            // nested objects too — so a nested key that was not in the
            // top-level list was dropped and two different changes collided.
            const h1 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'label_change',
                labels: [{ name: 'bug' }],
            });
            const h2 = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'label_change',
                labels: [{ name: 'feature' }],
            });

            expect(h1).not.toBe(h2);
        });

        it('covers nested keys of a plain nested object', () => {
            const h1 = EchoGuard.computeHash({ entityId: 'tkt-1', meta: { a: 1, b: 2 } });
            const h2 = EchoGuard.computeHash({ entityId: 'tkt-1', meta: { a: 1, b: 3 } });

            expect(h1).not.toBe(h2);
        });
    });
});
