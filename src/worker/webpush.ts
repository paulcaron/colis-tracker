import type { Parcel, ParcelStatus } from '../shared/types';
import { generateId, nowIso } from './db';

export interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info,
    },
    keyMaterial,
    length * 8
  );
  return new Uint8Array(bits);
}

// RFC 8291 (aes128gcm) Web Push payload encryption using pure Web Crypto
export async function encryptWebPushPayload(
  plaintext: string,
  uaPublicB64: string,
  authSecretB64: string
): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlDecode(uaPublicB64);
  const authSecret = base64UrlDecode(authSecretB64);

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )) as CryptoKeyPair;

  const asPublicBytes = new Uint8Array((await crypto.subtle.exportKey('raw', asKeyPair.publicKey)) as ArrayBuffer);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, asKeyPair.privateKey, 256)
  );

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const enc = new TextEncoder();
  const keyInfo = concatBytes(enc.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);

  // RFC 8188: random 16-byte salt -> CEK (16 bytes) & NONCE (12 bytes)
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const paddedPlaintext = concatBytes(enc.encode(plaintext), new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, paddedPlaintext)
  );

  // RFC 8188 header: salt(16) || rs(4, big-endian 4096) || idlen(1, 65) || as_public(65) || ciphertext
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(salt, 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

// RFC 8292 VAPID ES256 JWT
async function buildVapidHeader(
  endpoint: string,
  vapidPublicB64: string,
  vapidPrivateJwkJson: string,
  subject = 'mailto:colis-tracker@workers.dev'
): Promise<string> {
  const origin = new URL(endpoint).origin;
  const enc = new TextEncoder();
  const jwtHeader = base64UrlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const jwtPayload = base64UrlEncode(
    enc.encode(
      JSON.stringify({
        aud: origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject,
      })
    )
  );
  const signingInput = `${jwtHeader}.${jwtPayload}`;

  const jwk = JSON.parse(vapidPrivateJwkJson) as JsonWebKey;
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  // Web Crypto ECDSA returns IEEE P1363 raw (r || s, 64 bytes) = exact JWS ES256 signature
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(signingInput))
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapidPublicB64}`;
}

export async function savePushSubscription(
  db: D1Database,
  sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string | null }
): Promise<void> {
  const now = nowIso();
  const id = generateId('sub');
  await db
    .prepare(
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = excluded.updated_at`
    )
    .bind(id, sub.endpoint, sub.p256dh, sub.auth, sub.userAgent || null, now, now)
    .run();
}

export async function deletePushSubscription(db: D1Database, endpoint: string): Promise<void> {
  await db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).bind(endpoint).run();
}

export async function listPushSubscriptions(db: D1Database): Promise<PushSubscriptionRow[]> {
  const { results } = await db.prepare(`SELECT * FROM push_subscriptions ORDER BY updated_at DESC`).all<PushSubscriptionRow>();
  return results || [];
}

export async function sendPushToAll(
  db: D1Database,
  env: { VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_JWK?: string; NTFY_TOPIC?: string },
  payload: PushPayload
): Promise<{ sent: number; failed: number; removed: number }> {
  let sent = 0;
  let failed = 0;
  let removed = 0;

  // Optional bonus: ntfy.sh topic if configured
  if (env.NTFY_TOPIC?.trim()) {
    await fetch(`https://ntfy.sh/${encodeURIComponent(env.NTFY_TOPIC.trim())}`, {
      method: 'POST',
      headers: {
        Title: payload.title,
        ...(payload.url && payload.url.startsWith('http') ? { Click: payload.url } : {}),
      },
      body: payload.body,
    }).catch(() => {});
  }

  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) {
    return { sent, failed, removed };
  }

  const subs = await listPushSubscriptions(db);
  const bodyJson = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || '/',
    tag: payload.tag || 'colistrack',
  });

  for (const sub of subs) {
    try {
      const encrypted = await encryptWebPushPayload(bodyJson, sub.p256dh, sub.auth);
      const authHeader = await buildVapidHeader(sub.endpoint, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_JWK);

      const resp = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: 'high',
        },
        body: encrypted,
      });

      if (resp.status === 200 || resp.status === 201 || resp.status === 202) {
        sent++;
      } else if (resp.status === 404 || resp.status === 410) {
        await deletePushSubscription(db, sub.endpoint);
        removed++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }

  return { sent, failed, removed };
}

const NOTIFY_STATUSES = new Set<ParcelStatus>(['out_for_delivery', 'ready_for_pickup', 'delivered', 'exception']);

export async function notifyIfImportantStatusChange(
  db: D1Database,
  env: { VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_JWK?: string; NTFY_TOPIC?: string },
  previousStatus: ParcelStatus | null,
  parcel: Parcel
): Promise<void> {
  if (!NOTIFY_STATUSES.has(parcel.status)) return;
  if (previousStatus === parcel.status) return;

  let title = `📦 ${parcel.title}`;
  let body = parcel.status_detail || 'Mise à jour de ton colis';

  if (parcel.status === 'ready_for_pickup') {
    title = `📦 À retirer : ${parcel.title}`;
    const parts: string[] = [];
    if (parcel.pickup_code) parts.push(`Code : ${parcel.pickup_code}`);
    if (parcel.pickup_location) parts.push(parcel.pickup_location);
    else if (parcel.pickup_address) parts.push(parcel.pickup_address);
    if (parcel.pickup_deadline) parts.push(`Avant : ${parcel.pickup_deadline}`);
    body = parts.join(' • ') || body;
  } else if (parcel.status === 'out_for_delivery') {
    title = `🚚 En livraison aujourd'hui : ${parcel.title}`;
    body = parcel.status_detail || `${parcel.carrier || 'Le livreur'} est en tournée`;
  } else if (parcel.status === 'delivered') {
    title = `✅ Livré : ${parcel.title}`;
    body = parcel.status_detail || 'Ton colis a été livré';
  } else if (parcel.status === 'exception') {
    title = `⚠️ Alerte colis : ${parcel.title}`;
    body = parcel.status_detail || 'Problème ou retard signalé par le transporteur';
  }

  await sendPushToAll(db, env, {
    title,
    body,
    url: `/?parcel=${encodeURIComponent(parcel.id)}`,
    tag: `parcel-${parcel.id}-${parcel.status}`,
  });
}
