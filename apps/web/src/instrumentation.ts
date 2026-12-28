/**
 * Runs once when the server starts. Checks the origin lock settings (OUTPOST_CLOUDFLARE,
 * src/lib/cloudflare.ts) before anything is served: on without its secret, or any value but
 * 0, 1 or log, the process exits, so it never runs unprotected by mistake.
 */
export async function register() {
    if (process.env.NEXT_RUNTIME !== 'nodejs') return;
    const { cloudflareLock } = await import('@/lib/cloudflare');
    try {
        const lock = cloudflareLock();
        console.log(`[ORIGIN_LOCK] mode=${lock?.mode ?? 'off'}`);
    } catch (err) {
        console.error(`[ORIGIN_LOCK] ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}
