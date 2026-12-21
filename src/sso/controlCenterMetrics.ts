import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
const seenNonces = new Map<string, number>();

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value ?? null);
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) out[key] = source[key];
  return JSON.stringify(out);
}

function consumeNonce(nonce: string, ts: string): boolean {
  const now = Date.now();
  for (const [key, expiresAt] of seenNonces) if (expiresAt <= now) seenNonces.delete(key);
  const key = `${nonce}.${ts}`;
  if (seenNonces.has(key)) return false;
  seenNonces.set(key, now + 180000);
  return true;
}

function verify(query: Record<string, unknown>, slug: string, secret: string | undefined, path: string, body?: unknown): boolean {
  if (!secret || secret.length < 32) return false;
  const { ts, nonce, sig, bodySha256 } = query;
  if (typeof ts !== 'string' || typeof nonce !== 'string' || typeof sig !== 'string') return false;
  if (!/^\d{10}$/.test(ts) || nonce.length > 40 || sig.length > 200) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 120) return false;
  const hash = typeof bodySha256 === 'string' ? bodySha256 : '';
  if (typeof body !== 'undefined' && !/^[a-f0-9]{64}$/.test(hash)) return false;
  if (hash && hash !== createHash('sha256').update(canonical(body)).digest('hex')) return false;
  const material = hash ? `${slug}.${ts}.${nonce}.${hash}.${path}` : `${slug}.${ts}.${nonce}.${path}`;
  const expected = createHmac('sha256', secret).update(material).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  return consumeNonce(nonce, ts);
}

export function verifyControlCenterRequest(query: Record<string, unknown>, slug: string, secret: string | undefined, actionId?: string, body?: unknown): boolean {
  const allowed = ['/api/control-center/v1/summary','/api/control-center/v2/summary','/api/control-center/v2/organizations','/api/control-center/v2/health','/api/control-center/v2/usage','/api/control-center/v2/sections/overview','/api/control-center/v2/sections/clinics'];
  if (typeof actionId === 'string' && /^[a-z][a-z0-9._-]{2,63}$/.test(actionId)) allowed.push('/api/control-center/v2/actions/' + actionId);
  return allowed.some((path) => verify(query, slug, secret, path, body));
}
