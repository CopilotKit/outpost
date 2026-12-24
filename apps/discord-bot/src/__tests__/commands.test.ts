import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType } from 'discord.js';
import { mockPrisma, mockQueue } from './helpers/mocks.js';

vi.mock('@copilotkit/outpost/db', () => mockPrisma());
vi.mock('@copilotkit/outpost/queue', () => mockQueue());

import { handleAssign } from '../commands/assign.js';
import { handleClose } from '../commands/close.js';
import { handleEscalate } from '../commands/escalate.js';
import { handlePriority } from '../commands/priority.js';
import { prisma } from '@copilotkit/outpost/db';
import { createJob, JobType } from '@copilotkit/outpost/queue';

const TICKET = {
    id: 'ticket-1',
    displayId: 'TKT-AB12',
    status: 'OPEN',
    priority: 'MEDIUM',
    source: 'DISCORD',
    sourceId: 'thread-123',
};

function makeInteraction(
    options: {
        commandName?: string;
        optionValues?: Record<string, unknown>;
        channelType?: ChannelType;
        channelId?: string;
        guildId?: string;
        /** What `client.channels.fetch` resolves for the ticket's thread. */
        threadGuildId?: string | null;
        /** What `client.channels.fetch` rejects with, when set. */
        fetchError?: Error;
    } = {},
) {
    const {
        optionValues = {},
        channelType = ChannelType.PublicThread,
        channelId = 'thread-123',
        guildId = 'guild-1',
        threadGuildId = guildId,
        fetchError,
    } = options;

    return {
        user: { tag: 'Admin#0001', id: 'admin-1' },
        guildId,
        client: {
            channels: {
                fetch: fetchError
                    ? vi.fn().mockRejectedValue(fetchError)
                    : vi
                          .fn()
                          .mockResolvedValue(
                              threadGuildId === null ? null : { guildId: threadGuildId },
                          ),
            },
        },
        channel: {
            type: channelType,
            id: channelId,
        },
        options: {
            getUser: vi.fn((name: string, _required?: boolean) => optionValues[name] ?? null),
            getString: vi.fn((name: string, _required?: boolean) => optionValues[name] ?? null),
        },
        reply: vi.fn().mockResolvedValue(undefined),
        replied: false,
        deferred: false,
    } as unknown as Parameters<typeof handleAssign>[0];
}

describe('handleAssign', () => {
    beforeEach(() => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T>
                ? T
                : never,
        );
        vi.mocked(prisma.ticket.update).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.update> extends Promise<infer T> ? T : never,
        );
        vi.mocked(prisma.note.create).mockResolvedValue({ id: 'note-1' } as ReturnType<
            typeof prisma.note.create
        > extends Promise<infer T>
            ? T
            : never);
        // The invoker maps to a team member; the assignee lookup finds nobody.
        vi.mocked(prisma.user.findFirst).mockImplementation(((args: {
            where?: { externalId?: string };
        }) =>
            Promise.resolve(
                args?.where?.externalId === 'admin-1' ? { email: 'admin@example.com' } : null,
            )) as never);
        vi.mocked(prisma.teamMember.findUnique).mockResolvedValue({
            id: 'tm-1',
            status: 'ACTIVE',
        } as ReturnType<typeof prisma.teamMember.findUnique> extends Promise<infer T> ? T : never);
    });

    it('assigns a ticket to a user via thread context', async () => {
        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
            },
        });

        await handleAssign(interaction);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: expect.objectContaining({
                status: 'IN_PROGRESS',
            }),
        });

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('assigned'),
            }),
        );
    });

    it('assigns by explicit ticket ID', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T>
                ? T
                : never,
        );

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
        });

        await handleAssign(interaction);

        expect(prisma.ticket.findUnique).toHaveBeenCalledWith({
            where: { displayId: 'TKT-AB12' },
        });
        expect(prisma.ticket.update).toHaveBeenCalled();
    });

    it('rejects invokers who are not team members', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue(null);

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('Only team members'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.findUnique).not.toHaveBeenCalled();
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rejects an explicit ticket ID from another source', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue({
            ...TICKET,
            source: 'GITHUB_ISSUE',
            sourceId: '42',
        } as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T> ? T : never);

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rejects an explicit ticket ID whose thread is in another guild', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T>
                ? T
                : never,
        );

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
            threadGuildId: 'other-guild',
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rejects an explicit ticket ID whose thread is gone', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T>
                ? T
                : never,
        );

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
            // DiscordAPIError 10003: Unknown Channel.
            fetchError: Object.assign(new Error('Unknown Channel'), { code: 10003 }),
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rejects an explicit ticket ID when the thread fetch resolves null', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T>
                ? T
                : never,
        );

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
            threadGuildId: null,
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('surfaces transient Discord API failures instead of claiming no ticket', async () => {
        vi.mocked(prisma.ticket.findUnique).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findUnique> extends Promise<infer T>
                ? T
                : never,
        );

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
            fetchError: new Error('rate limited'),
        });

        await expect(handleAssign(interaction)).rejects.toThrow('rate limited');
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rejects invokers whose team membership is disabled', async () => {
        vi.mocked(prisma.teamMember.findUnique).mockResolvedValue({
            id: 'tm-1',
            status: 'DISABLED',
        } as ReturnType<typeof prisma.teamMember.findUnique> extends Promise<infer T> ? T : never);

        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
                ticket: 'TKT-AB12',
            },
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('Only team members'),
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('errors when used outside a thread without a ticket ID', async () => {
        const interaction = makeInteraction({
            optionValues: {
                user: { tag: 'Engineer#1234', id: 'eng-1' },
            },
            channelType: ChannelType.GuildText,
        });

        await handleAssign(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('support thread'),
                ephemeral: true,
            }),
        );
    });
});

describe('handleClose', () => {
    beforeEach(() => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T>
                ? T
                : never,
        );
        vi.mocked(prisma.ticket.update).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.update> extends Promise<infer T> ? T : never,
        );
        vi.mocked(prisma.note.create).mockResolvedValue({ id: 'note-1' } as ReturnType<
            typeof prisma.note.create
        > extends Promise<infer T>
            ? T
            : never);
    });

    it('closes the ticket with a reason', async () => {
        const interaction = makeInteraction({
            optionValues: { reason: 'Duplicate issue' },
        });

        await handleClose(interaction);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: { status: 'CLOSED' },
        });

        expect(prisma.note.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                ticketId: 'ticket-1',
                content: expect.stringContaining('Duplicate issue'),
            }),
        });

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('closed'),
            }),
        );
    });

    it('uses default reason when none provided', async () => {
        const interaction = makeInteraction();
        await handleClose(interaction);

        expect(prisma.note.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                content: expect.stringContaining('Resolved'),
            }),
        });
    });

    it('errors when no ticket found', async () => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(null);
        const interaction = makeInteraction();
        await handleClose(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
    });
});

describe('handleEscalate', () => {
    beforeEach(() => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T>
                ? T
                : never,
        );
        vi.mocked(prisma.ticket.update).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.update> extends Promise<infer T> ? T : never,
        );
        vi.mocked(prisma.note.create).mockResolvedValue({ id: 'note-1' } as ReturnType<
            typeof prisma.note.create
        > extends Promise<infer T>
            ? T
            : never);
    });

    it('escalates the ticket to HIGH priority', async () => {
        const interaction = makeInteraction({
            optionValues: { reason: 'Production is down' },
        });

        await handleEscalate(interaction);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: {
                priority: 'HIGH',
                status: 'WAITING_ON_TEAM',
            },
        });

        expect(createJob).toHaveBeenCalledWith(
            JobType.ESCALATION,
            expect.objectContaining({
                ticketId: 'ticket-1',
                reason: expect.stringContaining('Production is down'),
            }),
        );
    });

    it('keeps CRITICAL priority if already critical', async () => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue({
            ...TICKET,
            priority: 'CRITICAL',
        } as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T> ? T : never);

        const interaction = makeInteraction();
        await handleEscalate(interaction);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: expect.objectContaining({
                priority: 'CRITICAL',
            }),
        });
    });

    it('errors when used outside a thread', async () => {
        const interaction = makeInteraction({
            channelType: ChannelType.GuildText,
        });

        await handleEscalate(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });
});

describe('handlePriority', () => {
    beforeEach(() => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.findFirst> extends Promise<infer T>
                ? T
                : never,
        );
        vi.mocked(prisma.ticket.update).mockResolvedValue(
            TICKET as ReturnType<typeof prisma.ticket.update> extends Promise<infer T> ? T : never,
        );
        vi.mocked(prisma.note.create).mockResolvedValue({ id: 'note-1' } as ReturnType<
            typeof prisma.note.create
        > extends Promise<infer T>
            ? T
            : never);
    });

    it('updates ticket priority to the specified level', async () => {
        const interaction = makeInteraction({
            optionValues: { level: 'high' },
        });

        await handlePriority(interaction);

        expect(prisma.ticket.update).toHaveBeenCalledWith({
            where: { id: 'ticket-1' },
            data: { priority: 'HIGH' },
        });

        expect(prisma.note.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                content: expect.stringContaining('MEDIUM to HIGH'),
            }),
        });

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('HIGH'),
            }),
        );
    });

    it('errors when no ticket found', async () => {
        vi.mocked(prisma.ticket.findFirst).mockResolvedValue(null);

        const interaction = makeInteraction({
            optionValues: { level: 'low' },
        });

        await handlePriority(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining('No ticket found'),
                ephemeral: true,
            }),
        );
    });

    it('errors when used outside a thread', async () => {
        const interaction = makeInteraction({
            optionValues: { level: 'critical' },
            channelType: ChannelType.GuildText,
        });

        await handlePriority(interaction);

        expect(interaction.reply).toHaveBeenCalledWith(
            expect.objectContaining({
                ephemeral: true,
            }),
        );
        expect(prisma.ticket.update).not.toHaveBeenCalled();
    });
});
