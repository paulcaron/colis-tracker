// Google ID Token (OIDC / Google Identity Services) cryptographic RS256 verification using Web Crypto

interface GoogleJwk extends JsonWebKey {
  kid: string;
  alg?: string;
  use?: string;
}

interface GoogleIdTokenPayload {
  iss: string;
  aud: string;
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  exp: number;
  iat: number;
}

let cachedJwks: { keys: GoogleJwk[]; fetchedAt: number } | null = null;

function base64UrlToUint8Array(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function getGoogleJwks(): Promise<GoogleJwk[]> {
  const now = Date.now();
  if (cachedJwks && now - cachedJwks.fetchedAt < 3600 * 1000) {
    return cachedJwks.keys;
  }
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!resp.ok) throw new Error(`Google JWKS HTTP ${resp.status}`);
  const data = (await resp.json()) as { keys?: GoogleJwk[] };
  const keys = data.keys || [];
  cachedJwks = { keys, fetchedAt: now };
  return keys;
}

export async function verifyGoogleIdToken(
  idToken: string,
  expectedClientId: string,
  allowedEmail?: string
): Promise<{ email: string; name?: string; picture?: string }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Jeton Google invalide');

  const [headerB64, payloadB64, sigB64] = parts;
  const dec = new TextDecoder();
  const header = JSON.parse(dec.decode(base64UrlToUint8Array(headerB64))) as { alg?: string; kid?: string };
  const payload = JSON.parse(dec.decode(base64UrlToUint8Array(payloadB64))) as GoogleIdTokenPayload;

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Algorithme JWT Google non supporté');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
    throw new Error('Émetteur Google invalide');
  }
  if (payload.aud !== expectedClientId) {
    throw new Error('Client ID Google non correspondant');
  }
  if (!payload.exp || payload.exp < nowSec - 60) {
    throw new Error('Jeton Google expiré');
  }
  if (!payload.email || !payload.email_verified) {
    throw new Error('Email Google non vérifié');
  }
  if (allowedEmail && payload.email.toLowerCase() !== allowedEmail.trim().toLowerCase()) {
    throw new Error(`Compte non autorisé (${payload.email})`);
  }

  let keys = await getGoogleJwks();
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    cachedJwks = null;
    keys = await getGoogleJwks();
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error('Clé publique Google introuvable');

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToUint8Array(sigB64);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signingInput);
  if (!valid) throw new Error('Signature du jeton Google invalide');

  return {
    email: payload.email.toLowerCase(),
    name: payload.name,
    picture: payload.picture,
  };
}
