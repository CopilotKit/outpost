import { prisma } from '@copilotkit/outpost/db';

/**
 * Look up a stored override for a slug.
 *
 * Passed into `loadTemplate` so the shared loader stays free of a Prisma
 * dependency — it takes the lookup as an argument. The editor, the preview and
 * the email send path all read the same row, so they agree on what an author
 * saved.
 */
export async function findTemplateOverride(
    slug: string,
): Promise<{ subject: string; body: string } | null> {
    const override = await prisma.templateOverride.findUnique({ where: { slug } });
    if (!override) return null;
    return { subject: override.subject, body: override.body };
}
