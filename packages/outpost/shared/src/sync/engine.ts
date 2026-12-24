/**
 * SyncEngine — core orchestrator for bidirectional sync.
 *
 * Manages a registry of tracker plugins and coordinates change
 * fan-out between them. All actual push work is done asynchronously
 * via TRACKER_SYNC jobs in the queue.
 */

import type {
    ExternalTracker,
    InternalTracker,
    WebhookEvent,
    TicketChange,
    SyncResult,
    SyncEngineError,
    TicketChangeAction,
} from './types.js';
import { EchoGuard } from './echo-guard.js';
import { TicketStatus } from '../types.js';

// ─── Types for Dependencies ────────────────────────────────────────────────

/**
 * Minimal Prisma-like interface so the engine doesn't import
 * the full Prisma client directly. Injected at construction.
 */
export interface SyncEngineDeps {
    prisma: {
        syncEvent?: {
            findFirst: (args: {
                where: Record<string, unknown>;
                orderBy?: Record<string, unknown>;
            }) => Promise<{ id: string; createdAt: Date } | null>;
            create: (args: { data: Record<string, unknown> }) => Promise<{ id: string }>;
            update?: (args: {
                where: Record<string, unknown>;
                data: Record<string, unknown>;
            }) => Promise<unknown>;
        };
        ticketExternalLink: {
            findMany: (args: { where: Record<string, unknown> }) => Promise<
                Array<{
                    id: string;
                    ticketId: string;
                    plugin: string;
                    externalId: string;
                    externalUrl?: string | null;
                    metadata?: Record<string, unknown> | null;
                }>
            >;
            findUnique: (args: { where: Record<string, unknown> }) => Promise<{
                id: string;
                ticketId: string;
                plugin: string;
                externalId: string;
                externalUrl?: string | null;
                metadata?: Record<string, unknown> | null;
            } | null>;
        };
        ticket: {
            findUnique: (args: {
                where: Record<string, unknown>;
                include?: Record<string, unknown>;
            }) => Promise<Record<string, unknown> | null>;
            update: (args: {
                where: Record<string, unknown>;
                data: Record<string, unknown>;
            }) => Promise<Record<string, unknown>>;
        };
        /**
         * Optional: a deployment that cannot record messages still works, and
         * reports inbound comments as unsupported instead of pretending they
         * were applied.
         */
        message?: {
            create: (args: { data: Record<string, unknown> }) => Promise<{ id: string }>;
        };
    };
    createJob: (type: string, payload: Record<string, unknown>) => Promise<string>;
    echoGuard?: EchoGuard;
}

/** The plugin every outbound push is recorded as coming from. */
const OUTBOUND_SOURCE = 'outpost';

/** Options for a fan-out. */
export interface FanoutOptions {
    /**
     * True when the change arrived FROM a tracker rather than from Outpost.
     *
     * Inbound changes are the ones that can be echoes of our own push, so
     * they are the ones the echo guard applies to. A local change is always
     * pushed: the guard compares the CONTENT of two changes, so a local
     * "reopen and resolve again" inside the echo window would otherwise be
     * mistaken for a repeat and dropped.
     */
    inbound?: boolean;
}

// ─── SyncEngine ────────────────────────────────────────────────────────────

export class SyncEngine {
    private externalTrackers: Map<string, ExternalTracker> = new Map();
    private internalTrackers: Map<string, InternalTracker> = new Map();
    private deps: SyncEngineDeps;
    private echoGuard: EchoGuard;

    constructor(deps: SyncEngineDeps) {
        this.deps = deps;
        // Use injected EchoGuard, or construct one from prisma.syncEvent for backward compat
        if (deps.echoGuard) {
            this.echoGuard = deps.echoGuard;
        } else if (deps.prisma.syncEvent) {
            this.echoGuard = new EchoGuard({ prisma: { syncEvent: deps.prisma.syncEvent } });
        } else {
            throw new Error('SyncEngineDeps must provide either echoGuard or prisma.syncEvent');
        }
    }

    // ─── Plugin Registry ───────────────────────────────────────────────

    /** Register an external tracker plugin. */
    registerExternalTracker(tracker: ExternalTracker): void {
        if (this.externalTrackers.has(tracker.name) || this.internalTrackers.has(tracker.name)) {
            throw new Error(`Plugin "${tracker.name}" is already registered`);
        }
        this.externalTrackers.set(tracker.name, tracker);
    }

    /** Register an internal tracker plugin. */
    registerInternalTracker(tracker: InternalTracker): void {
        if (this.externalTrackers.has(tracker.name) || this.internalTrackers.has(tracker.name)) {
            throw new Error(`Plugin "${tracker.name}" is already registered`);
        }
        this.internalTrackers.set(tracker.name, tracker);
    }

    /** Get a plugin by name (external or internal). */
    getPlugin(name: string): ExternalTracker | InternalTracker | undefined {
        return this.internalTrackers.get(name) ?? this.externalTrackers.get(name);
    }

    /** Get all registered plugin names. */
    getPluginNames(): string[] {
        return [...this.externalTrackers.keys(), ...this.internalTrackers.keys()];
    }

    /** Check if a plugin is an InternalTracker. */
    isInternalTracker(name: string): boolean {
        return this.internalTrackers.has(name);
    }

    // ─── Change Fan-Out ────────────────────────────────────────────────

    /**
     * Fan out a ticket change to all plugins EXCEPT the source.
     *
     * Instead of calling plugins directly, this enqueues TRACKER_SYNC
     * jobs so the work happens asynchronously with retries.
     */
    async onTicketChange(
        ticketId: string,
        change: TicketChange,
        sourcePlugin: string,
        options?: FanoutOptions,
    ): Promise<SyncResult> {
        const errors: SyncEngineError[] = [];
        let pluginsNotified = 0;

        const allPluginNames = this.getPluginNames();
        const inbound = options?.inbound === true;

        // One hash for the whole change. It must not depend on the plugin it
        // is pushed to: the same change arriving from a tracker has to hash
        // the same as the one we pushed, or the echo guard cannot recognise
        // it as its own.
        const payloadHash = this.computeHash(ticketId, change.action, change);

        for (const pluginName of allPluginNames) {
            if (pluginName === sourcePlugin) {
                continue;
            }

            // Echo detection: skip if this exact change is already in flight
            // or already delivered to this plugin. Only inbound changes can
            // be echoes of our own push.
            if (inbound) {
                const shouldSync = await this.echoGuard.shouldSync(
                    pluginName,
                    ticketId,
                    payloadHash,
                );
                if (!shouldSync) {
                    continue;
                }
            }

            // Record the intent BEFORE enqueueing. Two changes that arrive
            // while the first is still queued must not both pass the guard,
            // and the record is the only thing that can say so — the job
            // does not exist yet.
            await this.echoGuard.recordSync(
                OUTBOUND_SOURCE,
                pluginName,
                ticketId,
                change.action,
                payloadHash,
                'pending',
            );

            try {
                await this.deps.createJob('TRACKER_SYNC', {
                    ticketId,
                    targetPlugin: pluginName,
                    action: change.action,
                    changeData: change,
                });
                pluginsNotified++;
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                // The push never happened, so the row must not keep saying it
                // is in flight — otherwise it would block the retry.
                await this.echoGuard.recordSync(
                    OUTBOUND_SOURCE,
                    pluginName,
                    ticketId,
                    change.action,
                    payloadHash,
                    'failure',
                    message,
                );
                errors.push({
                    plugin: pluginName,
                    action: change.action,
                    error: message,
                });
            }
        }

        return {
            success: errors.length === 0,
            pluginsNotified,
            errors,
        };
    }

    // ─── Webhook Processing ────────────────────────────────────────────

    /**
     * Process an incoming webhook from an external system.
     *
     * 1. Look up the plugin
     * 2. Let the plugin parse the webhook into a TicketChange
     * 3. If the change maps to an existing ticket, update it and fan out
     * 4. Return the sync result
     */
    async onWebhookReceived(pluginName: string, event: WebhookEvent): Promise<SyncResult> {
        const plugin = this.getPlugin(pluginName);
        if (!plugin) {
            return {
                success: false,
                pluginsNotified: 0,
                errors: [
                    {
                        plugin: pluginName,
                        action: 'webhook',
                        error: `Plugin "${pluginName}" is not registered`,
                    },
                ],
            };
        }

        const change = await plugin.onWebhookReceived(event);
        if (!change) {
            // Plugin decided to skip this event
            return { success: true, pluginsNotified: 0, errors: [] };
        }

        // Find the ticket linked to this external ID
        const link = await this.deps.prisma.ticketExternalLink.findUnique({
            where: {
                plugin_externalId: {
                    plugin: pluginName,
                    externalId: change.externalId,
                },
            },
        });

        if (!link) {
            // No linked ticket found — nothing to sync
            return { success: true, pluginsNotified: 0, errors: [] };
        }

        const payloadHash = this.computeHash(link.ticketId, change.action, change);

        // The change came from this tracker. If we pushed this exact change
        // to it moments ago, this is our own change coming back, and fanning
        // it out again is the echo loop the guard exists to stop.
        const shouldSync = await this.echoGuard.shouldSync(pluginName, link.ticketId, payloadHash);
        if (!shouldSync) {
            return { success: true, pluginsNotified: 0, errors: [] };
        }

        // Apply the change to the local ticket. A change that cannot be
        // applied is REPORTED, not dropped: the caller is told the sync did
        // not do what it says it did.
        const applyErrors = await this.applyInboundChange(link.ticketId, change, plugin);

        // Fan out to other plugins
        const result = await this.onTicketChange(link.ticketId, change, pluginName, {
            inbound: true,
        });

        const errors = [...applyErrors, ...result.errors];
        return {
            success: errors.length === 0,
            pluginsNotified: result.pluginsNotified,
            errors,
        };
    }

    // ─── Inbound Application ───────────────────────────────────────────

    /**
     * Apply a change that arrived from a tracker to the local ticket.
     *
     * Only the changes the local data model can express are applied. A
     * change that cannot be applied — a label list on a ticket that has no
     * labels column, a comment in a deployment that cannot record messages —
     * is reported as an error. The old behaviour was to drop it and report
     * success, which made a sync that did nothing look like a sync that
     * worked.
     */
    private async applyInboundChange(
        ticketId: string,
        change: TicketChange,
        plugin: ExternalTracker | InternalTracker,
    ): Promise<SyncEngineError[]> {
        const errors: SyncEngineError[] = [];
        const unsupported = (reason: string): void => {
            errors.push({
                plugin: plugin.name,
                action: change.action,
                error: `unsupported: ${reason}`,
            });
        };

        switch (change.action) {
            case 'status_change': {
                if (!change.status) {
                    unsupported('the tracker reported a status change with no status');
                    break;
                }
                await this.deps.prisma.ticket.update({
                    where: { id: ticketId },
                    data: { status: change.status },
                });
                break;
            }

            case 'close': {
                await this.deps.prisma.ticket.update({
                    where: { id: ticketId },
                    data: { status: TicketStatus.CLOSED },
                });
                break;
            }

            case 'priority_change': {
                if (!change.priority) {
                    unsupported('the tracker reported a priority change with no priority');
                    break;
                }
                await this.deps.prisma.ticket.update({
                    where: { id: ticketId },
                    data: { priority: change.priority },
                });
                break;
            }

            case 'assignee_change': {
                if (!change.assigneeExternalId) {
                    unsupported('the tracker reported an assignee change with no assignee');
                    break;
                }
                if (!this.isInternalTracker(plugin.name)) {
                    unsupported(`"${plugin.name}" cannot map external users to team members`);
                    break;
                }
                const member = await (plugin as InternalTracker).mapUserToMember(
                    change.assigneeExternalId,
                );
                if (!member) {
                    unsupported(
                        `no team member matches the external user "${change.assigneeExternalId}"`,
                    );
                    break;
                }
                await this.deps.prisma.ticket.update({
                    where: { id: ticketId },
                    data: { assigneeId: member.id },
                });
                break;
            }

            case 'comment': {
                if (!change.comment) {
                    unsupported('the tracker reported a comment with no body');
                    break;
                }
                if (!this.deps.prisma.message) {
                    unsupported('this deployment cannot record messages');
                    break;
                }
                await this.deps.prisma.message.create({
                    data: {
                        ticketId,
                        author: inboundAuthor(change, plugin.name),
                        content: change.comment,
                        type: 'USER',
                    },
                });
                break;
            }

            case 'label_change': {
                unsupported('Outpost tickets have no labels field');
                break;
            }

            case 'new_issue': {
                unsupported('the linked ticket already exists');
                break;
            }

            default: {
                unsupported(`unknown action "${String(change.action)}"`);
                break;
            }
        }

        return errors;
    }

    // ─── Echo Detection (delegated to EchoGuard) ──────────────────────

    /**
     * Record a SyncEvent after a push completes (success or failure).
     */
    async recordSyncEvent(
        sourcePlugin: string,
        targetPlugin: string,
        _entityType: string,
        entityId: string,
        action: string,
        payloadHash: string,
        status: 'success' | 'failure',
        error?: string,
    ): Promise<void> {
        await this.echoGuard.recordSync(
            sourcePlugin,
            targetPlugin,
            entityId,
            action,
            payloadHash,
            status,
            error,
        );
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    /**
     * Compute a deterministic hash for echo detection.
     *
     * The hash covers the change's CONTENT and not the plugin it is pushed
     * to: the same change has to hash the same in both directions, or a
     * change coming back from a tracker never matches the push that caused
     * it.
     */
    computeHash(
        entityId: string,
        action: TicketChangeAction | string,
        change: Record<string, unknown> | TicketChange,
    ): string {
        const fields = change as Record<string, unknown>;
        return EchoGuard.computeHash({
            entityId,
            action,
            status: fields.status,
            priority: fields.priority,
            comment: fields.comment,
            labels: fields.labels,
        });
    }
}

/**
 * The author label for a comment that arrived from a tracker.
 *
 * The tracker adapters put the sender's login in `metadata.senderLogin`;
 * without one the comment is still recorded, attributed to the tracker.
 */
function inboundAuthor(change: TicketChange, pluginName: string): string {
    const login = change.metadata?.senderLogin;
    if (typeof login === 'string' && login.length > 0) {
        return `${login} (${pluginName})`;
    }
    return pluginName;
}
