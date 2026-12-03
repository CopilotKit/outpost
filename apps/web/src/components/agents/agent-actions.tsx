'use client';

import { Play, Pencil, Trash2 } from 'lucide-react';

interface AgentActionsProps {
    agentId: string;
    onRun: (id: string) => void;
    onEdit: (id: string) => void;
    onDelete: (id: string) => void;
    /**
     * Manual runs have no execution framework behind them yet, so the run
     * button is disabled rather than offering a run that cannot happen.
     * Defaults to unavailable: a run button that cannot run is the worse
     * default.
     */
    runsAvailable?: boolean;
}

export function AgentActions({
    agentId,
    onRun,
    onEdit,
    onDelete,
    runsAvailable = false,
}: AgentActionsProps) {
    const runButton = (
        <button
            onClick={() => onRun(agentId)}
            disabled={!runsAvailable}
            className={
                runsAvailable
                    ? 'rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors'
                    : 'rounded-md p-1.5 text-muted-foreground opacity-50 cursor-not-allowed'
            }
            title={runsAvailable ? 'Run Now' : undefined}
            data-testid="agent-run-btn"
        >
            <Play className="h-4 w-4" />
        </button>
    );

    return (
        <div className="flex items-center gap-1">
            {/* A disabled button emits no mouse events, so no browser shows a
                tooltip for it. The wrapper carries the reason instead. */}
            {runsAvailable ? (
                runButton
            ) : (
                <span title="Manual runs are not available yet">{runButton}</span>
            )}
            <button
                onClick={() => onEdit(agentId)}
                className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                title="Edit"
                data-testid="agent-edit-btn"
            >
                <Pencil className="h-4 w-4" />
            </button>
            <button
                onClick={() => onDelete(agentId)}
                className="rounded-md p-1.5 text-muted-foreground hover:bg-red-500/10 hover:text-red-400 transition-colors"
                title="Delete"
                data-testid="agent-delete-btn"
            >
                <Trash2 className="h-4 w-4" />
            </button>
        </div>
    );
}
