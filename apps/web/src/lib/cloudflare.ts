/**
 * The origin lock for the web app behind Cloudflare. The host (Railway) answers anyone who
 * connects to it directly with the right Host header, so the app itself refuses requests
 * that did not come through Cloudflare: Cloudflare adds X-Origin-Auth (a shared secret, set
 * by a request header transform rule) to every request it forwards.
 *
 *   OUTPOST_CLOUDFLARE unset, empty or 0: off, exactly as without it (no check, CF-Connecting-IP never read)
 *   OUTPOST_CLOUDFLARE=1: enforce. A request without the right X-Origin-Auth is answered 403
 *   OUTPOST_CLOUDFLARE=log: watch only. Such a request is served, and logged as it would be refused (would_block)
 *
 * Any other value, or 1 or log without OUTPOST_CLOUDFLARE_SECRET, stops the server at start
 * (src/instrumentation.ts): it never runs unprotected by mistake. /api/health is exempt (the
 * host's health checks do not pass through Cloudflare). The Postmark webhook is NOT exempt:
 * Postmark reaches it through Cloudflare like any other client. CF-Connecting-IP is the client
 * address only on a request that carried the right X-Origin-Auth (src/lib/client-ip.ts).
 *
 * Runs in the middleware (edge runtime) and in route handlers (Node.js), so it uses Web Crypto
 * and nothing from node:*.
 */

export const CLOUDFLARE_ENV = 'OUTPOST_CLOUDFLARE';
export const CLOUDFLARE_SECRET_ENV = 'OUTPOST_CLOUDFLARE_SECRET';
export const ORIGIN_HEADER = 'x-origin-auth';
/** The host's health check reaches the service directly, not through Cloudflare. Exact paths only. */
export const ORIGIN_EXEMPT_PATHS: ReadonlySet<string> = new Set(['/api/health']);

export type CloudflareMode = 'enforce' | 'log';
export interface CloudflareLock {
    mode: CloudflareMode;
    secret: string;
}

/** OUTPOST_CLOUDFLARE or its secret cannot be honored. Thrown at startup, never swallowed. */
export class CloudflareConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CloudflareConfigError';
    }
}

/** The origin lock OUTPOST_CLOUDFLARE asks for, or null when it is off. Throws when it cannot be honored. */
export function cloudflareLock(
    env: Record<string, string | undefined> = process.env,
): CloudflareLock | null {
    const flag = (env[CLOUDFLARE_ENV] ?? '').trim();
    if (flag === '' || flag === '0') return null;
    if (flag !== '1' && flag !== 'log') {
        throw new CloudflareConfigError(
            `${CLOUDFLARE_ENV} must be 0, 1 or log (got "${flag.slice(0, 20)}")`,
        );
    }
    const secret = (env[CLOUDFLARE_SECRET_ENV] ?? '').trim();
    if (!secret) {
        throw new CloudflareConfigError(
            `${CLOUDFLARE_SECRET_ENV} is not set: ${CLOUDFLARE_ENV}=${flag} needs it (the X-Origin-Auth value Cloudflare sends). Refusing to start unprotected`,
        );
    }
    return { mode: flag === '1' ? 'enforce' : 'log', secret };
}

const encoder = new TextEncoder();

async function sha256(s: string): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(s)));
}

/**
 * Is `header` exactly the secret? Both sides are hashed first, so the compared values always
 * have the same length, and every byte is compared: the time taken does not depend on the input.
 */
export async function originAuthMatches(header: string | null, secret: string): Promise<boolean> {
    const [a, b] = await Promise.all([sha256(header ?? ''), sha256(secret)]);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0 && secret.length > 0;
}

export type OriginCheck = { ok: true } | { ok: false; reason: 'no_header' | 'wrong_header' };

/** Check one request's X-Origin-Auth against the lock's secret. */
export async function checkOrigin(request: Request, lock: CloudflareLock): Promise<OriginCheck> {
    const header = request.headers.get(ORIGIN_HEADER);
    if (await originAuthMatches(header, lock.secret)) return { ok: true };
    return { ok: false, reason: header == null ? 'no_header' : 'wrong_header' };
}
