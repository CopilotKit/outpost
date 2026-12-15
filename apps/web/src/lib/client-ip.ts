import { checkOrigin, cloudflareLock } from '@/lib/cloudflare';

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** A literal IPv4 or IPv6 address. Edge-safe: no node:net (the middleware imports this file). */
export function isIpAddress(value: string): boolean {
    if (IPV4.test(value)) return true;
    if (!value.includes(':') || value.length > 45 || !/^[0-9a-fA-F:.]+$/.test(value)) return false;
    try {
        new URL(`http://[${value}]/`);
        return true;
    } catch {
        return false;
    }
}

/**
 * The address the host's edge saw. Railway's edge sets X-Real-IP to the remote address.
 * X-Forwarded-For is deliberately not read: Railway does not document its positions. Missing
 * header (local dev) shares one 'unknown' bucket, which fails closed.
 */
export function peerIp(request: Request): string {
    return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

/**
 * The client IP for rate-limit keys. Behind Cloudflare the edge's peer is a Cloudflare
 * address, shared by every user, so with the origin lock on (OUTPOST_CLOUDFLARE, see
 * src/lib/cloudflare.ts) CF-Connecting-IP is the client address, but only on a request that
 * carried the right X-Origin-Auth and only when it is an IP address. Anyone can send
 * CF-Connecting-IP, so on any other request it is ignored. With the lock off this is
 * peerIp(), exactly as before.
 */
export async function clientIp(request: Request): Promise<string> {
    const lock = cloudflareLock();
    if (lock && (await checkOrigin(request, lock)).ok) {
        const cf = request.headers.get('cf-connecting-ip')?.trim();
        if (cf && isIpAddress(cf)) return cf;
    }
    return peerIp(request);
}
