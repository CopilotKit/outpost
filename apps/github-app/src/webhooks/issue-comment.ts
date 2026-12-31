import type { EmitterWebhookEvent } from '@octokit/webhooks';
import { prisma } from '@copilotkit/outpost/db';
import { createJob, JobType } from '@copilotkit/outpost/queue';
import {
    GitHubPlatformAdapter,
    isMirrorableSource,
    isSlackMirrorEnabled,
    readSlackMirrorConfig,
    toPlatformTarget,
} from '@copilotkit/outpost/shared/platforms';
import { reopensOnCustomerReply } from '@copilotkit/outpost/shared';
import { getOctokit } from '../lib/github-client.js';
import { findTicketBySourceId, isTeamMember } from '../lib/tickets.js';
import { isRepoAllowed } from '../lib/repo-allowlist.js';
import { config } from '../config.js';

export async function handleIssueComment(
    event: EmitterWebhookEvent<'issue_comment.created'>,
): Promise<void> {
    const { comment, issue, repository, sender } = event.payload;

    console.log(
        `[GitHub App] Comment on ${repository.full_name}#${issue.number} ` +
            `by ${sender.login}: ${(comment.body ?? '').slice(0, 100)}`,
    );

    if (!isRepoAllowed(repository.full_name, config.allowedRepos)) {
        console.log(
            `[GitHub App] Ignoring comment on non-allowlisted repo ${repository.full_name}`,
        );
        return;
    }

    // Skip comments from bots
    if (sender.type === 'Bot') return;

    try {
        // Look up the ticket by composite sourceId (owner/repo#number)
        const ticket = await findTicketBySourceId(`${repository.full_name}#${issue.number}`);
        if (!ticket) {
            // This issue isn't tracked as a ticket, ignore it
            return;
        }

        const adapter = new GitHubPlatformAdapter({ octokit: getOctokit() });
        const message = adapter.parseInboundEvent({
            action: 'created',
            comment: event.payload.comment,
            issue: event.payload.issue,
            repository: event.payload.repository,
            sender: event.payload.sender,
        });

        if (!message) {
            console.error('[GitHub App] Failed to parse issue_comment.created event');
            return;
        }

        // Append the comment as a Message on the ticket
        const commentBody = message.content || comment.body;
        const storedComment = await prisma.message.create({
            data: {
                ticketId: ticket.id,
                author: `${sender.login} (${sender.id})`,
                content:
                    commentBody.length > 8000 ? commentBody.slice(0, 7997) + '...' : commentBody,
                type: 'USER',
            },
        });

        console.log(
            `[GitHub App] Comment from ${sender.login} appended to ticket ${ticket.displayId}`,
        );

        // Mirror the follow-up under the ticket's existing Slack thread, the
        // same way the shared InboundHandler mirrors a Discord reply. Without
        // this, the reporter's follow-up on GitHub never reaches the mirror and
        // an engineer reading the Slack thread sees a ticket with one AI answer
        // and reads it as the reporter having gone quiet.
        //
        // The gate is the pair every other mirror producer uses: the mirror has
        // to be configured, and the ticket's source has to be mirrorable. The
        // mirror is an internal convenience view, so a queue hiccup here must
        // never take down the comment handling for a real reporter.
        if (isMirrorableSource(ticket.source) && isSlackMirrorEnabled(readSlackMirrorConfig())) {
            try {
                await createJob(JobType.SLACK_MIRROR, {
                    ticketId: ticket.id,
                    source: toPlatformTarget(ticket.source),
                    kind: 'reply',
                    messageId: storedComment.id,
                });
            } catch (error) {
                console.error(
                    `[GitHub App] Failed to enqueue Slack mirror for ticket ${ticket.displayId}:`,
                    error instanceof Error ? error.message : String(error),
                );
            }
        }

        // Check if the commenter is a team member
        const teamMember = await isTeamMember(sender.login);

        if (teamMember) {
            // Team member message: don't enqueue AI response, but update
            // ticket status if it was waiting on the team
            if (ticket.status === 'WAITING_ON_TEAM') {
                await prisma.ticket.update({
                    where: { id: ticket.id },
                    data: { status: 'WAITING_ON_CUSTOMER' },
                });
            }
        } else {
            // No AI response on comments — Outpost answers the issue body once and
            // then stays out of the thread, whoever comments next. Not enqueuing
            // here is what enforces that; the AI_RESPONSE handler's
            // already-answered gate only backstops re-answering a ticket that
            // already holds an AI response.

            // Reopen a dormant ticket so a human sees the follow-up. The status
            // set lives in @copilotkit/outpost/shared so this path, the shared
            // InboundHandler, and the Postmark webhook cannot drift apart.
            if (reopensOnCustomerReply(ticket.status)) {
                await prisma.ticket.update({
                    where: { id: ticket.id },
                    data: { status: 'OPEN' },
                });
            }
        }
    } catch (error) {
        console.error(
            `[GitHub App] Failed to process comment on ${repository.full_name}#${issue.number}:`,
            error,
        );
    }
}
