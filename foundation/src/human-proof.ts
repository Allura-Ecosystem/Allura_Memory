import {createPublicKey,verify,type KeyObject} from 'node:crypto';

// Shared by Core and the trusted Node login adapter. A verified proof alone
// confers no Core authority. Only authentication.ts can issue an identity.
export type HumanIdentity = Readonly<{ kind: 'human'; issuer: string; subject: string; expiresAt: number }>;
export type HumanConfig = Readonly<{ issuer: string; audience: string; keys: ReadonlyMap<string, KeyObject> }>;
function objectPart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) { throw new Error(); }
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) { throw new Error(); }
  const result: unknown = JSON.parse(bytes.toString('utf8'));
  if (!result || typeof result !== 'object' || Array.isArray(result)) { throw new Error(); }
  return result as Record<string, unknown>;
}
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

export function parseHumanIdentity(input: Record<string,unknown>, origin: URL): HumanConfig {
  if (origin.protocol !== 'https:' || typeof input.issuer !== 'string' || typeof input.audience !== 'string' ||
      !input.audience.trim() || input.audience.length > 1024 ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(input.issuer) || new URL(input.issuer).origin !== input.issuer) {
    throw new Error();
  }
  if (!Array.isArray(input.keys) || input.keys.length < 1 || input.keys.length > 8) { throw new Error(); }
  const keys = new Map<string,KeyObject>();
  for (const entry of input.keys) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2 ||
        typeof entry.kid !== 'string' || entry.kid.length < 1 || entry.kid.length > 128 || keys.has(entry.kid) ||
        typeof entry.pem !== 'string' || entry.pem.length > 8192 || !entry.pem.startsWith('-----BEGIN PUBLIC KEY-----') ||
        !entry.pem.trimEnd().endsWith('-----END PUBLIC KEY-----')) { throw new Error(); }
    const key = createPublicKey(entry.pem);
    if (key.type !== 'public' || key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new Error();
    }
    keys.set(entry.kid, key);
  }
  return { issuer:input.issuer, audience:input.audience, keys };
}

export function verifyHumanProof(tokens: { assertion?: string; cookie?: string }, config: HumanConfig, now = Math.floor(Date.now() / 1000)): HumanIdentity {
  if (!integer(now) || !text(config.audience) || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(config.issuer)) { throw new Error(); }
  if (tokens.assertion !== undefined && tokens.cookie !== undefined && tokens.assertion !== tokens.cookie) { throw new Error(); }
  const token = tokens.assertion ?? tokens.cookie;
  if (!token || token.length > 16384) { throw new Error(); }
  const parts = token.split('.');
  if (parts.length !== 3) { throw new Error(); }
  const [head, body, signature] = parts as [string, string, string];
  const header = objectPart(head);
  if (header.alg !== 'RS256' || !text(header.kid) || header.jku !== undefined || header.jwk !== undefined || header.x5u !== undefined || header.crit !== undefined) { throw new Error(); }
  const key = config.keys.get(header.kid);
  if (!key || key.type !== 'public' || key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) { throw new Error(); }
  if (!/^[A-Za-z0-9_-]+$/.test(signature)) { throw new Error(); }
  const sigBytes = Buffer.from(signature, 'base64url');
  if (sigBytes.toString('base64url') !== signature || !verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, sigBytes)) { throw new Error(); }
  const payload = objectPart(body);
  const aud = payload.aud;
  const audienceMatches = aud === config.audience || (Array.isArray(aud) && aud.every(v => typeof v === 'string') && aud.includes(config.audience));
  if (payload.iss !== config.issuer || !audienceMatches || payload.type !== 'app' || !text(payload.sub) || !text(payload.email) ||
      payload.common_name !== undefined || payload.service_token_id !== undefined ||
      !integer(payload.exp) || !integer(payload.iat) || payload.exp <= now || payload.iat > now || payload.exp <= payload.iat ||
      (payload.nbf !== undefined && (!integer(payload.nbf) || payload.nbf > now))) { throw new Error(); }
  return { kind: 'human', issuer: config.issuer, subject: payload.sub, expiresAt: payload.exp };
}
