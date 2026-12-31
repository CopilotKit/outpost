import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockPrisma, mockQueue } from './helpers/mocks.js';

vi.mock('@copilotkit/outpost/db', () => mockPrisma());
vi.mock('@copilotkit/outpost/queue', () => mockQueue());

const mockParseInboundEvent = vi.fn().mockReturnValue({
    kind: 'follow_up',
    source: 'GITHUB_ISSUE',
    sourceId: 'CopilotKit/CopilotKit#42',
    sourceUrl: '',
    channel: 'CopilotKit/CopilotKit',
    body: 'I still have this problem after upgrading',
    author: 'user123 (999)',
    isBot: false,
    authorLogin: 'user123',
});
const mockPostSystemMessage = vi.fn().mockResolvedValue(undefined);
const mockPostResponse = vi.fn().mockResolvedValue(undefined);

// The reopen predicate is deliberately NOT stubbed — this webhook and the
// shared InboundHandler must agree on which statuses a customer reply reopens,
// so the test exercises the real shared implementation.
vi.mock('@copilotkit/outpost/shared', async (importActual) => ({
    ...(await importActual<typeof import('@copilotkit/outpost/shared')>()),
    truncate: vi.fn((str: string, _len: number) => str),
}));

// The adapter is mocked so the test never talks to GitHub, but the mirror
// helpers are the REAL ones: the gate that decides whether a comment reaches
// the Slack mirror is the thing under test, and a mocked copy of it would
// assert nothing.
vi.mock('@copilotkit/outpost/shared/platforms', async (importActual) => ({
    ...(await importActual<typeof import('@copilotkit/outpost/shared/platforms')>()),
    GitHubPlatformAdapter: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
        this.parseInboundEvent = mockParseInboundEvent;
        this.postSystemMessage = mockPostSystemMessage;
        this.postResponse = mockPostResponse;
        this.name = 'github';
    }),
    InboundHandler: vi.fn(),
}));

vi.mock('../lib/github-client.js', () => ({
    getOctokit: vi.fn().mockReturnValue({}),
}));

vi.mock('../config.js', () => ({
    config: {
        appId: 'test-app-id',
        privateKey: 'test-private-key',
        installationId: 'test-installation-id',
        webhookSecret: 'test-secret',
        port: 3200,
        teamLogins: ['teambot', 'admin-user'],
        allowedRepos: ['CopilotKit/CopilotKit'],
    },
}));

import { handleIssueComment } from '../webhooks/issue-comment.js';
import { prisma } from '@copilotkit/outpost/db';
import { createJob } from '@copilotkit/outpost/queue';
import { GitHubPlatformAdapter } from '@copilotkit/outpost/shared/platforms';
import type { EmitterWebhookEvent } from '@octokit/webhooks';

const TICKET = {
    id: 'ticket-1',
    displayId: 'TKT-GH01',
    status: 'OPEN',
    priority: 'MEDIUM',
    source: 'GITHUB_ISSUE',
    sourceId: '42',
};

function makeEvent(
    overrides: Record<string, unknown> = {},
): EmitterWebhookEvent<'issue_comment.created'> {
    return {
        id: 'evt-1',
        name: 'issue_comment',
        payload: {
            action: 'created',
            comment: {
                body: 'I still have this problem after upgrading',
                id: 100,
                ...((overrides.comment as Record<string, unknown>) ?? {}),
            },
            issue: {
                number: 42,
                ...((overrides.issue as Record<string, unknown>) ?? {}),
            },
            repository: {
                full_name: 'CopilotKit/CopilotKit',
                ...((overrides.repository as Record<string, unknown>) ?? {}),
            },
            sender: {
                login: 'user123',
                id: 999,
                type: 'User',
                ...((overrides.sender as Record<string, unknown>) ?? {}),
            },
            ...overrides,
        },
    } as unknown as EmitterWebhookEvent<'issue_comment.created'>;
}

describe('handleIssueComment', () => {
    beforeEach(() => {
        // Primary lookup via TicketExternalLink
        vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
            id: 'link-1',
            ticketId: 'ticket-1',
            plugin: 'github',
            externalId: 'CopilotKit/CopilotKit#42',
            ticket: TICKET,
        } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
            infer T
        >
            ? T
            : never);

        // Legacy fallback (should not be reached when link exists)
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T>
                ? T
                : never,
        );
        vi.mocked(prisma.message.create).mockResolvedValue({
            id: 'msg-1',
        } as ReturnType<typeof prisma.message.create> extends Promise<infer T> ? T : never);
        // Default: not a team member (no DB match either)
        vi.mocked(prisma.user.findFirst).mockResolvedValue(null);
    });

    it('skips comments from bots', async () => {
        const event = makeEvent({
            sender: { login: 'bot[bot]', id: 1, type: 'Bot' },
        });
        await handleIssueComment(event);

        expect(prisma.ticket.findFirst).not.toHaveBeenCalled();
    });

    it('ignores comments on issues without tracked tickets', async () => {
        vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue(null);
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(null);
        const event = makeEvent();
        await handleIssueComment(event);

        expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('uses GitHubPlatformAdapter to parse the comment event', async () => {
        const event = makeEvent();
        await handleIssueComment(event);

        expect(GitHubPlatformAdapter).toHaveBeenCalled();
        expect(mockParseInboundEvent).toHaveBeenCalledWith({
            action: 'created',
            comment: event.payload.comment,
            issue: event.payload.issue,
            repository: event.payload.repository,
            sender: event.payload.sender,
        });
    });

    // ONE RESPONSE PER TICKET. Outpost answers the issue body and then stays out
    // of the comment thread — including when the original reporter follows up.
    // This used to assert the opposite, locking in the behaviour where the bot
    // kept commenting on issues a human had already taken over.
    it('appends a comment without enqueuing an AI response for non-team-member', async () => {
        const event = makeEvent();
        await handleIssueComment(event);

        expect(prisma.message.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                ticketId: 'ticket-1',
                type: 'USER',
                content: 'I still have this problem after upgrading',
            }),
        });

        expect(createJob).not.toHaveBeenCalled();
    });

    it('does not enqueue AI response for team member comments (static list)', async () => {
        const event = makeEvent({
            sender: { login: 'admin-user', id: 555, type: 'User' },
        });
        await handleIssueComment(event);

        // Should still save the message
        expect(prisma.message.create).toHaveBeenCalled();

        // Should NOT enqueue an AI response
        expect(createJob).not.toHaveBeenCalled();
    });

    it('does not enqueue AI response for team member comments (DB lookup)', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({
            id: 'u-1',
            email: 'team@copilotkit.ai',
        } as ReturnType<typeof prisma.user.findFirst> extends Promise<infer T> ? T : never);
        vi.mocked(prisma.teamMember.findUnique).mockResolvedValue({
            id: 'tm-1',
        } as ReturnType<typeof prisma.teamMember.findUnique> extends Promise<infer T> ? T : never);

        const event = makeEvent();
        await handleIssueComment(event);

        expect(prisma.message.create).toHaveBeenCalled();
        expect(createJob).not.toHaveBeenCalled();
    });

    it('reopens ticket when customer replies to a resolved ticket', async () => {
        const resolvedTicket = { ...TICKET, status: 'RESOLVED' };
        vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
            id: 'link-1',
            ticketId: 'ticket-1',
            plugin: 'github',
            externalId: 'CopilotKit/CopilotKit#42',
            ticket: resolvedTicket,
        } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
            infer T
        >
            ? T
            : never);

        const event = makeEvent();
        await handleIssueComment(event);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: { status: 'OPEN' },
        });
    });

    // The three dormant statuses a customer comment must reopen. This path used
    // to omit CLOSED, so a comment on a closed GitHub issue reached nobody:
    // replies no longer trigger an AI response, which makes the reopen the only
    // signal that gets a human's attention.
    it.each(['WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED'])(
        'reopens a %s ticket when a customer comments',
        async (status) => {
            vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
                id: 'link-1',
                ticketId: 'ticket-1',
                plugin: 'github',
                externalId: 'CopilotKit/CopilotKit#42',
                ticket: { ...TICKET, status },
            } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
                infer T
            >
                ? T
                : never);

            await handleIssueComment(makeEvent());

            expect(prisma.ticket.update).toHaveBeenCalledWith({
                where: { id: 'ticket-1' },
                data: { status: 'OPEN' },
            });
        },
    );

    it.each(['OPEN', 'IN_PROGRESS', 'WAITING_ON_TEAM'])(
        'does not touch the status of a %s ticket on a customer comment',
        async (status) => {
            vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
                id: 'link-1',
                ticketId: 'ticket-1',
                plugin: 'github',
                externalId: 'CopilotKit/CopilotKit#42',
                ticket: { ...TICKET, status },
            } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
                infer T
            >
                ? T
                : never);

            await handleIssueComment(makeEvent());

            expect(prisma.message.create).toHaveBeenCalled();
            expect(prisma.ticket.update).not.toHaveBeenCalled();
        },
    );

    it('updates status when team member replies to WAITING_ON_TEAM ticket', async () => {
        const waitingTicket = { ...TICKET, status: 'WAITING_ON_TEAM' };
        vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
            id: 'link-1',
            ticketId: 'ticket-1',
            plugin: 'github',
            externalId: 'CopilotKit/CopilotKit#42',
            ticket: waitingTicket,
        } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
            infer T
        >
            ? T
            : never);

        const event = makeEvent({
            sender: { login: 'teambot', id: 777, type: 'User' },
        });
        await handleIssueComment(event);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: { status: 'WAITING_ON_CUSTOMER' },
        });
    });

    it('ignores comments on non-allowlisted repos (e.g. CopilotKit/outpost)', async () => {
        const event = makeEvent({ repository: { full_name: 'CopilotKit/outpost' } });
        await handleIssueComment(event);

        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(createJob).not.toHaveBeenCalled();
    });

    // ─── The Slack ticket mirror ────────────────────────────────────────────
    // A GitHub comment is a community follow-up, and the mirror is supposed to
    // carry the whole life of a ticket. It used to stop at the AI reply: the
    // comment reached the ticket but never the mirror, and nothing logged the
    // gap — so an engineer reading the Slack thread saw a ticket with one
    // answer and read it as the reporter having gone quiet.
    describe('Slack mirror', () => {
        const originalMode = process.env.SLACK_MIRROR_MODE;
        const originalChannel = process.env.SLACK_MIRROR_CHANNEL_ID;

        beforeEach(() => {
            process.env.SLACK_MIRROR_MODE = 'live';
            process.env.SLACK_MIRROR_CHANNEL_ID = 'C09AB2CD3EF';
        });

        afterEach(() => {
            if (originalMode === undefined) delete process.env.SLACK_MIRROR_MODE;
            else process.env.SLACK_MIRROR_MODE = originalMode;
            if (originalChannel === undefined) delete process.env.SLACK_MIRROR_CHANNEL_ID;
            else process.env.SLACK_MIRROR_CHANNEL_ID = originalChannel;
        });

        it('mirrors the comment into the ticket thread as a reply, not a new root', async () => {
            await handleIssueComment(makeEvent());

            expect(createJob).toHaveBeenCalledWith('SLACK_MIRROR', {
                ticketId: 'ticket-1',
                source: 'github',
                kind: 'reply',
                messageId: 'msg-1',
            });
        });

        it('mirrors a team member comment too — the thread is the whole ticket', async () => {
            await handleIssueComment(
                makeEvent({ sender: { login: 'teambot', id: 777, type: 'User' } }),
            );

            expect(createJob).toHaveBeenCalledWith(
                'SLACK_MIRROR',
                expect.objectContaining({ kind: 'reply', messageId: 'msg-1' }),
            );
        });

        it('does not enqueue a mirror job when the mirror is off', async () => {
            process.env.SLACK_MIRROR_MODE = 'off';
            await handleIssueComment(makeEvent());

            expect(createJob).not.toHaveBeenCalled();
        });

        it('does not enqueue a mirror job while no channel is configured', async () => {
            delete process.env.SLACK_MIRROR_CHANNEL_ID;
            await handleIssueComment(makeEvent());

            expect(createJob).not.toHaveBeenCalled();
        });

        it('does not enqueue a mirror job for a source the mirror does not cover', async () => {
            vi.mocked(prisma.ticketExternalLink.findUnique).mockResolvedValue({
                id: 'link-1',
                ticketId: 'ticket-1',
                plugin: 'github',
                externalId: 'CopilotKit/CopilotKit#42',
                ticket: { ...TICKET, source: 'WEB' },
            } as unknown as ReturnType<typeof prisma.ticketExternalLink.findUnique> extends Promise<
                infer T
            >
                ? T
                : never);

            await handleIssueComment(makeEvent());

            expect(prisma.message.create).toHaveBeenCalled();
            expect(createJob).not.toHaveBeenCalled();
        });
    });
});
