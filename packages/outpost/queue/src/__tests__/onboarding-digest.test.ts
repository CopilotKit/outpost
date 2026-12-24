import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockOnboardingMember, mockComputeFunnelMetrics } = vi.hoisted(() => ({
    mockOnboardingMember: { findMany: vi.fn() },
    mockComputeFunnelMetrics: vi.fn(),
}));

vi.mock('@copilotkit/outpost/db', () => ({
    prisma: { onboardingMember: mockOnboardingMember },
}));

vi.mock('@copilotkit/outpost/shared', () => ({
    computeFunnelMetrics: mockComputeFunnelMetrics,
}));

const { handleOnboardingDigest } = await import('../handlers/onboarding-digest.js');

const mockFetch = vi.fn();
const TEST_TOKEN = ['test', 'token'].join('-');
const originalEnv = {
    DISCORD_TOKEN: process.env.DISCORD_TOKEN,
    DISCORD_DIGEST_CHANNEL_ID: process.env.DISCORD_DIGEST_CHANNEL_ID,
    SHADOW_MODE: process.env.SHADOW_MODE,
    TZ: process.env.TZ,
};

function makeContext() {
    return {
        jobId: 'job-digest-1',
        reportProgress: vi.fn<(progress: number) => Promise<void>>().mockResolvedValue(undefined),
    };
}

function makeMemberRow(overrides: Record<string, unknown> = {}) {
    return {
        id: 'om-1',
        discordId: 'discord-001',
        username: 'alice#1234',
        joinedAt: new Date('2026-04-15T10:00:00Z'),
        funnelStage: 'JOINED',
        contacted: false,
        responded: false,
        meetingBooked: false,
        createdAt: new Date('2026-04-15T10:00:00Z'),
        updatedAt: new Date('2026-04-15T10:00:00Z'),
        ...overrides,
    };
}

function discordResponse(body: object, ok = true, status = 200) {
    return {
        ok,
        status,
        text: async () => JSON.stringify(body),
    };
}

describe('handleOnboardingDigest', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-04-15T12:34:56Z'));
        vi.stubGlobal('fetch', mockFetch);
        // A test that reaches delivery without configuring a response must fail,
        // never fall through to the real network.
        mockFetch.mockRejectedValue(new Error('Unexpected fetch call'));

        process.env.DISCORD_TOKEN = TEST_TOKEN;
        delete process.env.DISCORD_DIGEST_CHANNEL_ID;
        process.env.SHADOW_MODE = 'false';
        process.env.TZ = 'Europe/Berlin';
        vi.spyOn(console, 'log').mockImplementation(() => {});

        mockOnboardingMember.findMany.mockResolvedValue([]);
        mockComputeFunnelMetrics.mockReturnValue({
            stageCounts: { JOINED: 3, CONTACTED: 2, RESPONDED: 1, MEETING_BOOKED: 0 },
            conversionRates: {
                joinedToContacted: 66.67,
                contactedToResponded: 50,
                respondedToMeetingBooked: 0,
            },
            totalMembers: 3,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();

        for (const [key, value] of Object.entries(originalEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('queries the exact UTC day and passes the all-members rows to the metrics', async () => {
        const member = makeMemberRow();
        mockOnboardingMember.findMany
            .mockResolvedValueOnce([member])
            .mockResolvedValueOnce([member]);

        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(result.data?.date).toBe('2026-04-15');
        expect(result.data?.newMemberCount).toBe(1);
        expect(mockOnboardingMember.findMany).toHaveBeenCalledTimes(2);
        expect(mockOnboardingMember.findMany).toHaveBeenNthCalledWith(1, {
            where: {
                joinedAt: {
                    gte: new Date('2026-04-15T00:00:00.000Z'),
                    lt: new Date('2026-04-16T00:00:00.000Z'),
                },
            },
            orderBy: { joinedAt: 'asc' },
        });
        expect(mockOnboardingMember.findMany).toHaveBeenNthCalledWith(2);
        expect(mockComputeFunnelMetrics).toHaveBeenCalledTimes(1);
        expect(mockComputeFunnelMetrics).toHaveBeenCalledWith([member]);
    });

    it('keeps the window 24 hours wide across the Berlin spring DST boundary', async () => {
        mockOnboardingMember.findMany.mockResolvedValue([]);

        const result = await handleOnboardingDigest({ date: '2026-03-29' }, makeContext());

        expect(result.success).toBe(true);
        expect(mockOnboardingMember.findMany).toHaveBeenNthCalledWith(1, {
            where: {
                joinedAt: {
                    gte: new Date('2026-03-29T00:00:00.000Z'),
                    lt: new Date('2026-03-30T00:00:00.000Z'),
                },
            },
            orderBy: { joinedAt: 'asc' },
        });
    });

    it('keeps the window 24 hours wide across the Berlin autumn DST boundary', async () => {
        mockOnboardingMember.findMany.mockResolvedValue([]);

        const result = await handleOnboardingDigest({ date: '2026-10-25' }, makeContext());

        expect(result.success).toBe(true);
        expect(mockOnboardingMember.findMany).toHaveBeenNthCalledWith(1, {
            where: {
                joinedAt: {
                    gte: new Date('2026-10-25T00:00:00.000Z'),
                    lt: new Date('2026-10-26T00:00:00.000Z'),
                },
            },
            orderBy: { joinedAt: 'asc' },
        });
    });

    it('handles zero new members gracefully', async () => {
        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(result.data?.newMemberCount).toBe(0);
        expect(mockComputeFunnelMetrics).toHaveBeenCalledTimes(1);
        expect(mockComputeFunnelMetrics).toHaveBeenCalledWith([]);
    });

    it('reports progress through the job lifecycle', async () => {
        const ctx = makeContext();
        await handleOnboardingDigest({ date: '2026-04-15' }, ctx);

        expect(ctx.reportProgress.mock.calls).toEqual([[10], [50], [70], [90], [100]]);
    });

    it('defaults to the frozen current UTC date when payload date is empty', async () => {
        mockOnboardingMember.findMany.mockResolvedValue([]);

        const result = await handleOnboardingDigest({ date: '' }, makeContext());

        expect(result.success).toBe(true);
        expect(result.data?.date).toBe('2026-04-15');
        expect(mockOnboardingMember.findMany).toHaveBeenNthCalledWith(1, {
            where: {
                joinedAt: {
                    gte: new Date('2026-04-15T00:00:00.000Z'),
                    lt: new Date('2026-04-16T00:00:00.000Z'),
                },
            },
            orderBy: { joinedAt: 'asc' },
        });
    });

    it('compiles digest with multiple new members', async () => {
        const members = [
            makeMemberRow({ id: 'om-1', username: 'alice#1234' }),
            makeMemberRow({ id: 'om-2', username: 'bob#5678' }),
            makeMemberRow({ id: 'om-3', username: 'charlie#9012' }),
        ];
        mockOnboardingMember.findMany.mockResolvedValueOnce(members).mockResolvedValueOnce(members);

        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(result.data?.newMemberCount).toBe(3);
    });

    it('posts digest to Discord when channel ID is configured', async () => {
        process.env.DISCORD_DIGEST_CHANNEL_ID = '1234567890';
        mockOnboardingMember.findMany.mockResolvedValue([makeMemberRow()]);
        mockFetch.mockResolvedValue(discordResponse({ id: 'msg-1' }));

        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, options] = mockFetch.mock.calls[0];
        expect(url).toBe('https://discord.com/api/v10/channels/1234567890/messages');
        expect(options.method).toBe('POST');
        expect(options.headers.Authorization).toBe(`Bot ${TEST_TOKEN}`);
        expect(JSON.parse(options.body).content).toContain('Onboarding Digest');
    });

    it('falls back to console.log without making a network call when channel ID is not set', async () => {
        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(console.log).toHaveBeenCalledWith(
            expect.stringContaining('DISCORD_DIGEST_CHANNEL_ID not set'),
        );
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('throws before fetching when a channel is set but DISCORD_TOKEN is missing', async () => {
        process.env.DISCORD_DIGEST_CHANNEL_ID = '1234567890';
        delete process.env.DISCORD_TOKEN;

        await expect(handleOnboardingDigest({ date: '2026-04-15' }, makeContext())).rejects.toThrow(
            'DISCORD_TOKEN is required to post to Discord',
        );
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it('does not post to Discord when SHADOW_MODE is enabled', async () => {
        process.env.DISCORD_DIGEST_CHANNEL_ID = '1234567890';
        process.env.SHADOW_MODE = 'true';

        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(mockFetch).not.toHaveBeenCalled();
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Shadow mode'));
    });

    it('posts to Discord when SHADOW_MODE is explicitly false', async () => {
        process.env.DISCORD_DIGEST_CHANNEL_ID = '1234567890';
        process.env.SHADOW_MODE = 'false';
        mockFetch.mockResolvedValue(discordResponse({ id: 'msg-1' }));

        const result = await handleOnboardingDigest({ date: '2026-04-15' }, makeContext());

        expect(result.success).toBe(true);
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('throws when Discord API returns an error', async () => {
        process.env.DISCORD_DIGEST_CHANNEL_ID = '1234567890';
        mockFetch.mockResolvedValue(discordResponse({ message: 'Missing Access' }, false, 403));

        await expect(handleOnboardingDigest({ date: '2026-04-15' }, makeContext())).rejects.toThrow(
            'Discord API error 403',
        );
    });
});
