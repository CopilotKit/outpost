import { ChannelType, type ChatInputCommandInteraction } from 'discord.js';
import { prisma } from '@copilotkit/outpost/db';
import { findTicketByThreadId, isTeamMember } from '../lib/tickets.js';

/**
 * Whether the ticket is a Discord ticket whose thread lives in the guild this
 * command was invoked in. Tickets from other sources have no Discord thread
 * to check, so they are out of reach here by definition.
 */
async function ticketInThisGuild(
    interaction: ChatInputCommandInteraction,
    ticket: { source: string; sourceId: string | null },
): Promise<boolean> {
    if (ticket.source !== 'DISCORD' || !ticket.sourceId) return false;

    try {
        const thread = await interaction.client.channels.fetch(ticket.sourceId);
        return thread !== null && 'guildId' in thread && thread.guildId === interaction.guildId;
    } catch (error) {
        // Only "the channel is gone" (10003 Unknown Channel, 10004 Unknown
        // Guild) means the ticket is unreachable. A rate limit or API failure
        // is transient — let it surface as an error rather than claim the
        // ticket does not exist.
        const code = (error as { code?: number } | null)?.code;
        if (code === 10003 || code === 10004) return false;
        throw error;
    }
}

export async function handleAssign(interaction: ChatInputCommandInteraction): Promise<void> {
    // Display ids are public — they get pasted into community threads — so the
    // id alone is not evidence that the invoker may touch the ticket. Only
    // team members may reassign.
    if (!(await isTeamMember(interaction.user.id))) {
        await interaction.reply({
            content: 'Only team members can assign tickets.',
            ephemeral: true,
        });
        return;
    }

    const user = interaction.options.getUser('user', true);
    const ticketIdOption = interaction.options.getString('ticket');

    let ticket;

    if (ticketIdOption) {
        // Look up by explicit ticket ID, then check the ticket is one this
        // command can reach. Anything else gets the same reply as a bad id,
        // so the answer never reveals that the ticket exists elsewhere.
        const found = await prisma.ticket.findUnique({
            where: { displayId: ticketIdOption },
        });
        ticket = found && (await ticketInThisGuild(interaction, found)) ? found : null;
    } else {
        // Look up by current thread
        const channel = interaction.channel;
        if (
            !channel ||
            (channel.type !== ChannelType.PublicThread &&
                channel.type !== ChannelType.PrivateThread)
        ) {
            await interaction.reply({
                content: 'This command must be used in a support thread, or provide a ticket ID.',
                ephemeral: true,
            });
            return;
        }
        ticket = await findTicketByThreadId(channel.id);
    }

    if (!ticket) {
        await interaction.reply({
            content:
                'No ticket found. Make sure you are in a tracked thread or provide a valid ticket ID.',
            ephemeral: true,
        });
        return;
    }

    // Find or note the team member by Discord ID
    // Look up team member by matching the Discord user to a User record, then to TeamMember by email
    const dbUser = await prisma.user.findFirst({
        where: { externalId: user.id, source: 'DISCORD' },
    });

    let assigneeId: string | null = null;
    if (dbUser?.email) {
        const teamMember = await prisma.teamMember.findUnique({
            where: { email: dbUser.email },
        });
        assigneeId = teamMember?.id ?? null;
    }

    // Update the ticket
    await prisma.ticket.update({
        where: { id: ticket.id },
        data: {
            assigneeId,
            status: 'IN_PROGRESS',
        },
    });

    // Log the assignment
    await prisma.note.create({
        data: {
            ticketId: ticket.id,
            author: `${interaction.user.tag} (${interaction.user.id})`,
            content: `Assigned to ${user.tag} (${user.id})`,
        },
    });

    await interaction.reply({
        content: `Ticket ${ticket.displayId} assigned to ${user.tag} and marked as In Progress.`,
        ephemeral: false,
    });

    console.log(`[Discord Bot] Ticket ${ticket.displayId} assigned to ${user.tag}`);
}
