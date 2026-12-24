import { NextResponse } from 'next/server';
import { prisma } from '@copilotkit/outpost/db';
import { seed } from '@copilotkit/outpost/db/seed';
import { requireAdmin } from '@/lib/require-admin';

export async function POST(request: Request) {
    const { error, session } = await requireAdmin();
    if (error) return error;

    const body = await request.json();
    const { confirmation, reseed } = body as { confirmation: string; reseed?: boolean };

    if (confirmation !== 'RESET') {
        return NextResponse.json(
            { error: 'Invalid confirmation. You must send confirmation: "RESET".' },
            { status: 400 },
        );
    }

    const memberId = (session!.user as Record<string, unknown>).memberId as string;

    // Save the Organization row and the requesting admin's TeamMember row
    const org = await prisma.organization.findFirst();
    const adminMember = await prisma.teamMember.findUnique({ where: { id: memberId } });

    if (!adminMember) {
        return NextResponse.json(
            { error: 'Could not find your team member record.' },
            { status: 500 },
        );
    }

    await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`
            TRUNCATE TABLE
                "DiscussionMessage", "Discussion", "Message", "Note",
                "TicketExternalLink", "Ticket", "InviteToken", "ExternalIdentity",
                "User", "Account", "Job", "Agent", "Broadcast",
                "DocArticle", "DocCategory", "SlaConfig", "OnboardingMember",
                "SyncEvent", "SystemConfig", "TemplateOverride"
            CASCADE;
        `);

        await tx.$executeRawUnsafe(`TRUNCATE TABLE "TeamMember" CASCADE;`);

        await tx.teamMember.create({
            data: {
                id: adminMember.id,
                name: adminMember.name,
                email: adminMember.email,
                role: adminMember.role,
                status: adminMember.status,
                avatarUrl: adminMember.avatarUrl,
                passwordHash: adminMember.passwordHash,
                joinedAt: adminMember.joinedAt,
                // Without this the rebuilt row falls back to the default 0, and an
                // admin whose version was ever bumped is signed out by their own reset.
                sessionVersion: adminMember.sessionVersion,
            },
        });
    });

    // Handle optional re-seed. The seed runs after the reset transaction has
    // committed: it writes its own rows, and a failure there must not roll
    // back a reset the admin already asked for.
    let reseeded = false;
    let reseedNote: string | undefined;
    if (reseed) {
        try {
            await seed(prisma);
            reseeded = true;
        } catch (error) {
            console.error('[POST /api/admin/reset] Re-seed failed:', error);
            reseedNote = 'The database was reset, but re-seeding failed. Run: npx prisma db seed';
        }
    }

    return NextResponse.json({
        success: true,
        reseeded,
        ...(reseedNote ? { note: reseedNote } : {}),
    });
}
