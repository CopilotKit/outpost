// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import type { prisma as PrismaInstance } from '@copilotkit/outpost/db';
import type { Worker as WorkerInstance } from '../worker.js';
import { JobType } from '../types.js';

const url = process.env.OUTPOST_TEST_DATABASE_URL;
// CI sets OUTPOST_REQUIRE_DB_TESTS=1: a missing URL must fail this file rather
// than let the only real-SQL coverage disappear behind a skip.
const requireDb = process.env.OUTPOST_REQUIRE_DB_TESTS === '1';

interface ClaimedJobRow {
    id: string;
    type: string;
    payload: unknown;
    attempts: number;
    maxAttempts: number;
    claimToken: string;
}

interface WorkerSql {
    reclaimStaleJobs(): Promise<void>;
    claimJobsForType(type: string, limit: number): Promise<ClaimedJobRow[]>;
    claimAndProcessJobs(limit: number): Promise<number>;
}

describe.skipIf(!url && !requireDb)('queue SQL against real Postgres', () => {
    let prisma: typeof PrismaInstance;
    let WorkerClass: typeof WorkerInstance;
    let worker: InstanceType<typeof WorkerClass>;
    let createdJobIds: string[];

    beforeAll(async () => {
        if (!url) {
            throw new Error('OUTPOST_REQUIRE_DB_TESTS=1 but OUTPOST_TEST_DATABASE_URL is not set');
        }
        process.env.DATABASE_URL = url;
        vi.resetModules();
        ({ prisma } = await import('@copilotkit/outpost/db'));
        ({ Worker: WorkerClass } = await import('../worker.js'));

        // The claim/reclaim sweeps below are global by design: they touch every
        // matching row, not just the fixtures this file creates. Pointing the suite
        // at a database that already has jobs would mutate unrelated rows, so fail
        // before the first sweep instead of cleaning up after ourselves.
        const existingJobs = await prisma.job.count();
        if (existingJobs !== 0) {
            throw new Error(
                'OUTPOST_TEST_DATABASE_URL must point to a database with an empty Job table',
            );
        }
    });

    afterAll(async () => {
        await prisma?.$disconnect();
    });

    beforeEach(async () => {
        createdJobIds = [];
        worker = new WorkerClass({
            defaultTimeoutMs: 5_000,
            jobTimeouts: { [JobType.AI_RESPONSE]: 120_000 },
        });
    });

    afterEach(async () => {
        await worker.stop();
        if (createdJobIds.length > 0) {
            await prisma.job.deleteMany({ where: { id: { in: createdJobIds } } });
        }
    });

    function sqlWorker(): WorkerSql {
        // The methods are private only to TypeScript. Calling them directly keeps
        // this suite on the production SQL without timers or handlers deciding
        // when a poll happens.
        return worker as unknown as WorkerSql;
    }

    async function createJob(
        overrides: {
            type?: string;
            status?: 'PENDING' | 'PROCESSING';
            attempts?: number;
            maxAttempts?: number;
            runAt?: Date;
            lockedAt?: Date | null;
            lockUntil?: Date | null;
            claimToken?: string | null;
            completedAt?: Date | null;
            progress?: number | null;
            error?: string | null;
            updatedAt?: Date;
        } = {},
    ) {
        const job = await prisma.job.create({
            data: {
                type: overrides.type ?? JobType.AI_RESPONSE,
                payload: { test: randomUUID() },
                status: overrides.status ?? 'PENDING',
                attempts: overrides.attempts ?? 0,
                maxAttempts: overrides.maxAttempts ?? 5,
                runAt: overrides.runAt ?? new Date(Date.now() - 60_000),
                lockedAt: overrides.lockedAt,
                lockUntil: overrides.lockUntil,
                claimToken: overrides.claimToken,
                completedAt: overrides.completedAt,
                progress: overrides.progress,
                error: overrides.error,
                updatedAt: overrides.updatedAt,
            },
        });
        createdJobIds.push(job.id);
        return job;
    }

    it('executes the claim SQL with per-type timeout lookup and fenced RETURNING rows', async () => {
        const due = await createJob({ type: JobType.AI_RESPONSE });
        const future = await createJob({
            type: JobType.AI_RESPONSE,
            runAt: new Date(Date.now() + 60_000),
        });
        const otherType = await createJob({ type: JobType.ESCALATION });

        const claimed = await sqlWorker().claimJobsForType(JobType.AI_RESPONSE, 10);

        expect(claimed.map((job) => job.id)).toEqual([due.id]);
        expect(claimed[0]).toMatchObject({
            type: JobType.AI_RESPONSE,
            attempts: 0,
            maxAttempts: 5,
        });
        expect(claimed[0].claimToken).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );

        const claimedRow = await prisma.job.findUniqueOrThrow({ where: { id: due.id } });
        expect(claimedRow.status).toBe('PROCESSING');
        expect(claimedRow.lockedAt).toBeInstanceOf(Date);
        expect(claimedRow.lockUntil).toBeInstanceOf(Date);
        expect(claimedRow.lockUntil!.getTime() - claimedRow.lockedAt!.getTime()).toBe(120_000);

        const otherClaimed = await sqlWorker().claimJobsForType(JobType.ESCALATION, 10);
        expect(otherClaimed.map((job) => job.id)).toEqual([otherType.id]);
        const otherRow = await prisma.job.findUniqueOrThrow({ where: { id: otherType.id } });
        expect(otherRow.lockUntil!.getTime() - otherRow.lockedAt!.getTime()).toBe(5_000);

        const futureRow = await prisma.job.findUniqueOrThrow({ where: { id: future.id } });
        expect(futureRow.status).toBe('PENDING');
        expect(futureRow.claimToken).toBeNull();
    });

    it('claims and completes due jobs through the default path', async () => {
        const due = await createJob({ type: JobType.AI_RESPONSE });
        const future = await createJob({
            type: JobType.AI_RESPONSE,
            runAt: new Date(Date.now() + 60_000),
        });
        worker.on(JobType.AI_RESPONSE, async () => ({ success: true }));

        await expect(sqlWorker().claimAndProcessJobs(10)).resolves.toBe(1);

        const completedRow = await prisma.job.findUniqueOrThrow({ where: { id: due.id } });
        expect(completedRow).toMatchObject({
            status: 'COMPLETED',
            attempts: 1,
            progress: 100,
            lockedAt: null,
            lockUntil: null,
            claimToken: null,
        });
        expect(completedRow.completedAt).toBeInstanceOf(Date);

        const futureRow = await prisma.job.findUniqueOrThrow({ where: { id: future.id } });
        expect(futureRow.status).toBe('PENDING');
        expect(futureRow.claimToken).toBeNull();
    });

    it('reclaims only claims past their recorded deadline plus the recovery grace', async () => {
        // The reclaim boundary is evaluated with the database clock, so stamp the
        // fixtures from SELECT NOW() rather than the test host's Date.now().
        const [{ now: databaseNow }] = await prisma.$queryRaw<
            Array<{ now: Date }>
        >`SELECT NOW() AS now`;
        const now = databaseNow.getTime();
        const live = await createJob({
            status: 'PROCESSING',
            lockedAt: new Date(now),
            lockUntil: new Date(now + 120_000),
            claimToken: 'live-claim',
        });
        const insideGrace = await createJob({
            status: 'PROCESSING',
            lockedAt: new Date(now - 120_000),
            lockUntil: new Date(now - 1_000),
            claimToken: 'grace-claim',
        });
        const stale = await createJob({
            status: 'PROCESSING',
            lockedAt: new Date(now - 120_000),
            lockUntil: new Date(now - 31_000),
            claimToken: 'stale-claim',
            progress: 42,
            error: 'x'.repeat(250),
        });

        await sqlWorker().reclaimStaleJobs();

        const liveRow = await prisma.job.findUniqueOrThrow({ where: { id: live.id } });
        expect(liveRow.status).toBe('PROCESSING');
        expect(liveRow.claimToken).toBe('live-claim');

        const graceRow = await prisma.job.findUniqueOrThrow({ where: { id: insideGrace.id } });
        expect(graceRow.status).toBe('PROCESSING');
        expect(graceRow.claimToken).toBe('grace-claim');

        const staleRow = await prisma.job.findUniqueOrThrow({ where: { id: stale.id } });
        expect(staleRow.status).toBe('PENDING');
        expect(staleRow.attempts).toBe(1);
        expect(staleRow.lockedAt).toBeNull();
        expect(staleRow.lockUntil).toBeNull();
        expect(staleRow.claimToken).toBeNull();
        expect(staleRow.progress).toBeNull();
        expect(staleRow.completedAt).toBeNull();
        expect(staleRow.runAt.getTime()).toBeGreaterThan(databaseNow.getTime());
        expect(staleRow.error).toContain('Worker claim was abandoned before completion');
        expect(staleRow.error).toContain(`(previous error: ${'x'.repeat(200)})`);
    });

    it('reclaims legacy rows only after the fixed ceiling', async () => {
        const now = Date.now();
        const oldLegacy = await createJob({
            status: 'PROCESSING',
            lockedAt: new Date(now - 20 * 60_000),
            lockUntil: null,
            claimToken: 'old-legacy-claim',
        });
        const recentLegacy = await createJob({
            status: 'PROCESSING',
            lockedAt: new Date(now - 5 * 60_000),
            lockUntil: null,
            claimToken: 'recent-legacy-claim',
        });

        const oldWithoutLock = await createJob({
            status: 'PROCESSING',
            lockedAt: null,
            lockUntil: null,
            updatedAt: new Date(now - 20 * 60_000),
        });
        const recentWithoutLock = await createJob({
            status: 'PROCESSING',
            lockedAt: null,
            lockUntil: null,
            updatedAt: new Date(now - 5 * 60_000),
        });

        await sqlWorker().reclaimStaleJobs();

        expect(
            (await prisma.job.findUniqueOrThrow({ where: { id: oldWithoutLock.id } })).status,
        ).toBe('PENDING');
        expect(
            (await prisma.job.findUniqueOrThrow({ where: { id: recentWithoutLock.id } })).status,
        ).toBe('PROCESSING');
        const oldRow = await prisma.job.findUniqueOrThrow({ where: { id: oldLegacy.id } });
        expect(oldRow.status).toBe('PENDING');
        expect(oldRow.attempts).toBe(1);
        expect(oldRow.claimToken).toBeNull();

        const recentRow = await prisma.job.findUniqueOrThrow({ where: { id: recentLegacy.id } });
        expect(recentRow.status).toBe('PROCESSING');
        expect(recentRow.claimToken).toBe('recent-legacy-claim');
    });

    it('dead-letters an abandoned final attempt without moving its runAt', async () => {
        const originalRunAt = new Date('2026-01-02T03:04:05.000Z');
        const [{ now: databaseNow }] = await prisma.$queryRaw<
            Array<{ now: Date }>
        >`SELECT NOW() AS now`;
        const now = databaseNow.getTime();
        const finalAttempt = await createJob({
            status: 'PROCESSING',
            attempts: 4,
            maxAttempts: 5,
            runAt: originalRunAt,
            lockedAt: new Date(now - 120_000),
            lockUntil: new Date(now - 31_000),
            claimToken: 'final-claim',
        });

        await sqlWorker().reclaimStaleJobs();

        const row = await prisma.job.findUniqueOrThrow({ where: { id: finalAttempt.id } });
        expect(row.status).toBe('DEAD_LETTER');
        expect(row.attempts).toBe(5);
        expect(row.completedAt).toBeInstanceOf(Date);
        expect(row.runAt).toEqual(originalRunAt);
        expect(row.lockedAt).toBeNull();
        expect(row.lockUntil).toBeNull();
        expect(row.claimToken).toBeNull();
    });

    it('keeps the reclaim deadline predicate indexable', async () => {
        // A tiny CI table makes the cost model prefer a sequential scan. Disabling
        // it inside this transaction makes the check deterministic: the assertion
        // is that the status + bare lockUntil predicate can use the shipped index,
        // not that Postgres chooses it for every table size.
        const rows = await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
            return tx.$queryRaw<Array<{ 'QUERY PLAN': string }>>`
                EXPLAIN (COSTS OFF)
                SELECT id FROM "Job"
                WHERE status = 'PROCESSING'
                  AND "lockUntil" < NOW() - (${30_000} * INTERVAL '1 millisecond')
            `;
        });

        expect(rows.map((row) => row['QUERY PLAN']).join('\n')).not.toContain('Seq Scan');
    });
});
