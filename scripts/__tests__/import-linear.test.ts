/**
 * Tests for the Linear bulk import script.
 *
 * Mocks both @linear/sdk and Prisma to verify import logic
 * without real API or database calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock Setup ────────────────────────────────────────────────────────────

// We test importLinearIssues directly by importing the function.
// Since the script uses @linear/sdk and @prisma/client, we mock them.

vi.mock('@linear/sdk', () => ({
    LinearClient: vi.fn(),
}));

vi.mock('@prisma/client', () => ({
    PrismaClient: vi.fn(),
}));

// Import after mocks are set up
import { importLinearIssues } from '../import-linear.js';

// ─── Helpers ───────────────────────────────────────────────────────────────

function makeIssue(overrides: Record<string, unknown> = {}) {
    return {
        id: 'issue-1',
        identifier: 'LIN-1',
        title: 'Test Issue',
        description: 'Test description',
        url: 'https://linear.app/team/issue/LIN-1',
        priority: 3,
        createdAt: new Date('2024-01-02T03:04:05.000Z'),
        state: Promise.resolve({ name: 'In Progress' }),
        labels: vi.fn().mockResolvedValue({
            nodes: [{ name: 'Bug' }],
            pageInfo: { hasNextPage: false, endCursor: null },
        }),
        comments: vi.fn().mockResolvedValue({
            nodes: [
                {
                    body: 'First comment',
                    createdAt: new Date('2024-01-02T04:05:06.000Z'),
                    user: Promise.resolve({ name: 'Alice' }),
                },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
        }),
        attachments: vi.fn().mockResolvedValue({ nodes: [] }),
        ...overrides,
    };
}

function makeMockLinearClient(issues: ReturnType<typeof makeIssue>[] = [makeIssue()]) {
    return {
        issues: vi.fn().mockResolvedValue({
            nodes: issues,
            pageInfo: { hasNextPage: false, endCursor: null },
        }),
    };
}

function makeMockPrisma() {
    const prisma = {
        ticket: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi
                .fn()
                .mockImplementation(({ data }: { data: { displayId: string } }) =>
                    Promise.resolve({ id: `ticket-${data.displayId}` }),
                ),
        },
        ticketExternalLink: {
            findUnique: vi.fn().mockResolvedValue(null),
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: 'link-1' }),
        },
        message: {
            createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: vi.fn(),
        $disconnect: vi.fn().mockResolvedValue(undefined),
    };
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
    return prisma;
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('importLinearIssues', () => {
    let mockLinear: ReturnType<typeof makeMockLinearClient>;
    let mockPrisma: ReturnType<typeof makeMockPrisma>;

    beforeEach(() => {
        vi.clearAllMocks();
        mockLinear = makeMockLinearClient();
        mockPrisma = makeMockPrisma();
    });

    it('creates tickets with correct data', async () => {
        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.created).toBe(1);
        expect(report.failed).toBe(0);
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
            timeout: 30_000,
        });

        // Ticket was created
        expect(mockPrisma.ticket.create).toHaveBeenCalledTimes(1);
        const ticketData = (mockPrisma.ticket.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
            .data;
        expect(ticketData.title).toBe('Test Issue');
        expect(ticketData.description).toBe('Test description');
        expect(ticketData.status).toBe('IN_PROGRESS');
        expect(ticketData.priority).toBe('MEDIUM'); // priority 3 → MEDIUM
        expect(ticketData.displayId).toMatch(/^TKT-[A-Z2-9]{8}$/);
        expect(ticketData.createdAt).toEqual(new Date('2024-01-02T03:04:05.000Z'));

        // External link was created
        expect(mockPrisma.ticketExternalLink.create).toHaveBeenCalledTimes(1);
        const linkData = (mockPrisma.ticketExternalLink.create as ReturnType<typeof vi.fn>).mock
            .calls[0][0].data;
        expect(linkData.plugin).toBe('linear');
        expect(linkData.externalId).toBe('issue-1');

        // Comments were imported in one bulk write
        expect(mockPrisma.message.createMany).toHaveBeenCalledTimes(1);
        const msgData = (mockPrisma.message.createMany as ReturnType<typeof vi.fn>).mock.calls[0][0]
            .data[0];
        expect(msgData.content).toBe('First comment');
        expect(msgData.author).toBe('Alice');
        expect(msgData.createdAt).toEqual(new Date('2024-01-02T04:05:06.000Z'));
    });

    it('skips already-linked issues', async () => {
        mockPrisma.ticketExternalLink.findUnique = vi.fn().mockResolvedValue({
            id: 'existing-link',
            ticketId: 'existing-ticket',
        });

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.skipped).toBe(1);
        expect(report.created).toBe(0);
        expect(mockPrisma.ticket.create).not.toHaveBeenCalled();
    });

    it('matches via GitHub cross-reference', async () => {
        const issueWithAttachment = makeIssue({
            attachments: vi.fn().mockResolvedValue({
                nodes: [{ url: 'https://github.com/org/repo/issues/42' }],
            }),
        });
        mockLinear = makeMockLinearClient([issueWithAttachment]);

        // Simulate finding a GitHub-linked ticket
        mockPrisma.ticketExternalLink.findFirst = vi.fn().mockResolvedValue({
            ticketId: 'github-ticket-1',
        });

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.matched).toBe(1);
        expect(report.created).toBe(0);

        // Should create the link to the existing ticket
        expect(mockPrisma.ticketExternalLink.create).toHaveBeenCalledTimes(1);
        const linkData = (mockPrisma.ticketExternalLink.create as ReturnType<typeof vi.fn>).mock
            .calls[0][0].data;
        expect(linkData.ticketId).toBe('github-ticket-1');
        expect(linkData.plugin).toBe('linear');
    });

    it('dry-run does not write to database', async () => {
        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: true,
            since: null,
        });

        expect(report.created).toBe(1);
        expect(mockPrisma.ticket.create).not.toHaveBeenCalled();
        expect(mockPrisma.ticketExternalLink.create).not.toHaveBeenCalled();
        expect(mockPrisma.message.createMany).not.toHaveBeenCalled();
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('handles pagination', async () => {
        const issue1 = makeIssue({ id: 'issue-1', identifier: 'LIN-1' });
        const issue2 = makeIssue({ id: 'issue-2', identifier: 'LIN-2' });

        mockLinear.issues = vi
            .fn()
            .mockResolvedValueOnce({
                nodes: [issue1],
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
            })
            .mockResolvedValueOnce({
                nodes: [issue2],
                pageInfo: { hasNextPage: false, endCursor: null },
            });

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.created).toBe(2);
        expect(mockLinear.issues).toHaveBeenCalledTimes(2);
    });

    it('uses random display IDs instead of the sequential counter', async () => {
        mockPrisma.ticket.findFirst.mockResolvedValue({ displayId: 'TKT-K7QX2M9P' });

        await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        const ticketData = (mockPrisma.ticket.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
            .data;
        expect(ticketData.displayId).toMatch(/^TKT-[A-Z2-9]{8}$/);
        expect(mockPrisma.ticket.findFirst).not.toHaveBeenCalled();
    });

    it('wraps ticket, link and comments in one transaction', async () => {
        mockPrisma.ticketExternalLink.create.mockRejectedValue(new Error('link write failed'));

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.failed).toBe(1);
        expect(report.errors[0].message).toBe('link write failed');
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrisma.ticket.create).toHaveBeenCalledTimes(1);
        expect(mockPrisma.message.createMany).not.toHaveBeenCalled();
    });

    it('stops when Linear reports another issue page without a cursor', async () => {
        mockLinear.issues.mockResolvedValue({
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: null },
        });

        await expect(
            importLinearIssues(mockLinear as never, mockPrisma as never, {
                teamId: 'team-1',
                dryRun: false,
                since: null,
            }),
        ).rejects.toThrow('endCursor');
        expect(mockLinear.issues).toHaveBeenCalledTimes(1);
    });

    it('stops when Linear repeats an issue cursor', async () => {
        mockLinear.issues.mockResolvedValue({
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: 'same-cursor' },
        });

        await expect(
            importLinearIssues(mockLinear as never, mockPrisma as never, {
                teamId: 'team-1',
                dryRun: false,
                since: null,
            }),
        ).rejects.toThrow('non-advancing endCursor');
        expect(mockLinear.issues).toHaveBeenCalledTimes(2);
    });

    it('imports every page of labels and comments', async () => {
        const issue = makeIssue({
            labels: vi
                .fn()
                .mockResolvedValueOnce({
                    nodes: [{ name: 'Bug' }],
                    pageInfo: { hasNextPage: true, endCursor: 'label-cursor' },
                })
                .mockResolvedValueOnce({
                    nodes: [{ name: 'Feature' }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                }),
            comments: vi
                .fn()
                .mockResolvedValueOnce({
                    nodes: [
                        {
                            body: 'First comment',
                            createdAt: new Date('2024-01-02T04:05:06.000Z'),
                            user: Promise.resolve({ name: 'Alice' }),
                        },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: 'comment-cursor' },
                })
                .mockResolvedValueOnce({
                    nodes: [
                        {
                            body: 'Second comment',
                            createdAt: new Date('2024-01-02T05:06:07.000Z'),
                            user: Promise.resolve({ name: 'Bob' }),
                        },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                }),
        });
        mockLinear = makeMockLinearClient([issue]);

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.created).toBe(1);
        expect(issue.labels).toHaveBeenNthCalledWith(1, { first: 50, after: undefined });
        expect(issue.labels).toHaveBeenNthCalledWith(2, { first: 50, after: 'label-cursor' });
        expect(issue.comments).toHaveBeenNthCalledWith(1, { first: 50, after: undefined });
        expect(issue.comments).toHaveBeenNthCalledWith(2, { first: 50, after: 'comment-cursor' });
        expect(mockPrisma.message.createMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.message.createMany).toHaveBeenCalledWith({
            data: [
                expect.objectContaining({ content: 'First comment', author: 'Alice' }),
                expect.objectContaining({ content: 'Second comment', author: 'Bob' }),
            ],
        });

        const ticketData = (mockPrisma.ticket.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
            .data;
        expect(ticketData.additionalInfo.tags).toEqual(['Bug', 'Feature']);
    });

    it('fails the issue when a comment page has no cursor', async () => {
        const issue = makeIssue({
            comments: vi.fn().mockResolvedValue({
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: null },
            }),
        });
        mockLinear = makeMockLinearClient([issue]);

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.failed).toBe(1);
        expect(report.errors[0].message).toContain('endCursor');
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('fails the issue when a label cursor does not advance', async () => {
        const issue = makeIssue({
            labels: vi.fn().mockResolvedValue({
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: 'same-label-cursor' },
            }),
        });
        mockLinear = makeMockLinearClient([issue]);

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.failed).toBe(1);
        expect(report.errors[0].message).toContain('non-advancing endCursor');
        expect(issue.labels).toHaveBeenCalledTimes(2);
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('resolves comment authors sequentially and reuses repeated authors', async () => {
        let active = 0;
        let maxActive = 0;
        let aliceFetches = 0;
        const userPromise = (name: string) => {
            active++;
            maxActive = Math.max(maxActive, active);
            if (name === 'Alice') aliceFetches++;
            return Promise.resolve({ name }).finally(() => {
                active--;
            });
        };
        const issue = makeIssue({
            comments: vi.fn().mockResolvedValue({
                nodes: [
                    {
                        body: 'First',
                        createdAt: new Date('2024-01-02T04:05:06.000Z'),
                        userId: 'alice',
                        get user() {
                            return userPromise('Alice');
                        },
                    },
                    {
                        body: 'Second',
                        createdAt: new Date('2024-01-02T05:06:07.000Z'),
                        userId: 'alice',
                        get user() {
                            return userPromise('Alice');
                        },
                    },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
            }),
        });
        mockLinear = makeMockLinearClient([issue]);

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.created).toBe(1);
        expect(maxActive).toBe(1);
        expect(aliceFetches).toBe(1);
        expect(mockPrisma.message.createMany).toHaveBeenCalledWith({
            data: [
                expect.objectContaining({ author: 'Alice', content: 'First' }),
                expect.objectContaining({ author: 'Alice', content: 'Second' }),
            ],
        });
    });

    it('counts failures and continues', async () => {
        mockPrisma.ticket.create = vi.fn().mockRejectedValue(new Error('DB error'));

        const report = await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: null,
        });

        expect(report.failed).toBe(1);
        expect(report.errors).toHaveLength(1);
        expect(report.errors[0].message).toBe('DB error');
    });

    it('passes since filter to Linear API', async () => {
        const sinceDate = new Date('2024-06-01');

        await importLinearIssues(mockLinear as never, mockPrisma as never, {
            teamId: 'team-1',
            dryRun: false,
            since: sinceDate,
        });

        expect(mockLinear.issues).toHaveBeenCalledWith(
            expect.objectContaining({
                filter: expect.objectContaining({
                    createdAt: { gte: sinceDate },
                }),
            }),
        );
    });
});
