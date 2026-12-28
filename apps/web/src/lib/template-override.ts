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

/**
 * Matches the invite accept-link placeholder in every spelling the renderer
 * accepts: `interpolate` trims whitespace inside the braces, so
 * `{{ invite.url }}` produces a working link exactly like `{{invite.url}}`.
 * The save check and the send-side fallback share this one pattern so the two
 * cannot disagree about what counts as carrying the link.
 */
export const INVITE_URL_PLACEHOLDER = /\{\{\s*invite\.url\s*\}\}/;

/** Whether a template body carries the invite accept link. */
export function hasInviteUrl(body: string): boolean {
    return INVITE_URL_PLACEHOLDER.test(body);
}

/**
 * The dbLookup for the invite send path. Same row as findTemplateOverride,
 * except an invite override whose body lacks the accept link is treated as
 * absent: rows saved before the PUT check existed never went through it, and
 * sending one mails the invitee an email they cannot accept while the route
 * still reports success. Treating the row as missing makes the loader fall
 * back to the on-disk template, so the accept link always renders; the
 * warning records why the saved copy was skipped. The editor and preview keep
 * using findTemplateOverride — they must still show the stored row so an
 * admin can fix it.
 */
export async function findSendableTemplateOverride(
    slug: string,
): Promise<{ subject: string; body: string } | null> {
    const override = await findTemplateOverride(slug);
    if (slug === 'invite' && override !== null && !hasInviteUrl(override.body)) {
        console.warn(
            '[TEMPLATES] Ignoring the saved invite template: its body has no {{invite.url}} accept link, so the on-disk template is sent instead.',
        );
        return null;
    }
    return override;
}
