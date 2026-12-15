// @vitest-environment node
/**
 * OUTPOST_CLOUDFLARE, the origin lock (src/lib/cloudflare.ts): the setting, the constant-time
 * header check, the middleware gate, the startup refusal, and the client IP for rate-limit
 * keys (src/lib/client-ip.ts). SYNTHETIC values only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetToken = vi.fn();
vi.mock('next-auth/jwt', () => ({
    getToken: (...args: unknown[]) => mockGetToken(...args),
}));

import { NextRequest } from 'next/server';
import { checkOrigin, cloudflareLock, originAuthMatches } from '@/lib/cloudflare';
import { clientIp, isIpAddress } from '@/lib/client-ip';
import { config, middleware } from '@/middleware';
import { register } from '@/instrumentation';

const SECRET = 'synthetic-origin-secret-0123456789abcdef'; // gitleaks:allow (synthetic)

function req(path: string, headers: Record<string, string> = {}, method = 'GET'): NextRequest {
    return new NextRequest(`http://localhost:3000${path}`, { method, headers });
}

function setFlag(flag: string | undefined, secret: string | null = SECRET) {
    if (flag === undefined) vi.stubEnv('OUTPOST_CLOUDFLARE', undefined as unknown as string);
    else vi.stubEnv('OUTPOST_CLOUDFLARE', flag);
    vi.stubEnv('OUTPOST_CLOUDFLARE_SECRET', (secret ?? undefined) as string);
}

let warn: { mock: { calls: unknown[][] } };
beforeEach(() => {
    mockGetToken.mockReset();
    mockGetToken.mockResolvedValue(null);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

const originLogs = () =>
    warn.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((l: string) => l.startsWith('[ORIGIN_LOCK]'));

describe('cloudflareLock()', () => {
    it.each([undefined, '', '0', ' 0 '])('is off for %j', (flag) => {
        expect(
            cloudflareLock({ OUTPOST_CLOUDFLARE: flag, OUTPOST_CLOUDFLARE_SECRET: SECRET }),
        ).toBeNull();
    });

    it('is enforce for 1 and log for log', () => {
        expect(
            cloudflareLock({ OUTPOST_CLOUDFLARE: '1', OUTPOST_CLOUDFLARE_SECRET: SECRET }),
        ).toEqual({
            mode: 'enforce',
            secret: SECRET,
        });
        expect(
            cloudflareLock({ OUTPOST_CLOUDFLARE: 'log', OUTPOST_CLOUDFLARE_SECRET: SECRET }),
        ).toEqual({
            mode: 'log',
            secret: SECRET,
        });
    });

    it.each(['1', 'log'])('refuses %s without a secret, and never echoes one', (flag) => {
        for (const secret of [undefined, '', '   ']) {
            expect(() =>
                cloudflareLock({ OUTPOST_CLOUDFLARE: flag, OUTPOST_CLOUDFLARE_SECRET: secret }),
            ).toThrow(/OUTPOST_CLOUDFLARE_SECRET is not set/);
        }
    });

    it.each(['true', 'yes', 'enforce', '2'])('refuses an unknown value %j', (flag) => {
        expect(() =>
            cloudflareLock({ OUTPOST_CLOUDFLARE: flag, OUTPOST_CLOUDFLARE_SECRET: SECRET }),
        ).toThrow(/must be 0, 1 or log/);
    });
});

describe('originAuthMatches() / checkOrigin()', () => {
    it('matches only the exact secret', async () => {
        await expect(originAuthMatches(SECRET, SECRET)).resolves.toBe(true);
        await expect(originAuthMatches(`${SECRET} `, SECRET)).resolves.toBe(false);
        await expect(originAuthMatches(SECRET.slice(0, -1), SECRET)).resolves.toBe(false);
        await expect(originAuthMatches('', SECRET)).resolves.toBe(false);
        await expect(originAuthMatches(null, SECRET)).resolves.toBe(false);
        await expect(originAuthMatches('', '')).resolves.toBe(false);
    });

    it('names why a request failed', async () => {
        const lock = { mode: 'enforce' as const, secret: SECRET };
        await expect(checkOrigin(req('/'), lock)).resolves.toEqual({
            ok: false,
            reason: 'no_header',
        });
        await expect(checkOrigin(req('/', { 'X-Origin-Auth': 'nope' }), lock)).resolves.toEqual({
            ok: false,
            reason: 'wrong_header',
        });
        await expect(checkOrigin(req('/', { 'X-Origin-Auth': SECRET }), lock)).resolves.toEqual({
            ok: true,
        });
    });
});

describe('middleware origin lock', () => {
    it('covers every path, static assets included', () => {
        expect(config.matcher).toEqual(['/:path*']);
    });

    it.each([undefined, '', '0'])(
        'off (%j): as before, whatever the headers; no origin log',
        async (flag) => {
            setFlag(flag);
            for (const headers of [
                {} as Record<string, string>,
                { 'X-Origin-Auth': 'wrong' },
                { 'X-Origin-Auth': SECRET },
            ]) {
                const res = await middleware(req('/dashboard', headers));
                expect(res.status).toBe(307);
                const asset = await middleware(req('/_next/static/chunk.js', headers));
                expect(asset.headers.get('x-middleware-next')).toBe('1');
            }
            expect(originLogs()).toEqual([]);
        },
    );

    describe('1 (enforce)', () => {
        beforeEach(() => setFlag('1'));

        it.each([
            '/',
            '/dashboard',
            '/login',
            '/api/tickets',
            '/api/webhooks/postmark',
            '/api/password-reset/request',
            '/_next/static/chunk.js',
            '/favicon.ico',
            '/api/health/',
            '/API/HEALTH',
            '/api/healthz',
            '/api/health/../tickets',
        ])('403s %s without the header or with a wrong one', async (path) => {
            for (const headers of [
                {} as Record<string, string>,
                { 'X-Origin-Auth': 'wrong' },
                { 'X-Origin-Auth': '' },
            ]) {
                const res = await middleware(req(path, headers, 'POST'));
                expect(res.status).toBe(403);
                expect(await res.text()).toBe('forbidden\n');
            }
            expect(mockGetToken).not.toHaveBeenCalled();
        });

        it('serves the right header as before', async () => {
            const page = await middleware(req('/dashboard', { 'X-Origin-Auth': SECRET }));
            expect(page.status).toBe(307);
            const login = await middleware(req('/login', { 'X-Origin-Auth': SECRET }));
            expect(login.headers.get('x-middleware-next')).toBe('1');
            expect(originLogs()).toEqual([]);
        });

        it('leaves /api/health open without the header', async () => {
            const res = await middleware(req('/api/health'));
            expect(res.status).not.toBe(403);
            expect(res.headers.get('x-middleware-next')).toBe('1');
        });

        it('logs would_block with method, path, ip and user agent, never the header value', async () => {
            await middleware(
                req('/api/tickets', {
                    'X-Origin-Auth': 'not-the-secret-value',
                    'X-Real-IP': '10.0.0.7',
                    'User-Agent': 'probe/1.0',
                }),
            );
            const [line] = originLogs();
            expect(line).toBe(
                '[ORIGIN_LOCK] would_block mode=enforce reason=wrong_header method=GET path="/api/tickets" ip="10.0.0.7" ua="probe/1.0"',
            );
            expect(line).not.toContain('not-the-secret-value');
            expect(line).not.toContain(SECRET);
        });
    });

    it('log: serves the request and logs would_block', async () => {
        setFlag('log');
        const res = await middleware(req('/dashboard'));
        expect(res.status).toBe(307);
        const pub = await middleware(req('/api/webhooks/postmark', {}, 'POST'));
        expect(pub.headers.get('x-middleware-next')).toBe('1');
        expect(originLogs()).toEqual([
            '[ORIGIN_LOCK] would_block mode=log reason=no_header method=GET path="/dashboard" ip="unknown" ua=""',
            '[ORIGIN_LOCK] would_block mode=log reason=no_header method=POST path="/api/webhooks/postmark" ip="unknown" ua=""',
        ]);
    });
});

describe('clientIp() for rate-limit keys', () => {
    const cf = (extra: Record<string, string>) =>
        req('/api/password-reset/request', {
            'CF-Connecting-IP': '203.0.113.9',
            'X-Real-IP': '10.0.0.1',
            ...extra,
        });

    it.each(['1', 'log'])('flag %s: CF-Connecting-IP after the right header', async (flag) => {
        setFlag(flag);
        await expect(clientIp(cf({ 'X-Origin-Auth': SECRET }))).resolves.toBe('203.0.113.9');
    });

    it.each(['1', 'log'])('flag %s: a spoofed CF-Connecting-IP is ignored', async (flag) => {
        setFlag(flag);
        await expect(clientIp(cf({}))).resolves.toBe('10.0.0.1');
        await expect(clientIp(cf({ 'X-Origin-Auth': 'wrong' }))).resolves.toBe('10.0.0.1');
    });

    it('a CF-Connecting-IP that is no IP address is ignored', async () => {
        setFlag('1');
        await expect(
            clientIp(cf({ 'X-Origin-Auth': SECRET, 'CF-Connecting-IP': 'evil:key:part' })),
        ).resolves.toBe('10.0.0.1');
    });

    it.each([undefined, '0'])('off (%j): CF-Connecting-IP is never read', async (flag) => {
        setFlag(flag);
        await expect(clientIp(cf({ 'X-Origin-Auth': SECRET }))).resolves.toBe('10.0.0.1');
    });

    it('isIpAddress', () => {
        for (const ip of ['203.0.113.9', '0.0.0.0', '2001:db8::1', '::1', '::ffff:192.0.2.1'])
            expect(isIpAddress(ip)).toBe(true);
        for (const ip of [
            '',
            '256.1.1.1',
            '1.2.3',
            'example.com',
            '1.2.3.4:80',
            '2001:db8::1]',
            'a:b:c:d:e:f:g:h:i',
        ])
            expect(isIpAddress(ip)).toBe(false);
    });
});

describe('startup (instrumentation register)', () => {
    it.each([
        ['1', null],
        ['log', ''],
        ['yes', SECRET],
    ])('exits for OUTPOST_CLOUDFLARE=%j with secret %j', async (flag, secret) => {
        vi.stubEnv('NEXT_RUNTIME', 'nodejs');
        setFlag(flag, secret);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await register();
        expect(exit).toHaveBeenCalledWith(1);
        expect(String(error.mock.calls[0][0])).toMatch(/^\[ORIGIN_LOCK\] /);
    });

    it.each([
        [undefined, 'off'],
        ['1', 'enforce'],
        ['log', 'log'],
    ])('starts for OUTPOST_CLOUDFLARE=%j', async (flag, mode) => {
        vi.stubEnv('NEXT_RUNTIME', 'nodejs');
        setFlag(flag);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await register();
        expect(exit).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(`[ORIGIN_LOCK] mode=${mode}`);
    });
});
