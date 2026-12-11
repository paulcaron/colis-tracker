import type { Parcel, ParcelStatus, ProviderQuotaInfo } from '../shared/types';
import { cleanTrackingNumber, isAmazonLogistics, isLaPosteGroup } from './carriers';
import {
  addParcelEvent,
  currentMonthKey,
  findExistingParcel,
  getQuotaUsed,
  incrementQuota,
  updateParcelTrackerMeta,
} from './db';
import { notifyIfImportantStatusChange } from './webpush';

export interface WorkerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  APP_PASSWORD?: string;
  SESSION_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  ALLOWED_EMAIL?: string;
  INGEST_SECRET?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  LAPOSTE_API_KEY?: string;
  SEVENTEENTRACK_API_KEY?: string;
  SHIP24_API_KEY?: string;
  SHIP24_WEBHOOK_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_JWK?: string;
  NTFY_TOPIC?: string;
  LAPOSTE_MONTHLY_LIMIT?: string;
  SEVENTEENTRACK_MONTHLY_LIMIT?: string;
  SHIP24_MONTHLY_LIMIT?: string;
}

export interface SyncResult {
  synced: boolean;
  provider: string;
  reason: string;
  eventsAdded: number;
  status?: ParcelStatus;
}

export async function getProvidersQuotaStatus(env: WorkerEnv): Promise<ProviderQuotaInfo[]> {
  const monthKey = currentMonthKey();
  const [lpUsed, t17Used, s24Used] = await Promise.all([
    getQuotaUsed(env.DB, 'laposte', monthKey),
    getQuotaUsed(env.DB, '17track', monthKey),
    getQuotaUsed(env.DB, 'ship24', monthKey),
  ]);

  const lpLimit = parseInt(env.LAPOSTE_MONTHLY_LIMIT || '0', 10) || 0;
  const t17Limit = parseInt(env.SEVENTEENTRACK_MONTHLY_LIMIT || '100', 10) || 100;
  const s24Limit = parseInt(env.SHIP24_MONTHLY_LIMIT || '10', 10) || 10;

  return [
    {
      provider: 'laposte',
      label: 'La Poste / Colissimo / Chronopost',
      configured: Boolean(env.LAPOSTE_API_KEY),
      month_key: monthKey,
      used_count: lpUsed,
      monthly_limit: lpLimit,
      description: 'API officielle Okapi Suivi v2 (compte La Poste Pro requis — sinon géré par 17TRACK)',
    },
    {
      provider: '17track',
      label: '17TRACK',
      configured: Boolean(env.SEVENTEENTRACK_API_KEY),
      month_key: monthKey,
      used_count: t17Used,
      monthly_limit: t17Limit,
      description: '100 colis gratuits/mois (Colissimo, Chronopost, Mondial Relay, DPD, DHL, UPS, GLS, Colis Privé...)',
    },
    {
      provider: 'ship24',
      label: 'Ship24 (renfort)',
      configured: Boolean(env.SHIP24_API_KEY),
      month_key: monthKey,
      used_count: s24Used,
      monthly_limit: s24Limit,
      description: '10 colis gratuits/mois en bascule auto si 17TRACK est plein ou ne reconnaît pas le colis',
    },
  ];
}

export async function syncParcelWithCarrierApi(env: WorkerEnv, parcel: Parcel): Promise<SyncResult> {
  if (parcel.archived) {
    return { synced: false, provider: parcel.tracker_provider, reason: 'Colis archivé', eventsAdded: 0 };
  }
  if (parcel.status === 'delivered') {
    return { synced: false, provider: parcel.tracker_provider, reason: 'Déjà livré (quota préservé)', eventsAdded: 0 };
  }
  const tn = cleanTrackingNumber(parcel.tracking_number);
  if (!tn) {
    return { synced: false, provider: 'none', reason: 'Pas de numéro de suivi', eventsAdded: 0 };
  }
  if (isAmazonLogistics(parcel.carrier_code, tn, parcel.merchant)) {
    return { synced: false, provider: 'none', reason: 'Amazon Logistics (suivi par mails/SMS uniquement)', eventsAdded: 0 };
  }

  // 1. If already assigned to a specific provider, refresh using that provider (0 extra registration quota)
  if (parcel.tracker_provider === 'laposte' && env.LAPOSTE_API_KEY) {
    return syncLaPoste(env, parcel, tn);
  }
  if (parcel.tracker_provider === '17track' && env.SEVENTEENTRACK_API_KEY) {
    return fetch17TrackInfo(env, parcel, tn);
  }
  if (parcel.tracker_provider === 'ship24' && env.SHIP24_API_KEY && parcel.tracker_external_id) {
    return fetchShip24Results(env, parcel, parcel.tracker_external_id);
  }

  // 2. Priority 1: La Poste / Colissimo / Chronopost via official La Poste Suivi v2 API (free, 0 aggregator quota!)
  if (isLaPosteGroup(parcel.carrier_code, tn) && env.LAPOSTE_API_KEY) {
    return syncLaPoste(env, parcel, tn);
  }

  // 3. Priority 2: 17TRACK (100 free parcels/month)
  const t17Limit = parseInt(env.SEVENTEENTRACK_MONTHLY_LIMIT || '100', 10) || 100;
  if (env.SEVENTEENTRACK_API_KEY) {
    const used = await getQuotaUsed(env.DB, '17track');
    if (used < t17Limit) {
      const res = await registerAndFetch17Track(env, parcel, tn, t17Limit);
      if (res.synced) return res;
    }
  }

  // 4. Priority 3: Ship24 fallback (10 free parcels/month)
  const s24Limit = parseInt(env.SHIP24_MONTHLY_LIMIT || '10', 10) || 10;
  if (env.SHIP24_API_KEY) {
    const used = await getQuotaUsed(env.DB, 'ship24');
    if (used < s24Limit) {
      return registerAndFetchShip24(env, parcel, tn, s24Limit);
    }
  }

  return {
    synced: false,
    provider: 'none',
    reason: 'Aucune API transporteur configurée ou quotas mensuels atteints (repli mails/SMS actif)',
    eventsAdded: 0,
  };
}

// ==========================================
// Provider 1: La Poste Suivi v2 (Okapi)
// ==========================================

function mapLaPosteCodeToStatus(code: string, label: string, isFinal: boolean): ParcelStatus {
  const c = (code || '').toUpperCase();
  const l = (label || '').toLowerCase();
  if (isFinal || c.startsWith('DI') || l.includes('livré') || l.includes('distribué') || l.includes('retiré')) {
    return 'delivered';
  }
  if (c.startsWith('AG') || l.includes('point de retrait') || l.includes('bureau de poste') || l.includes('locker') || l.includes('à disposition')) {
    return 'ready_for_pickup';
  }
  if (c.startsWith('MD') || l.includes('en cours de livraison') || l.includes('tournée')) {
    return 'out_for_delivery';
  }
  if (c.startsWith('PB') || c.startsWith('ND') || c.startsWith('DO') || l.includes('anomalie') || l.includes('impossible') || l.includes('avis de passage')) {
    return 'exception';
  }
  if (c.startsWith('ET') || c.startsWith('EP') || c.startsWith('RO')) {
    return 'in_transit';
  }
  if (c.startsWith('PC') || c.startsWith('DR')) {
    return 'shipped';
  }
  return 'in_transit';
}

async function syncLaPoste(env: WorkerEnv, parcel: Parcel, trackingNumber: string): Promise<SyncResult> {
  const resp = await fetch(`https://api.laposte.fr/suivi/v2/idships/${encodeURIComponent(trackingNumber)}?lang=fr_FR`, {
    headers: {
      Accept: 'application/json',
      'X-Okapi-Key': env.LAPOSTE_API_KEY!,
    },
  });

  if (!resp.ok) {
    return { synced: false, provider: 'laposte', reason: `La Poste HTTP ${resp.status}`, eventsAdded: 0 };
  }

  const data = (await resp.json()) as {
    shipment?: {
      isFinal?: boolean;
      event?: Array<{ date: string; label: string; code: string }>;
    };
  };

  await incrementQuota(env.DB, 'laposte', parseInt(env.LAPOSTE_MONTHLY_LIMIT || '0', 10) || 0);

  const events = data.shipment?.event || [];
  let latestStatus: ParcelStatus = parcel.status;
  let latestDetail: string | null = null;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const st = mapLaPosteCodeToStatus(ev.code, ev.label, i === 0 && Boolean(data.shipment?.isFinal));
    if (i === 0) {
      latestStatus = st;
      latestDetail = ev.label;
    }
    await addParcelEvent(env.DB, {
      parcel_id: parcel.id,
      source: 'laposte',
      source_ref: `${ev.date}_${ev.code}`,
      event_time: ev.date || new Date().toISOString(),
      status: st,
      title: ev.label,
      details: `Code La Poste : ${ev.code}`,
    });
  }

  const updated = await updateParcelTrackerMeta(env.DB, parcel.id, 'laposte', trackingNumber, latestStatus, latestDetail);
  if (updated) {
    await notifyIfImportantStatusChange(env.DB, env, updated.previousStatus, updated.parcel);
  }
  return {
    synced: true,
    provider: 'laposte',
    reason: `${events.length} événement(s) La Poste synchronisé(s)`,
    eventsAdded: events.length,
    status: latestStatus,
  };
}

// ==========================================
// Provider 2: 17TRACK API v2.2
// ==========================================

function map17TrackStatus(statusStr?: string): ParcelStatus {
  const s = (statusStr || '').toLowerCase();
  if (s === 'delivered') return 'delivered';
  if (s === 'availableforpickup') return 'ready_for_pickup';
  if (s === 'outfordelivery') return 'out_for_delivery';
  if (s === 'deliveryfailure' || s === 'exception' || s === 'expired') return 'exception';
  if (s === 'intransit') return 'in_transit';
  if (s === 'inforeceived') return 'shipped';
  return 'in_transit';
}

const CARRIER_CODE_TO_17TRACK: Record<string, number> = {
  colissimo: 6051,
  laposte: 6051,
  chronopost: 100273,
  shop2shop: 100273,
  mondial_relay: 100304,
  colis_prive: 100027,
  dpd: 100072,
  gls: 101272,
  vinted_go: 101020,
  dhl: 100001,
  ups: 100002,
  fedex: 100003,
  cainiao: 190271,
};

function extractFrenchPostalCode(parcel: Parcel): string | null {
  const candidates = [parcel.delivery_address, parcel.pickup_address, parcel.pickup_location, parcel.notes]
    .filter(Boolean)
    .join(' ');
  const m = candidates.match(/\b((?:0[1-9]|[1-8]\d|9[0-8])\d{3})\b/);
  return m ? m[1] : null;
}

async function registerAndFetch17Track(env: WorkerEnv, parcel: Parcel, trackingNumber: string, limit: number): Promise<SyncResult> {
  const carrier17 = parcel.carrier_code ? CARRIER_CODE_TO_17TRACK[parcel.carrier_code] : undefined;
  const postalCode = extractFrenchPostalCode(parcel);

  const payloadItem: Record<string, unknown> = { number: trackingNumber };
  if (carrier17) {
    payloadItem.carrier = carrier17;
  } else {
    payloadItem.auto_detection = true;
  }
  if (postalCode && (parcel.carrier_code === 'colis_prive' || parcel.carrier_code === 'mondial_relay' || parcel.carrier_code === 'gls')) {
    payloadItem.param = postalCode;
  }

  const regResp = await fetch('https://api.17track.net/track/v2.2/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      '17token': env.SEVENTEENTRACK_API_KEY!,
    },
    body: JSON.stringify([payloadItem]),
  });

  if (!regResp.ok) {
    return { synced: false, provider: '17track', reason: `17TRACK register HTTP ${regResp.status}`, eventsAdded: 0 };
  }

  const regData = (await regResp.json()) as {
    code: number;
    data?: {
      accepted?: Array<{ number: string; carrier?: number }>;
      rejected?: Array<{ number: string; error?: { code: number; message: string } }>;
    };
  };

  const accepted = regData.data?.accepted || [];
  const rejected = regData.data?.rejected || [];
  const alreadyRegistered = rejected.some((r) => r.error?.code === -18019901);

  if (accepted.length === 0 && !alreadyRegistered) {
    const errMsg = rejected[0]?.error?.message || 'Numéro rejeté par 17TRACK';
    return { synced: false, provider: '17track', reason: errMsg, eventsAdded: 0 };
  }

  if (accepted.length > 0) {
    await incrementQuota(env.DB, '17track', limit);
  }
  await updateParcelTrackerMeta(env.DB, parcel.id, '17track', trackingNumber);

  return fetch17TrackInfo(env, { ...parcel, tracker_provider: '17track' }, trackingNumber);
}

async function fetch17TrackInfo(env: WorkerEnv, parcel: Parcel, trackingNumber: string): Promise<SyncResult> {
  const resp = await fetch('https://api.17track.net/track/v2.2/gettrackinfo', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      '17token': env.SEVENTEENTRACK_API_KEY!,
    },
    body: JSON.stringify([{ number: trackingNumber }]),
  });

  if (!resp.ok) {
    return { synced: false, provider: '17track', reason: `17TRACK gettrackinfo HTTP ${resp.status}`, eventsAdded: 0 };
  }

  const json = (await resp.json()) as {
    data?: { accepted?: Array<Record<string, unknown>> };
  };

  const item = json.data?.accepted?.[0];
  if (!item) {
    return { synced: true, provider: '17track', reason: 'Enregistré sur 17TRACK (en attente de données)', eventsAdded: 0 };
  }

  return ingest17TrackItem(env, parcel.id, item);
}

async function ingest17TrackItem(env: WorkerEnv, parcelId: string, item: Record<string, unknown>): Promise<SyncResult> {
  const trackInfo = (item.track_info || {}) as Record<string, unknown>;
  const latestStatusObj = (trackInfo.latest_status || {}) as { status?: string; sub_status_descr?: string };
  const latestEventObj = (trackInfo.latest_event || {}) as { description?: string; location?: string; time_iso?: string };
  const trackingObj = (trackInfo.tracking || {}) as {
    providers?: Array<{
      events?: Array<{ time_iso?: string; description?: string; location?: string; stage?: string }>;
    }>;
  };
  const timeMetrics = (trackInfo.time_metrics || {}) as { estimated_delivery_date?: { from?: string; to?: string } };

  const status = map17TrackStatus(latestStatusObj.status);
  const eta = timeMetrics.estimated_delivery_date?.to || timeMetrics.estimated_delivery_date?.from || null;
  const detail = latestEventObj.description || latestStatusObj.sub_status_descr || null;

  const events = trackingObj.providers?.[0]?.events || [];
  for (const ev of events) {
    await addParcelEvent(env.DB, {
      parcel_id: parcelId,
      source: '17track',
      source_ref: `${ev.time_iso || ''}_${(ev.description || '').slice(0, 40)}`,
      event_time: ev.time_iso || new Date().toISOString(),
      status: ev.stage ? map17TrackStatus(ev.stage) : null,
      location: ev.location || null,
      title: ev.description || 'Mise à jour 17TRACK',
    });
  }

  const updated = await updateParcelTrackerMeta(env.DB, parcelId, '17track', null, status, detail, eta);
  if (updated) {
    await notifyIfImportantStatusChange(env.DB, env, updated.previousStatus, updated.parcel);
  }
  return {
    synced: true,
    provider: '17track',
    reason: `${events.length} événement(s) 17TRACK synchronisé(s)`,
    eventsAdded: events.length,
    status,
  };
}

export async function handle17TrackWebhook(env: WorkerEnv, payload: Record<string, unknown>): Promise<{ updated: boolean }> {
  const data = (payload.data || payload) as Record<string, unknown>;
  const number = typeof data.number === 'string' ? data.number : null;
  if (!number) return { updated: false };

  const parcel = await findExistingParcel(env.DB, { trackingNumber: number });
  if (!parcel) return { updated: false };

  await ingest17TrackItem(env, parcel.id, data);
  return { updated: true };
}

// ==========================================
// Provider 3: Ship24 API (Fallback)
// ==========================================

function mapShip24Status(milestone?: string): ParcelStatus {
  const m = (milestone || '').toLowerCase();
  if (m === 'delivered') return 'delivered';
  if (m === 'available_for_pickup') return 'ready_for_pickup';
  if (m === 'out_for_delivery') return 'out_for_delivery';
  if (m === 'failed_attempt' || m === 'exception') return 'exception';
  if (m === 'in_transit') return 'in_transit';
  if (m === 'info_received') return 'shipped';
  return 'in_transit';
}

async function registerAndFetchShip24(env: WorkerEnv, parcel: Parcel, trackingNumber: string, limit: number): Promise<SyncResult> {
  const resp = await fetch('https://api.ship24.com/public/v1/trackers/track', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.SHIP24_API_KEY!}`,
    },
    body: JSON.stringify({ trackingNumber }),
  });

  if (!resp.ok) {
    return { synced: false, provider: 'ship24', reason: `Ship24 HTTP ${resp.status}`, eventsAdded: 0 };
  }

  const json = (await resp.json()) as { data?: { trackings?: Array<Record<string, unknown>> } };
  const tracking = json.data?.trackings?.[0];
  if (!tracking) {
    return { synced: false, provider: 'ship24', reason: 'Réponse Ship24 vide', eventsAdded: 0 };
  }

  await incrementQuota(env.DB, 'ship24', limit);
  return ingestShip24Tracking(env, parcel.id, tracking);
}

async function fetchShip24Results(env: WorkerEnv, parcel: Parcel, trackerId: string): Promise<SyncResult> {
  const resp = await fetch(`https://api.ship24.com/public/v1/trackers/${encodeURIComponent(trackerId)}/results`, {
    headers: { Authorization: `Bearer ${env.SHIP24_API_KEY!}` },
  });
  if (!resp.ok) {
    return { synced: false, provider: 'ship24', reason: `Ship24 results HTTP ${resp.status}`, eventsAdded: 0 };
  }
  const json = (await resp.json()) as { data?: { trackings?: Array<Record<string, unknown>> } };
  const tracking = json.data?.trackings?.[0];
  if (!tracking) return { synced: false, provider: 'ship24', reason: 'Aucun résultat Ship24', eventsAdded: 0 };
  return ingestShip24Tracking(env, parcel.id, tracking);
}

async function ingestShip24Tracking(env: WorkerEnv, parcelId: string, tracking: Record<string, unknown>): Promise<SyncResult> {
  const tracker = (tracking.tracker || {}) as { trackerId?: string };
  const shipment = (tracking.shipment || {}) as {
    statusMilestone?: string;
    delivery?: { estimatedDeliveryDate?: string };
  };
  const events = (tracking.events || []) as Array<{
    eventId?: string;
    occurrenceDatetime?: string;
    status?: string;
    location?: string;
    statusMilestone?: string;
  }>;

  const status = mapShip24Status(shipment.statusMilestone);
  const eta = shipment.delivery?.estimatedDeliveryDate || null;
  const detail = events[0]?.status || null;

  for (const ev of events) {
    await addParcelEvent(env.DB, {
      parcel_id: parcelId,
      source: 'ship24',
      source_ref: ev.eventId || `${ev.occurrenceDatetime || ''}_${(ev.status || '').slice(0, 40)}`,
      event_time: ev.occurrenceDatetime || new Date().toISOString(),
      status: ev.statusMilestone ? mapShip24Status(ev.statusMilestone) : null,
      location: ev.location || null,
      title: ev.status || 'Mise à jour Ship24',
    });
  }

  const updated = await updateParcelTrackerMeta(env.DB, parcelId, 'ship24', tracker.trackerId || null, status, detail, eta);
  if (updated) {
    await notifyIfImportantStatusChange(env.DB, env, updated.previousStatus, updated.parcel);
  }
  return {
    synced: true,
    provider: 'ship24',
    reason: `${events.length} événement(s) Ship24 synchronisé(s)`,
    eventsAdded: events.length,
    status,
  };
}

export async function handleShip24Webhook(env: WorkerEnv, payload: Record<string, unknown>): Promise<{ updated: number }> {
  const trackings = (payload.trackings || (payload.data as Record<string, unknown> | undefined)?.trackings || []) as Array<
    Record<string, unknown>
  >;
  let updated = 0;

  for (const t of trackings) {
    const tracker = (t.tracker || {}) as { trackingNumber?: string };
    if (!tracker.trackingNumber) continue;
    const parcel = await findExistingParcel(env.DB, { trackingNumber: tracker.trackingNumber });
    if (!parcel) continue;
    await ingestShip24Tracking(env, parcel.id, t);
    updated++;
  }

  return { updated };
}
