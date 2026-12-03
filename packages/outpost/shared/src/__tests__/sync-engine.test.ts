/**
 * Tests for SyncEngine — plugin registry, fan-out, echo detection,
 * and SyncEvent recording.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SyncEngine } from '../sync/engine.js';
import type { SyncEngineDeps } from '../sync/engine.js';
import { EchoGuard } from '../sync/echo-guard.js';
import type {
    ExternalTracker,
    InternalTracker,
    WebhookEvent,
    TicketChange,
    TicketExternalLinkRef,
    TeamMemberRef,
} from '../sync/types.js';
import { TicketStatus, TicketPriority } from '../types.js';

// ─── Mock Factories ────────────────────────────────────────────────────────

function makeMockDeps(): SyncEngineDeps {
    return {
        prisma: {
            syncEvent: {
                findFirst: vi.fn().mockResolvedValue(null),
                create: vi.fn().mockResolvedValue({ id: 'se-1' }),
                update: vi.fn().mockResolvedValue({ id: 'se-1' }),
            },
            ticketExternalLink: {
                findMany: vi.fn().mockResolvedValue([]),
                findUnique: vi.fn().mockResolvedValue(null),
            },
            ticket: {
                findUnique: vi.fn().mockResolvedValue(null),
                update: vi.fn().mockResolvedValue({}),
            },
            message: {
                create: vi.fn().mockResolvedValue({ id: 'msg-1' }),
            },
        },
        createJob: vi.fn().mockResolvedValue('job-1'),
    };
}

function makeExternalTracker(name: string): ExternalTracker {
    return {
        name,
        onWebhookReceived: vi.fn().mockResolvedValue(null),
        pushStatusChange: vi.fn().mockResolvedValue(undefined),
        pushComment: vi.fn().mockResolvedValue(undefined),
        pushLabels: vi.fn().mockResolvedValue(undefined),
        mapStatusToOutpost: vi.fn().mockReturnValue(TicketStatus.OPEN),
        mapStatusFromOutpost: vi.fn().mockReturnValue('open'),
    };
}

function makeInternalTracker(name: string): InternalTracker {
    return {
        ...makeExternalTracker(name),
        pushNewIssue: vi.fn().mockResolvedValue('ext-123'),
        pushAssignee: vi.fn().mockResolvedValue(undefined),
        pushPriority: vi.fn().mockResolvedValue(undefined),
        mapPriorityToOutpost: vi.fn().mockReturnValue(TicketPriority.MEDIUM),
        mapPriorityFromOutpost: vi.fn().mockReturnValue('medium'),
        mapUserToMember: vi.fn().mockResolvedValue(null),
    };
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('SyncEngine', () => {
    let deps: SyncEngineDeps;
    let engine: SyncEngine;

    beforeEach(() => {
        deps = makeMockDeps();
        engine = new SyncEngine(deps);
    });

    // ─── Plugin Registry ───────────────────────────────────────────

    describe('plugin registry', () => {
        it('registers an external tracker and retrieves it', () => {
            const tracker = makeExternalTracker('github');
            engine.registerExternalTracker(tracker);

            expect(engine.getPlugin('github')).toBe(tracker);
            expect(engine.getPluginNames()).toContain('github');
        });

        it('registers an internal tracker and retrieves it', () => {
            const tracker = makeInternalTracker('linear');
            engine.registerInternalTracker(tracker);

            expect(engine.getPlugin('linear')).toBe(tracker);
            expect(engine.isInternalTracker('linear')).toBe(true);
        });

        it('throws on duplicate plugin name', () => {
            engine.registerExternalTracker(makeExternalTracker('github'));

            expect(() => {
                engine.registerExternalTracker(makeExternalTracker('github'));
            }).toThrow('Plugin "github" is already registered');
        });

        it('throws when registering internal tracker with existing external name', () => {
            engine.registerExternalTracker(makeExternalTracker('github'));

            expect(() => {
                engine.registerInternalTracker(makeInternalTracker('github'));
            }).toThrow('Plugin "github" is already registered');
        });

        it('returns undefined for unregistered plugin', () => {
            expect(engine.getPlugin('nonexistent')).toBeUndefined();
        });

        it('isInternalTracker returns false for external tracker', () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            expect(engine.isInternalTracker('github')).toBe(false);
        });
    });

    // ─── Fan-Out ───────────────────────────────────────────────────

    describe('onTicketChange (fan-out)', () => {
        it('enqueues jobs for all plugins except the source', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));
            engine.registerInternalTracker(makeInternalTracker('linear'));

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'status_change',
                status: TicketStatus.RESOLVED,
            };

            const result = await engine.onTicketChange('tkt-1', change, 'github');

            expect(result.success).toBe(true);
            // Should notify gitlab and linear, but NOT github (the source)
            expect(result.pluginsNotified).toBe(2);
            expect(deps.createJob).toHaveBeenCalledTimes(2);

            // Verify the job payloads
            const calls = vi.mocked(deps.createJob).mock.calls;
            const targetPlugins = calls.map((c) => (c[1] as Record<string, unknown>).targetPlugin);
            expect(targetPlugins).toContain('gitlab');
            expect(targetPlugins).toContain('linear');
            expect(targetPlugins).not.toContain('github');
        });

        it('skips source plugin even when it is the only one', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'comment',
                comment: 'hello',
            };

            const result = await engine.onTicketChange('tkt-1', change, 'github');

            expect(result.success).toBe(true);
            expect(result.pluginsNotified).toBe(0);
            expect(deps.createJob).not.toHaveBeenCalled();
        });

        it('reports errors when createJob fails', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));

            vi.mocked(deps.createJob).mockRejectedValue(new Error('queue down'));

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'label_change',
                labels: ['bug'],
            };

            const result = await engine.onTicketChange('tkt-1', change, 'github');

            expect(result.success).toBe(false);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0].plugin).toBe('gitlab');
            expect(result.errors[0].error).toBe('queue down');
        });
    });

    // ─── Echo Detection ────────────────────────────────────────────

    describe('echo detection', () => {
        it('skips the fan-out of an inbound change that was already pushed to the plugin', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));

            // A record for this change and this plugin: it is already in
            // flight or already delivered, so pushing it again is the echo
            // loop the guard exists to stop.
            vi.mocked(deps.prisma.syncEvent!.findFirst).mockResolvedValue({
                id: 'se-existing',
                createdAt: new Date(),
            });

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'status_change',
                status: TicketStatus.CLOSED,
            };

            const result = await engine.onTicketChange('tkt-1', change, 'github', {
                inbound: true,
            });

            expect(result.success).toBe(true);
            // Echo detected, so no jobs should be created
            expect(result.pluginsNotified).toBe(0);
            expect(deps.createJob).not.toHaveBeenCalled();
        });

        it('does not skip when no matching SyncEvent exists', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));

            vi.mocked(deps.prisma.syncEvent!.findFirst).mockResolvedValue(null);

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'comment',
                comment: 'test',
            };

            const result = await engine.onTicketChange('tkt-1', change, 'github', {
                inbound: true,
            });

            expect(result.pluginsNotified).toBe(1);
        });

        it('does not skip a local change that matches a recent push', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));

            vi.mocked(deps.prisma.syncEvent!.findFirst).mockResolvedValue({
                id: 'se-existing',
                createdAt: new Date(),
            });

            const change: TicketChange = {
                externalId: 'ext-1',
                action: 'status_change',
                status: TicketStatus.CLOSED,
            };

            const result = await engine.onTicketChange('tkt-1', change, 'discord');

            // The guard compares the CONTENT of two changes, so applying it
            // to a local change would drop a legitimate "reopen and resolve
            // again" that lands inside the echo window.
            expect(result.pluginsNotified).toBe(2);
            expect(deps.createJob).toHaveBeenCalledTimes(2);
        });
    });

    // ─── Echo Record ───────────────────────────────────────────────

    describe('echo record', () => {
        it('records the push as pending BEFORE the job is enqueued', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));

            await engine.onTicketChange(
                'tkt-1',
                { externalId: 'ext-1', action: 'status_change', status: TicketStatus.CLOSED },
                'discord',
            );

            expect(deps.prisma.syncEvent!.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    sourcePlugin: 'outpost',
                    targetPlugin: 'github',
                    entityId: 'tkt-1',
                    action: 'status_change',
                    status: 'pending',
                }),
            });

            // The record has to exist before the job does: two changes that
            // arrive while the first is still queued both pass a check that
            // only looks at what has been enqueued.
            const recordOrder = vi.mocked(deps.prisma.syncEvent!.create).mock
                .invocationCallOrder[0];
            const jobOrder = vi.mocked(deps.createJob).mock.invocationCallOrder[0];
            expect(recordOrder).toBeLessThan(jobOrder);
        });

        it('marks the record as failed when the job cannot be enqueued', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            vi.mocked(deps.createJob).mockRejectedValue(new Error('queue down'));

            await engine.onTicketChange(
                'tkt-1',
                { externalId: 'ext-1', action: 'status_change', status: TicketStatus.CLOSED },
                'discord',
            );

            expect(deps.prisma.syncEvent!.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    status: 'failure',
                    error: 'queue down',
                }),
            });
        });

        it('does not let the target plugin change the hash of a change', async () => {
            engine.registerExternalTracker(makeExternalTracker('github'));
            engine.registerExternalTracker(makeExternalTracker('gitlab'));

            await engine.onTicketChange(
                'tkt-1',
                { externalId: 'ext-1', action: 'status_change', status: TicketStatus.CLOSED },
                'discord',
            );

            const hashes = vi
                .mocked(deps.prisma.syncEvent!.create)
                .mock.calls.map((call) => (call[0].data as { payloadHash: string }).payloadHash);

            expect(hashes).toHaveLength(2);
            expect(new Set(hashes).size).toBe(1);
        });
    });

    // ─── SyncEvent Recording ───────────────────────────────────────

    describe('recordSyncEvent', () => {
        it('creates a success SyncEvent via EchoGuard', async () => {
            await engine.recordSyncEvent(
                'outpost',
                'github',
                'ticket',
                'tkt-1',
                'status_change',
                'abc123',
                'success',
            );

            expect(deps.prisma.syncEvent!.create).toHaveBeenCalledWith({
                data: {
                    sourcePlugin: 'outpost',
                    targetPlugin: 'github',
                    entityType: 'ticket',
                    entityId: 'tkt-1',
                    action: 'status_change',
                    payloadHash: 'abc123',
                    status: 'success',
                    error: null,
                },
            });
        });

        it('creates a failure SyncEvent with error message via EchoGuard', async () => {
            await engine.recordSyncEvent(
                'outpost',
                'github',
                'ticket',
                'tkt-1',
                'comment',
                'def456',
                'failure',
                'API rate limited',
            );

            expect(deps.prisma.syncEvent!.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    status: 'failure',
                    error: 'API rate limited',
                }),
            });
        });
    });

    // ─── Webhook Processing ────────────────────────────────────────

    describe('onWebhookReceived', () => {
        it('returns error when plugin is not registered', async () => {
            const event: WebhookEvent = {
                plugin: 'unknown',
                eventType: 'issue.opened',
                payload: {},
            };

            const result = await engine.onWebhookReceived('unknown', event);

            expect(result.success).toBe(false);
            expect(result.errors[0].error).toContain('not registered');
        });

        it('returns success with 0 notifications when plugin skips event', async () => {
            const tracker = makeExternalTracker('github');
            vi.mocked(tracker.onWebhookReceived).mockResolvedValue(null);
            engine.registerExternalTracker(tracker);

            const event: WebhookEvent = {
                plugin: 'github',
                eventType: 'ping',
                payload: {},
            };

            const result = await engine.onWebhookReceived('github', event);

            expect(result.success).toBe(true);
            expect(result.pluginsNotified).toBe(0);
        });

        it('updates ticket status and fans out on status_change webhook', async () => {
            const github = makeExternalTracker('github');
            const linear = makeInternalTracker('linear');

            const change: TicketChange = {
                externalId: 'gh-issue-42',
                action: 'status_change',
                status: TicketStatus.RESOLVED,
            };
            vi.mocked(github.onWebhookReceived).mockResolvedValue(change);

            engine.registerExternalTracker(github);
            engine.registerInternalTracker(linear);

            // Simulate finding the linked ticket
            vi.mocked(deps.prisma.ticketExternalLink.findUnique).mockResolvedValue({
                id: 'link-1',
                ticketId: 'tkt-1',
                plugin: 'github',
                externalId: 'gh-issue-42',
                externalUrl: 'https://github.com/org/repo/issues/42',
                metadata: null,
            });

            const event: WebhookEvent = {
                plugin: 'github',
                eventType: 'issues.closed',
                payload: { action: 'closed' },
            };

            const result = await engine.onWebhookReceived('github', event);

            // Should have updated the ticket status locally
            expect(deps.prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'tkt-1' },
                data: { status: TicketStatus.RESOLVED },
            });

            // Should have fanned out to linear (not github)
            expect(result.pluginsNotified).toBe(1);
        });

        it('returns success with 0 notifications when no link found', async () => {
            const github = makeExternalTracker('github');
            vi.mocked(github.onWebhookReceived).mockResolvedValue({
                externalId: 'orphan-123',
                action: 'comment',
                comment: 'hello',
            });
            engine.registerExternalTracker(github);

            vi.mocked(deps.prisma.ticketExternalLink.findUnique).mockResolvedValue(null);

            const result = await engine.onWebhookReceived('github', {
                plugin: 'github',
                eventType: 'issue_comment.created',
                payload: {},
            });

            expect(result.success).toBe(true);
            expect(result.pluginsNotified).toBe(0);
        });
    });

    // ─── Inbound Application ────────────────────────────────────────

    describe('onWebhookReceived — applying the change locally', () => {
        function linkTo(ticketId: string, plugin: string, externalId: string) {
            vi.mocked(deps.prisma.ticketExternalLink.findUnique).mockResolvedValue({
                id: 'link-1',
                ticketId,
                plugin,
                externalId,
                externalUrl: null,
                metadata: null,
            });
        }

        async function receive(tracker: ExternalTracker | InternalTracker, change: TicketChange) {
            vi.mocked(tracker.onWebhookReceived).mockResolvedValue(change);
            if ('pushNewIssue' in tracker) {
                engine.registerInternalTracker(tracker as InternalTracker);
            } else {
                engine.registerExternalTracker(tracker);
            }
            return engine.onWebhookReceived(tracker.name, {
                plugin: tracker.name,
                eventType: 'update',
                payload: {},
            });
        }

        it('applies a status change to the ticket', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');

            await receive(linear, {
                externalId: 'lin-1',
                action: 'status_change',
                status: TicketStatus.RESOLVED,
            });

            expect(deps.prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'tkt-1' },
                data: { status: TicketStatus.RESOLVED },
            });
        });

        it('applies a close to the ticket as a closed status', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');

            await receive(linear, {
                externalId: 'lin-1',
                action: 'close',
            });

            expect(deps.prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'tkt-1' },
                data: { status: TicketStatus.CLOSED },
            });
        });

        it('applies a priority change to the ticket', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');

            await receive(linear, {
                externalId: 'lin-1',
                action: 'priority_change',
                priority: TicketPriority.HIGH,
            });

            expect(deps.prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'tkt-1' },
                data: { priority: TicketPriority.HIGH },
            });
        });

        it('applies an assignee change to the ticket', async () => {
            const linear = makeInternalTracker('linear');
            vi.mocked(linear.mapUserToMember).mockResolvedValue({
                id: 'member-1',
                name: 'Robin',
                email: 'robin@example.com',
            });
            linkTo('tkt-1', 'linear', 'lin-1');

            await receive(linear, {
                externalId: 'lin-1',
                action: 'assignee_change',
                assigneeExternalId: 'user-9',
            });

            expect(deps.prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'tkt-1' },
                data: { assigneeId: 'member-1' },
            });
        });

        it('records an inbound comment as a message on the ticket', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');

            await receive(linear, {
                externalId: 'lin-1',
                action: 'comment',
                comment: 'still broken',
                metadata: { senderLogin: 'octocat' },
            });

            expect(deps.prisma.message!.create).toHaveBeenCalledWith({
                data: {
                    ticketId: 'tkt-1',
                    author: 'octocat (linear)',
                    content: 'still broken',
                    type: 'USER',
                },
            });
        });

        it('reports a label change as unsupported instead of dropping it', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');

            const result = await receive(linear, {
                externalId: 'lin-1',
                action: 'label_change',
                labels: ['bug'],
            });

            expect(result.success).toBe(false);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0].action).toBe('label_change');
            expect(result.errors[0].error).toContain('unsupported');
        });

        it('reports an assignee that maps to no team member as unsupported', async () => {
            const linear = makeInternalTracker('linear');
            vi.mocked(linear.mapUserToMember).mockResolvedValue(null);
            linkTo('tkt-1', 'linear', 'lin-1');

            const result = await receive(linear, {
                externalId: 'lin-1',
                action: 'assignee_change',
                assigneeExternalId: 'user-9',
            });

            expect(result.success).toBe(false);
            expect(result.errors[0].error).toContain('no team member');
        });

        it('does not fan out a change that is our own push coming back', async () => {
            const linear = makeInternalTracker('linear');
            linkTo('tkt-1', 'linear', 'lin-1');
            const other = makeExternalTracker('github');
            engine.registerExternalTracker(other);

            // A record for this change and this tracker: we pushed it, and
            // the tracker is handing it back.
            vi.mocked(deps.prisma.syncEvent!.findFirst).mockResolvedValue({
                id: 'se-existing',
                createdAt: new Date(),
            });

            const result = await receive(linear, {
                externalId: 'lin-1',
                action: 'status_change',
                status: TicketStatus.RESOLVED,
            });

            expect(result.pluginsNotified).toBe(0);
            expect(deps.createJob).not.toHaveBeenCalled();
        });
    });

    // ─── Hash Computation ──────────────────────────────────────────

    describe('computeHash', () => {
        it('produces deterministic hashes for the same input', () => {
            const h1 = engine.computeHash('tkt-1', 'status_change', {
                status: 'RESOLVED',
            });
            const h2 = engine.computeHash('tkt-1', 'status_change', {
                status: 'RESOLVED',
            });
            expect(h1).toBe(h2);
        });

        it('produces different hashes for different inputs', () => {
            const h1 = engine.computeHash('tkt-1', 'status_change', {
                status: 'RESOLVED',
            });
            const h2 = engine.computeHash('tkt-1', 'status_change', {
                status: 'CLOSED',
            });
            expect(h1).not.toBe(h2);
        });

        it('returns a 16-character hex string', () => {
            const hash = engine.computeHash('tkt-1', 'comment', {
                comment: 'hello',
            });
            expect(hash).toMatch(/^[0-9a-f]{16}$/);
        });

        it('does not depend on the plugin the change is pushed to', () => {
            // The hash covers the change, not its destination: a change that
            // comes back from a tracker has to hash the same as the push
            // that caused it, or the guard cannot recognise its own echo.
            const viaEngine = engine.computeHash('tkt-1', 'status_change', {
                status: 'RESOLVED',
            });
            const viaGuard = EchoGuard.computeHash({
                entityId: 'tkt-1',
                action: 'status_change',
                status: 'RESOLVED',
            });
            expect(viaEngine).toBe(viaGuard);
        });
    });
});
