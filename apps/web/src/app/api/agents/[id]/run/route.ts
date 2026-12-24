import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@copilotkit/outpost/db';
import { requireAdmin } from '@/lib/require-admin';

/**
 * POST /api/agents/[id]/run
 *
 * Manually trigger an agent run.
 *
 * No execution framework is wired up yet: nothing in the queue or the worker
 * reads `Agent` rows, so a run cannot be queued. This route used to answer
 * 202 with `status: 'queued'` and stamp `lastRun` — three signals that the
 * agent ran, none of them true. It now says the run did not happen.
 */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { error } = await requireAdmin();
    if (error) return error;

    const { id } = await params;
    const agent = await prisma.agent.findUnique({ where: { id } });

    if (!agent) {
        return NextResponse.json({ error: 'Agent not found' }, { status: 404 });
    }

    return NextResponse.json(
        {
            error: 'Agent runs are not available yet: no execution framework is wired up.',
            agentId: agent.id,
            agentName: agent.name,
        },
        { status: 501 },
    );
}
