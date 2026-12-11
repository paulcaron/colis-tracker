import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { IngestPayload, Parcel, ParcelStatus } from '../shared/types';
import {
  addParcelEvent,
  getIngestedByExternalId,
  getParcelWithEvents,
  listParcels,
  listRecentMessages,
  logIngestedMessage,
  nowIso,
  upsertParcel,
} from './db';
import { parseMessageWithGemini, quickNoiseFilter } from './gemini';
import {
  getProvidersQuotaStatus,
  handle17TrackWebhook,
  handleShip24Webhook,
  syncParcelWithCarrierApi,
  type WorkerEnv,
} from './trackers';
import { buildTrackingUrl, cleanTrackingNumber, normalizeCarrier } from './carriers';
import { verifyGoogleIdToken } from './googleAuth';
import {
  deletePushSubscription,
  listPushSubscriptions,
  notifyIfImportantStatusChange,
  savePushSubscription,
  sendPushToAll,
} from './webpush';

const app = new Hono<{ Bindings: WorkerEnv }>();

async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function getSessionSigningKey(env: WorkerEnv): string | null {
  return env.SESSION_SECRET?.trim() || env.INGEST_SECRET?.trim() || env.APP_PASSWORD?.trim() || null;
}

async function computeSessionToken(env: WorkerEnv, identity: string): Promise<string> {
  const key = getSessionSigningKey(env) || 'dev';
  const sig = await sha256Hex(`colis-tracker-session::${identity}::${key}`);
  return `${identity}|${sig}`;
}

async function verifySessionCookie(env: WorkerEnv, cookieVal?: string): Promise<string | null> {
  if (!cookieVal) return null;
  const idx = cookieVal.lastIndexOf('|');
  if (idx <= 0) return null;
  const identity = cookieVal.slice(0, idx);
  const expected = await computeSessionToken(env, identity);
  if (cookieVal === expected) return identity;
  return null;
}

function isAuthRequired(env: WorkerEnv): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() || env.APP_PASSWORD?.trim());
}

async function isDashboardAuthenticated(
  c: { env: WorkerEnv; req: { header: (name: string) => string | undefined } },
  cookieVal?: string
): Promise<boolean> {
  if (!isAuthRequired(c.env)) return true; // Local dev without auth configured
  const identity = await verifySessionCookie(c.env, cookieVal);
  if (identity) return true;

  // Backward-compatible Bearer token for API calls when APP_PASSWORD is set
  const appPassword = c.env.APP_PASSWORD?.trim();
  const auth = c.req.header('Authorization') || '';
  if (appPassword && auth === `Bearer ${appPassword}`) return true;
  return false;
}

function isIngestAuthorized(env: WorkerEnv, authHeader?: string, queryToken?: string): boolean {
  const secret = env.INGEST_SECRET?.trim();
  if (!secret) return true;
  if (authHeader === `Bearer ${secret}` || authHeader === secret) return true;
  if (queryToken && queryToken === secret) return true;
  return false;
}

// Health check
app.get('/api/health', (c) => {
  return c.json({ ok: true, time: nowIso() });
});

// Auth endpoints
app.get('/api/auth/status', async (c) => {
  const googleClientId = c.env.GOOGLE_CLIENT_ID?.trim() || null;
  const passwordEnabled = Boolean(c.env.APP_PASSWORD?.trim());
  const authRequired = isAuthRequired(c.env);
  const cookieVal = getCookie(c, 'colis_session');
  const userEmail = await verifySessionCookie(c.env, cookieVal);
  const authenticated = await isDashboardAuthenticated(c, cookieVal);

  return c.json({
    authRequired,
    passwordRequired: passwordEnabled,
    googleClientId,
    authenticated,
    userEmail,
    geminiConfigured: Boolean(c.env.GEMINI_API_KEY),
    ingestSecretConfigured: Boolean(c.env.INGEST_SECRET),
    pushConfigured: Boolean(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_JWK),
    vapidPublicKey: c.env.VAPID_PUBLIC_KEY || null,
  });
});

app.post('/api/auth/google', async (c) => {
  const googleClientId = c.env.GOOGLE_CLIENT_ID?.trim();
  if (!googleClientId) {
    return c.json({ error: 'Google Sign-In non configuré' }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { credential?: string };
  if (!body.credential) {
    return c.json({ error: 'Jeton Google manquant' }, 400);
  }
  try {
    const user = await verifyGoogleIdToken(body.credential, googleClientId, c.env.ALLOWED_EMAIL);
    const token = await computeSessionToken(c.env, user.email);
    setCookie(c, 'colis_session', token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: c.req.url.startsWith('https://'),
      path: '/',
      maxAge: 60 * 60 * 24 * 90, // 90 jours
    });
    return c.json({ ok: true, email: user.email, name: user.name });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Échec authentification Google' }, 401);
  }
});

app.post('/api/auth/login', async (c) => {
  const appPassword = c.env.APP_PASSWORD?.trim();
  if (!appPassword) {
    return c.json({ error: 'Connexion par mot de passe désactivée — utilise Google' }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (!body.password || body.password !== appPassword) {
    return c.json({ error: 'Mot de passe incorrect' }, 401);
  }
  const token = await computeSessionToken(c.env, c.env.ALLOWED_EMAIL?.trim() || 'owner');
  setCookie(c, 'colis_session', token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: c.req.url.startsWith('https://'),
    path: '/',
    maxAge: 60 * 60 * 24 * 90,
  });
  return c.json({ ok: true });
});

app.post('/api/auth/logout', (c) => {
  deleteCookie(c, 'colis_session', { path: '/' });
  return c.json({ ok: true });
});

// Core ingestion handler
async function processIngestion(env: WorkerEnv, payload: IngestPayload) {
  const source = payload.source === 'sms' ? 'sms' : 'email';
  const sender = (payload.sender || '').trim();
  const subject = (payload.subject || '').trim();
  const body = (payload.body || '').trim();
  const receivedAt = payload.received_at || nowIso();

  if (!body && !subject) {
    return { status: 'ignored', reason: 'Message vide' };
  }

  const externalId =
    payload.external_id?.trim() ||
    `${source}_${(await sha256Hex(`${sender}|${subject}|${body.slice(0, 500)}|${receivedAt.slice(0, 13)}`)).slice(0, 20)}`;

  if (!payload.force) {
    const existingMsg = await getIngestedByExternalId(env.DB, externalId);
    if (existingMsg) {
      return {
        status: 'duplicate',
        classification: existingMsg.classification,
        parcelId: existingMsg.matched_parcel_id,
      };
    }

    const noiseReason = quickNoiseFilter(sender, subject, body);
    if (noiseReason) {
      await logIngestedMessage(env.DB, {
        source,
        external_id: externalId,
        sender,
        subject,
        body_preview: body,
        received_at: receivedAt,
        classification: 'ignored',
        ignore_reason: noiseReason,
      });
      return { status: 'ignored', reason: noiseReason };
    }
  }

  const activeParcels = await listParcels(env.DB, false);

  try {
    const parsed = await parseMessageWithGemini({
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL,
      source,
      sender,
      subject,
      body,
      receivedAt,
      activeParcels,
    });

    if (!parsed.is_physical_parcel) {
      await logIngestedMessage(env.DB, {
        source,
        external_id: externalId,
        sender,
        subject,
        body_preview: body,
        received_at: receivedAt,
        classification: 'ignored',
        ignore_reason: parsed.ignore_reason || 'Non identifié comme colis physique',
      });
      return { status: 'ignored', reason: parsed.ignore_reason || 'Non identifié comme colis physique' };
    }

    const { parcel, created, previousStatus } = await upsertParcel(env.DB, {
      matchedParcelId: parsed.matched_parcel_id,
      title: parsed.title,
      merchant: parsed.merchant,
      order_number: parsed.order_number,
      carrier: parsed.carrier,
      tracking_number: parsed.tracking_number,
      tracking_url: parsed.tracking_url,
      status: parsed.status,
      status_detail: parsed.status_detail || parsed.event_summary,
      estimated_delivery: parsed.estimated_delivery,
      items: parsed.items,
      delivery_address: parsed.delivery_address,
      pickup_code: parsed.pickup_code,
      pickup_location: parsed.pickup_location,
      pickup_address: parsed.pickup_address,
      pickup_deadline: parsed.pickup_deadline,
    });

    await addParcelEvent(env.DB, {
      parcel_id: parcel.id,
      source,
      source_ref: externalId,
      event_time: receivedAt,
      status: parsed.status,
      location: parsed.pickup_location || null,
      title: parsed.event_summary || subject || (source === 'sms' ? 'SMS reçu' : 'Mail reçu'),
      details: parsed.pickup_code ? `Code de retrait : ${parsed.pickup_code}` : parsed.status_detail,
      raw_snippet: body.slice(0, 350),
    });

    await logIngestedMessage(env.DB, {
      source,
      external_id: externalId,
      sender,
      subject,
      body_preview: body,
      received_at: receivedAt,
      classification: 'parcel',
      matched_parcel_id: parcel.id,
    });

    // Send Web Push alert if status transitioned to an actionable/important state
    await notifyIfImportantStatusChange(env.DB, env, previousStatus, parcel);

    // Trigger carrier API router if tracking number exists
    const syncResult = await syncParcelWithCarrierApi(env, parcel);

    return {
      status: created ? 'created' : 'updated',
      parcel: await getParcelWithEvents(env.DB, parcel.id),
      sync: syncResult,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logIngestedMessage(env.DB, {
      source,
      external_id: externalId,
      sender,
      subject,
      body_preview: body,
      received_at: receivedAt,
      classification: 'error',
      ignore_reason: message.slice(0, 200),
    });
    throw err;
  }
}

// External ingestion endpoints (Google Apps Script & MacroDroid)
app.post('/api/ingest/email', async (c) => {
  const authedBySecret = isIngestAuthorized(c.env, c.req.header('Authorization'), c.req.query('token'));
  const authedByDashboard = await isDashboardAuthenticated(c, getCookie(c, 'colis_session'));
  if (!authedBySecret && !authedByDashboard) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const body = (await c.req.json()) as Partial<IngestPayload>;
  const result = await processIngestion(c.env, {
    source: 'email',
    external_id: body.external_id,
    sender: body.sender,
    subject: body.subject,
    body: body.body || '',
    received_at: body.received_at,
    force: body.force,
  });
  return c.json(result);
});

app.post('/api/ingest/sms', async (c) => {
  const authedBySecret = isIngestAuthorized(c.env, c.req.header('Authorization'), c.req.query('token'));
  const authedByDashboard = await isDashboardAuthenticated(c, getCookie(c, 'colis_session'));
  if (!authedBySecret && !authedByDashboard) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const body = (await c.req.json()) as Partial<IngestPayload>;
  const result = await processIngestion(c.env, {
    source: 'sms',
    external_id: body.external_id,
    sender: body.sender,
    subject: body.subject || `SMS de ${body.sender || 'Expéditeur'}`,
    body: body.body || '',
    received_at: body.received_at,
    force: body.force,
  });
  return c.json(result);
});

// Carrier webhooks (17TRACK & Ship24)
app.post('/api/webhooks/17track', async (c) => {
  const rawText = await c.req.text();
  const signHeader = c.req.header('sign');
  if (c.env.SEVENTEENTRACK_API_KEY && signHeader) {
    const expected = await sha256Hex(`${rawText}/${c.env.SEVENTEENTRACK_API_KEY}`);
    if (expected.toLowerCase() !== signHeader.toLowerCase()) {
      return c.json({ error: 'Invalid 17TRACK signature' }, 401);
    }
  }
  const payload = JSON.parse(rawText || '{}') as Record<string, unknown>;
  const result = await handle17TrackWebhook(c.env, payload);
  return c.json({ ok: true, ...result });
});

app.post('/api/webhooks/ship24', async (c) => {
  const secret = c.env.SHIP24_WEBHOOK_SECRET?.trim();
  if (secret) {
    const auth = c.req.header('Authorization') || '';
    if (auth !== `Bearer ${secret}` && auth !== secret) {
      return c.json({ error: 'Invalid Ship24 webhook secret' }, 401);
    }
  }
  const payload = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await handleShip24Webhook(c.env, payload);
  return c.json({ ok: true, ...result });
});

// Dashboard-authenticated middleware
for (const path of ['/api/parcels/*', '/api/parcels', '/api/quotas', '/api/messages', '/api/push/*']) {
  app.use(path, async (c, next) => {
    if (!(await isDashboardAuthenticated(c, getCookie(c, 'colis_session')))) {
      return c.json({ error: 'Authentification requise' }, 401);
    }
    await next();
  });
}

// Web Push subscription endpoints
app.get('/api/push/status', async (c) => {
  const subs = await listPushSubscriptions(c.env.DB);
  return c.json({
    configured: Boolean(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_JWK),
    vapidPublicKey: c.env.VAPID_PUBLIC_KEY || null,
    subscriptionsCount: subs.length,
  });
});

app.post('/api/push/subscribe', async (c) => {
  const body = (await c.req.json()) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
    return c.json({ error: 'Abonnement Web Push incomplet' }, 400);
  }
  await savePushSubscription(c.env.DB, {
    endpoint: body.endpoint,
    p256dh: body.keys.p256dh,
    auth: body.keys.auth,
    userAgent: c.req.header('User-Agent') || null,
  });
  return c.json({ ok: true });
});

app.post('/api/push/unsubscribe', async (c) => {
  const body = (await c.req.json()) as { endpoint?: string };
  if (body.endpoint) {
    await deletePushSubscription(c.env.DB, body.endpoint);
  }
  return c.json({ ok: true });
});

app.post('/api/push/test', async (c) => {
  const result = await sendPushToAll(c.env.DB, c.env, {
    title: '📦 ColisTrack — Notifications actives !',
    body: 'Tu seras prévenu dès qu’un colis est en livraison, à retirer (avec le code) ou livré.',
    url: '/',
    tag: 'colistrack-test',
  });
  return c.json({ ok: true, ...result });
});

// Parcels CRUD
app.get('/api/parcels', async (c) => {
  const includeArchived = c.req.query('includeArchived') === '1' || c.req.query('includeArchived') === 'true';
  const parcels = await listParcels(c.env.DB, includeArchived);
  return c.json({ parcels });
});

app.get('/api/parcels/:id', async (c) => {
  const parcel = await getParcelWithEvents(c.env.DB, c.req.param('id'));
  if (!parcel) return c.json({ error: 'Colis introuvable' }, 404);
  return c.json({ parcel });
});

app.post('/api/parcels', async (c) => {
  const body = (await c.req.json()) as {
    title?: string;
    merchant?: string;
    order_number?: string;
    carrier?: string;
    tracking_number?: string;
    tracking_url?: string;
    status?: ParcelStatus;
    estimated_delivery?: string;
    items?: string[];
    delivery_address?: string;
    pickup_code?: string;
    pickup_location?: string;
    pickup_address?: string;
    pickup_deadline?: string;
    notes?: string;
  };

  if (!body.title?.trim() && !body.tracking_number?.trim()) {
    return c.json({ error: 'Un titre ou un numéro de suivi est requis' }, 400);
  }

  const { parcel } = await upsertParcel(c.env.DB, body);
  await addParcelEvent(c.env.DB, {
    parcel_id: parcel.id,
    source: 'manual',
    title: 'Colis ajouté manuellement',
    details: parcel.tracking_number ? `N° de suivi : ${parcel.tracking_number}` : null,
  });

  const sync = await syncParcelWithCarrierApi(c.env, parcel);
  return c.json({ parcel: await getParcelWithEvents(c.env.DB, parcel.id), sync }, 201);
});

app.patch('/api/parcels/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await getParcelWithEvents(c.env.DB, id);
  if (!existing) return c.json({ error: 'Colis introuvable' }, 404);

  const body = (await c.req.json()) as Partial<Parcel>;
  const tn = body.tracking_number !== undefined ? cleanTrackingNumber(body.tracking_number) : existing.tracking_number;
  const carrierInput = body.carrier !== undefined ? body.carrier : existing.carrier;
  const normalized = normalizeCarrier(carrierInput, tn);
  const trackingUrl =
    body.tracking_url !== undefined
      ? buildTrackingUrl(normalized.code, tn, body.tracking_url)
      : buildTrackingUrl(normalized.code, tn, existing.tracking_url);
  const nextItems = body.items !== undefined ? body.items.map((x) => x.trim()).filter(Boolean) : existing.items;

  await c.env.DB.prepare(
    `UPDATE parcels SET
      title = ?,
      merchant = ?,
      order_number = ?,
      carrier = ?,
      carrier_code = ?,
      tracking_number = ?,
      tracking_url = ?,
      status = ?,
      status_detail = ?,
      estimated_delivery = ?,
      items = ?,
      delivery_address = ?,
      pickup_code = ?,
      pickup_location = ?,
      pickup_address = ?,
      pickup_deadline = ?,
      notes = ?,
      archived = ?,
      updated_at = ?
    WHERE id = ?`
  )
    .bind(
      body.title !== undefined ? body.title.trim() || existing.title : existing.title,
      body.merchant !== undefined ? body.merchant : existing.merchant,
      body.order_number !== undefined ? body.order_number : existing.order_number,
      normalized.name,
      normalized.code,
      tn,
      trackingUrl,
      body.status || existing.status,
      body.status_detail !== undefined ? body.status_detail : existing.status_detail,
      body.estimated_delivery !== undefined ? body.estimated_delivery : existing.estimated_delivery,
      nextItems.length > 0 ? JSON.stringify(nextItems) : null,
      body.delivery_address !== undefined ? body.delivery_address : existing.delivery_address,
      body.pickup_code !== undefined ? body.pickup_code : existing.pickup_code,
      body.pickup_location !== undefined ? body.pickup_location : existing.pickup_location,
      body.pickup_address !== undefined ? body.pickup_address : existing.pickup_address,
      body.pickup_deadline !== undefined ? body.pickup_deadline : existing.pickup_deadline,
      body.notes !== undefined ? body.notes : existing.notes,
      body.archived !== undefined ? (body.archived ? 1 : 0) : existing.archived,
      nowIso(),
      id
    )
    .run();

  return c.json({ parcel: await getParcelWithEvents(c.env.DB, id) });
});

app.delete('/api/parcels/:id', async (c) => {
  const id = c.req.param('id');
  await c.env.DB.prepare(`DELETE FROM parcels WHERE id = ?`).bind(id).run();
  return c.json({ ok: true });
});

app.post('/api/parcels/:id/sync', async (c) => {
  const id = c.req.param('id');
  const parcel = await getParcelWithEvents(c.env.DB, id);
  if (!parcel) return c.json({ error: 'Colis introuvable' }, 404);
  const sync = await syncParcelWithCarrierApi(c.env, parcel);
  return c.json({ parcel: await getParcelWithEvents(c.env.DB, id), sync });
});

app.get('/api/quotas', async (c) => {
  const quotas = await getProvidersQuotaStatus(c.env);
  return c.json({ quotas });
});

app.get('/api/messages', async (c) => {
  const messages = await listRecentMessages(c.env.DB, 60);
  return c.json({ messages });
});

// Fallback to static assets (SPA)
app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Not found', 404);
});

// Cron Trigger
async function runScheduledSync(env: WorkerEnv) {
  const parcels = await listParcels(env.DB, false);
  const nowMs = Date.now();

  for (const p of parcels) {
    if (p.status === 'delivered') {
      const updatedMs = Date.parse(p.updated_at);
      if (!Number.isNaN(updatedMs) && nowMs - updatedMs > 7 * 24 * 60 * 60 * 1000) {
        await env.DB.prepare(`UPDATE parcels SET archived = 1 WHERE id = ?`).bind(p.id).run();
      }
      continue;
    }

    if (!p.tracking_number) continue;

    const lastSyncMs = p.tracker_last_sync_at ? Date.parse(p.tracker_last_sync_at) : 0;
    const minIntervalMs = p.tracker_provider === 'laposte' || p.tracker_provider === 'none' ? 25 * 60 * 1000 : 3 * 60 * 60 * 1000;
    if (nowMs - lastSyncMs >= minIntervalMs) {
      await syncParcelWithCarrierApi(env, p).catch(() => {});
    }
  }
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledSync(env));
  },
};
