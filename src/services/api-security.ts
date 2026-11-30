/** Exact origins only. A hostname containing "workers.dev" is not trusted. */
export function isAllowedOrigin(origin: string, requestUrl: string, publicUrl?: string): boolean {
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.origin !== origin) return false;
    const allowed = [new URL(requestUrl).origin];
    if (publicUrl) allowed.push(new URL(publicUrl).origin);
    return allowed.includes(parsed.origin);
  } catch { return false; }
}

/** Best-effort per-isolate limiter, not a substitute for an edge rate-limit rule. */
export class LoginLimiter {
  private entries = new Map<string, { count: number; resetAt: number }>();
  take(ip: string, now = Date.now()): boolean {
    let entry = this.entries.get(ip);
    if (!entry || entry.resetAt <= now) {
      if (this.entries.size >= 10000) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      entry = { count: 0, resetAt: now + 300000 };
      this.entries.set(ip, entry);
    }
    entry.count++;
    return entry.count <= 10;
  }
}

export function isAdminOperation(path: string, method: string): boolean {
  if (path.startsWith('/api/waitlist')) return true;
  if (path.startsWith('/api/ai/') && path !== '/api/ai/tools') return true;
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && (
    path.startsWith('/api/automation/') || path.startsWith('/api/orders/') || path.startsWith('/api/billing/')
  );
}

export async function equalServiceToken(value: string, expected?: string): Promise<boolean> {
  if (!expected || expected.length < 32) return false;
  const bytes = new TextEncoder();
  const [a, b] = await Promise.all([value, expected].map(s => crypto.subtle.digest('SHA-256', bytes.encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
