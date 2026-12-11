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

const app = new Hono<{ Bindings: WorkerEnv }>();

async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function computeSessionToken(password: string): Promise<string> {
  return sha256Hex(`colis-tracker-session::${password}`);
}

async function isDashboardAuthenticated(c: { env: WorkerEnv; req: { header: (name: string) => string | undefined } }, cookieVal?: string): Promise<boolean> {
  const appPassword = c.env.APP_PASSWORD?.trim();
  if (!appPassword) return true; // Local dev without password
  const expected = await computeSessionToken(appPassword);
  if (cookieVal && cookieVal === expected) return true;
  const auth = c.req.header('Authorization') || '';
  if (auth === `Bearer ${appPassword}` || auth === `Bearer ${expected}`) return true;
  return false;
}

function isIngestAuthorized(env: WorkerEnv, authHeader?: string, queryToken?: string): boolean {
  const secret = env.INGEST_SECRET?.trim();
  if (!secret) return true; // Local dev convenience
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
  const passwordRequired = Boolean(c.env.APP_PASSWORD?.trim());
  const authenticated = await isDashboardAuthenticated(c, getCookie(c, 'colis_session'));
  return c.json({
    passwordRequired,
    authenticated,
    geminiConfigured: Boolean(c.env.GEMINI_API_KEY),
    ingestSecretConfigured: Boolean(c.env.INGEST_SECRET),
  });
});

app.post('/api/auth/login', async (c) => {
  const appPassword = c.env.APP_PASSWORD?.trim();
  if (!appPassword) {
    return c.json({ ok: true });
  }
  const body = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (!body.password || body.password !== appPassword) {
    return c.json({ error: 'Mot de passe incorrect' }, 401);
  }
  const token = await computeSessionToken(appPassword);
  setCookie(c, 'colis_session', token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: c.req.url.startsWith('https://'),
    path: '/',
    maxAge: 60 * 60 * 24 * 30, // 30 jours
  });
  return c.json({ ok: true });
});

app.post('/api/auth/logout', (c) => {
  deleteCookie(c, 'colis_session', { path: '/' });
  return c.json({ ok: true });
});

// Core ingestion handler (shared by /api/ingest/email, /api/ingest/sms, and dashboard simulator)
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

    const { parcel, created } = await upsertParcel(env.DB, {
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

    // Trigger carrier API router if tracking number exists (respects free quotas automatically)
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

// Dashboard-authenticated middleware for management endpoints
app.use('/api/parcels/*', async (c, next) => {
  if (!(await isDashboardAuthenticated(c, getCookie(c, 'colis_session')))) {
    return c.json({ error: 'Authentification requise' }, 401);
  }
  await next();
});
app.use('/api/parcels', async (c, next) => {
  if (!(await isDashboardAuthenticated(c, getCookie(c, 'colis_session')))) {
    return c.json({ error: 'Authentification requise' }, 401);
  }
  await next();
});
app.use('/api/quotas', async (c, next) => {
  if (!(await isDashboardAuthenticated(c, getCookie(c, 'colis_session')))) {
    return c.json({ error: 'Authentification requise' }, 401);
  }
  await next();
});
app.use('/api/messages', async (c, next) => {
  if (!(await isDashboardAuthenticated(c, getCookie(c, 'colis_session')))) {
    return c.json({ error: 'Authentification requise' }, 401);
  }
  await next();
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
  const existing = await c.env.DB.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(id).first<Parcel>();
  if (!existing) return c.json({ error: 'Colis introuvable' }, 404);

  const body = (await c.req.json()) as Partial<Parcel>;
  const tn = body.tracking_number !== undefined ? cleanTrackingNumber(body.tracking_number) : existing.tracking_number;
  const carrierInput = body.carrier !== undefined ? body.carrier : existing.carrier;
  const normalized = normalizeCarrier(carrierInput, tn);
  const trackingUrl =
    body.tracking_url !== undefined
      ? buildTrackingUrl(normalized.code, tn, body.tracking_url)
      : buildTrackingUrl(normalized.code, tn, existing.tracking_url);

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
  const parcel = await c.env.DB.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(id).first<Parcel>();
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

// Cron Trigger: poll active La Poste parcels & stale 17TRACK/Ship24 parcels + auto-archive old delivered parcels
async function runScheduledSync(env: WorkerEnv) {
  const parcels = await listParcels(env.DB, false);
  const nowMs = Date.now();

  for (const p of parcels) {
    // Auto-archive delivered parcels older than 7 days
    if (p.status === 'delivered') {
      const updatedMs = Date.parse(p.updated_at);
      if (!Number.isNaN(updatedMs) && nowMs - updatedMs > 7 * 24 * 60 * 60 * 1000) {
        await env.DB.prepare(`UPDATE parcels SET archived = 1 WHERE id = ?`).bind(p.id).run();
      }
      continue;
    }

    if (!p.tracking_number) continue;

    // Poll La Poste every cron run (30 min), poll 17TRACK/Ship24 at most every 3 hours (backup to webhooks)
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
