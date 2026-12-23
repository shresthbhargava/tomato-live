import { createHmac, timingSafeEqual } from 'node:crypto';

export type SigResult = { ok: true; t: number } | { ok: false; code: 'MISSING_SIGNATURE' | 'MALFORMED_SIGNATURE' | 'TIMESTAMP_OUT_OF_TOLERANCE' | 'INVALID_SIGNATURE' };

export function sign(secret: string, t: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
}

/**
 * X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * - signed over the RAW bytes (never re-serialized JSON)
 * - timestamp must be within tolerance: an old captured request cannot be replayed later
 * - constant-time comparison; several v1 entries allowed (secret rotation)
 */
export function verifySignature(header: string | undefined, rawBody: string, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): SigResult {
  if (!header) return { ok: false, code: 'MISSING_SIGNATURE' };
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = Number(v);
    else if (k === 'v1') v1.push(v);
  }
  if (!t || !Number.isInteger(t) || v1.length === 0) return { ok: false, code: 'MALFORMED_SIGNATURE' };
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, code: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  const match = v1.some((s) => {
    if (!/^[0-9a-f]+$/i.test(s)) return false;
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  return match ? { ok: true, t } : { ok: false, code: 'INVALID_SIGNATURE' };
}
