import type { EventSource, IngestedMessage, Parcel, ParcelEvent, ParcelStatus, TrackerProvider } from '../shared/types';
import { STATUS_RANK } from '../shared/types';
import { buildTrackingUrl, cleanTrackingNumber, normalizeCarrier } from './carriers';

interface RawParcelRow extends Omit<Parcel, 'items'> {
  items: string | null;
}

function hydrateParcel(row: RawParcelRow): Parcel {
  let parsedItems: string[] = [];
  if (row.items) {
    try {
      const val = JSON.parse(row.items);
      if (Array.isArray(val)) {
        parsedItems = val.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      parsedItems = [];
    }
  }
  return {
    ...row,
    items: parsedItems,
  };
}

function mergeItems(existing: string[], incoming?: string[] | null): string[] {
  if (!incoming || incoming.length === 0) return existing;
  const cleaned = incoming.map((x) => x.trim()).filter(Boolean);
  if (cleaned.length === 0) return existing;
  if (existing.length === 0) return cleaned;
  const seen = new Set(existing.map((s) => s.toLowerCase()));
  const merged = [...existing];
  for (const item of cleaned) {
    if (!seen.has(item.toLowerCase())) {
      seen.add(item.toLowerCase());
      merged.push(item);
    }
  }
  return merged;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function currentMonthKey(): string {
  return new Date().toISOString().slice(0, 7); // YYYY-MM
}

export function generateId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export async function listParcels(db: D1Database, includeArchived = false): Promise<Parcel[]> {
  const query = includeArchived
    ? `SELECT * FROM parcels ORDER BY archived ASC, updated_at DESC`
    : `SELECT * FROM parcels WHERE archived = 0 ORDER BY updated_at DESC`;
  const { results } = await db.prepare(query).all<RawParcelRow>();
  const parcels = (results || []).map(hydrateParcel);

  if (parcels.length === 0) return [];

  const eventsRes = await db
    .prepare(
      `SELECT pe.* FROM parcel_events pe
       INNER JOIN (
         SELECT parcel_id, MAX(event_time) AS max_time
         FROM parcel_events
         GROUP BY parcel_id
       ) latest ON pe.parcel_id = latest.parcel_id AND pe.event_time = latest.max_time`
    )
    .all<ParcelEvent>();

  const latestMap = new Map<string, ParcelEvent>();
  for (const ev of eventsRes.results || []) {
    if (!latestMap.has(ev.parcel_id)) {
      latestMap.set(ev.parcel_id, ev);
    }
  }

  return parcels.map((p) => ({
    ...p,
    latest_event: latestMap.get(p.id) || null,
  }));
}

export async function getParcelWithEvents(db: D1Database, id: string): Promise<Parcel | null> {
  const raw = await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(id).first<RawParcelRow>();
  if (!raw) return null;
  const parcel = hydrateParcel(raw);

  const { results } = await db
    .prepare(`SELECT * FROM parcel_events WHERE parcel_id = ? ORDER BY event_time DESC, created_at DESC`)
    .bind(id)
    .all<ParcelEvent>();

  return {
    ...parcel,
    events: results || [],
    latest_event: results && results.length > 0 ? results[0] : null,
  };
}

export async function findExistingParcel(
  db: D1Database,
  opts: { id?: string | null; trackingNumber?: string | null; orderNumber?: string | null; merchant?: string | null }
): Promise<Parcel | null> {
  if (opts.id) {
    const byId = await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(opts.id).first<RawParcelRow>();
    if (byId) return hydrateParcel(byId);
  }

  const tn = cleanTrackingNumber(opts.trackingNumber);
  if (tn) {
    const byTn = await db
      .prepare(`SELECT * FROM parcels WHERE UPPER(REPLACE(REPLACE(tracking_number, ' ', ''), '-', '')) = ? ORDER BY updated_at DESC LIMIT 1`)
      .bind(tn)
      .first<RawParcelRow>();
    if (byTn) return hydrateParcel(byTn);
  }

  if (opts.orderNumber && opts.orderNumber.trim().length >= 4) {
    const byOrder = await db
      .prepare(`SELECT * FROM parcels WHERE LOWER(order_number) = LOWER(?) AND archived = 0 ORDER BY updated_at DESC LIMIT 1`)
      .bind(opts.orderNumber.trim())
      .first<RawParcelRow>();
    if (byOrder) return hydrateParcel(byOrder);
  }

  return null;
}

export function shouldAdvanceStatus(current: ParcelStatus, incoming: ParcelStatus): boolean {
  if (current === incoming) return true;
  if (incoming === 'exception' || incoming === 'ready_for_pickup' || incoming === 'delivered') return true;
  return STATUS_RANK[incoming] >= STATUS_RANK[current];
}

export interface UpsertParcelInput {
  matchedParcelId?: string | null;
  title?: string | null;
  merchant?: string | null;
  order_number?: string | null;
  carrier?: string | null;
  tracking_number?: string | null;
  tracking_url?: string | null;
  status?: ParcelStatus | null;
  status_detail?: string | null;
  estimated_delivery?: string | null;
  items?: string[] | null;
  delivery_address?: string | null;
  pickup_code?: string | null;
  pickup_location?: string | null;
  pickup_address?: string | null;
  pickup_deadline?: string | null;
  notes?: string | null;
}

export async function upsertParcel(
  db: D1Database,
  input: UpsertParcelInput
): Promise<{ parcel: Parcel; created: boolean; previousStatus: ParcelStatus | null }> {
  const existing = await findExistingParcel(db, {
    id: input.matchedParcelId,
    trackingNumber: input.tracking_number,
    orderNumber: input.order_number,
    merchant: input.merchant,
  });

  const now = nowIso();
  const tn = cleanTrackingNumber(input.tracking_number) || existing?.tracking_number || null;
  const normalized = normalizeCarrier(input.carrier || existing?.carrier, tn);
  const trackingUrl = buildTrackingUrl(normalized.code, tn, input.tracking_url || existing?.tracking_url);

  if (existing) {
    const incomingStatus = input.status || existing.status;
    const nextStatus = shouldAdvanceStatus(existing.status, incomingStatus) ? incomingStatus : existing.status;
    const nextTitle =
      input.title && input.title.trim().length > 2 && (existing.title.startsWith('Colis ') || existing.title === 'Commande')
        ? input.title.trim()
        : existing.title;
    const nextItems = mergeItems(existing.items, input.items);

    await db
      .prepare(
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
          archived = CASE WHEN ? IN ('ready_for_pickup', 'out_for_delivery', 'in_transit', 'exception') THEN 0 ELSE archived END,
          updated_at = ?
        WHERE id = ?`
      )
      .bind(
        nextTitle,
        input.merchant?.trim() || existing.merchant,
        input.order_number?.trim() || existing.order_number,
        normalized.name || existing.carrier,
        normalized.code || existing.carrier_code,
        tn,
        trackingUrl,
        nextStatus,
        input.status_detail?.trim() || existing.status_detail,
        input.estimated_delivery?.trim() || existing.estimated_delivery,
        nextItems.length > 0 ? JSON.stringify(nextItems) : null,
        input.delivery_address?.trim() || existing.delivery_address,
        input.pickup_code?.trim() || existing.pickup_code,
        input.pickup_location?.trim() || existing.pickup_location,
        input.pickup_address?.trim() || existing.pickup_address,
        input.pickup_deadline?.trim() || existing.pickup_deadline,
        input.notes !== undefined ? input.notes : existing.notes,
        nextStatus,
        now,
        existing.id
      )
      .run();

    const updatedRaw = (await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(existing.id).first<RawParcelRow>())!;
    return { parcel: hydrateParcel(updatedRaw), created: false, previousStatus: existing.status };
  }

  const id = generateId('pcl');
  const title =
    input.title?.trim() ||
    (input.merchant?.trim() ? `Colis ${input.merchant.trim()}` : normalized.name ? `Colis ${normalized.name}` : 'Nouveau colis');
  const status: ParcelStatus = input.status || (tn ? 'shipped' : 'ordered');
  const items = mergeItems([], input.items);

  await db
    .prepare(
      `INSERT INTO parcels (
        id, title, merchant, order_number, carrier, carrier_code,
        tracking_number, tracking_url, status, status_detail,
        estimated_delivery, items, delivery_address, pickup_code, pickup_location, pickup_address,
        pickup_deadline, tracker_provider, tracker_external_id,
        tracker_last_sync_at, notes, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', NULL, NULL, ?, 0, ?, ?)`
    )
    .bind(
      id,
      title,
      input.merchant?.trim() || null,
      input.order_number?.trim() || null,
      normalized.name,
      normalized.code,
      tn,
      trackingUrl,
      status,
      input.status_detail?.trim() || null,
      input.estimated_delivery?.trim() || null,
      items.length > 0 ? JSON.stringify(items) : null,
      input.delivery_address?.trim() || null,
      input.pickup_code?.trim() || null,
      input.pickup_location?.trim() || null,
      input.pickup_address?.trim() || null,
      input.pickup_deadline?.trim() || null,
      input.notes?.trim() || null,
      now,
      now
    )
    .run();

  const createdRaw = (await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(id).first<RawParcelRow>())!;
  return { parcel: hydrateParcel(createdRaw), created: true, previousStatus: null };
}

export async function addParcelEvent(
  db: D1Database,
  ev: {
    parcel_id: string;
    source: EventSource;
    source_ref?: string | null;
    event_time?: string;
    status?: ParcelStatus | null;
    location?: string | null;
    title: string;
    details?: string | null;
    raw_snippet?: string | null;
  }
): Promise<void> {
  const id = generateId('evt');
  const now = nowIso();
  const eventTime = ev.event_time || now;

  await db
    .prepare(
      `INSERT OR IGNORE INTO parcel_events (
        id, parcel_id, source, source_ref, event_time, status, location, title, details, raw_snippet, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      ev.parcel_id,
      ev.source,
      ev.source_ref || null,
      eventTime,
      ev.status || null,
      ev.location || null,
      ev.title.slice(0, 240),
      ev.details ? ev.details.slice(0, 800) : null,
      ev.raw_snippet ? ev.raw_snippet.slice(0, 500) : null,
      now
    )
    .run();
}

export async function updateParcelTrackerMeta(
  db: D1Database,
  parcelId: string,
  provider: TrackerProvider,
  externalId: string | null,
  status?: ParcelStatus,
  statusDetail?: string | null,
  estimatedDelivery?: string | null
): Promise<{ previousStatus: ParcelStatus; parcel: Parcel } | null> {
  const now = nowIso();
  const currentRaw = await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(parcelId).first<RawParcelRow>();
  if (!currentRaw) return null;
  const current = hydrateParcel(currentRaw);

  const nextStatus = status && shouldAdvanceStatus(current.status, status) ? status : current.status;
  await db
    .prepare(
      `UPDATE parcels SET
        tracker_provider = ?,
        tracker_external_id = COALESCE(?, tracker_external_id),
        tracker_last_sync_at = ?,
        status = ?,
        status_detail = COALESCE(?, status_detail),
        estimated_delivery = COALESCE(?, estimated_delivery),
        updated_at = ?
      WHERE id = ?`
    )
    .bind(provider, externalId, now, nextStatus, statusDetail || null, estimatedDelivery || null, now, parcelId)
    .run();

  const updatedRaw = (await db.prepare(`SELECT * FROM parcels WHERE id = ?`).bind(parcelId).first<RawParcelRow>())!;
  return { previousStatus: current.status, parcel: hydrateParcel(updatedRaw) };
}

export async function getIngestedByExternalId(db: D1Database, externalId: string): Promise<IngestedMessage | null> {
  return db.prepare(`SELECT * FROM ingested_messages WHERE external_id = ?`).bind(externalId).first<IngestedMessage>();
}

export async function logIngestedMessage(
  db: D1Database,
  msg: {
    source: 'email' | 'sms';
    external_id: string;
    sender?: string | null;
    subject?: string | null;
    body_preview?: string | null;
    received_at: string;
    classification: 'parcel' | 'ignored' | 'error';
    ignore_reason?: string | null;
    matched_parcel_id?: string | null;
  }
): Promise<void> {
  const id = generateId('msg');
  await db
    .prepare(
      `INSERT OR REPLACE INTO ingested_messages (
        id, source, external_id, sender, subject, body_preview, received_at, classification, ignore_reason, matched_parcel_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      msg.source,
      msg.external_id,
      msg.sender || null,
      msg.subject || null,
      msg.body_preview ? msg.body_preview.slice(0, 300) : null,
      msg.received_at,
      msg.classification,
      msg.ignore_reason || null,
      msg.matched_parcel_id || null,
      nowIso()
    )
    .run();
}

export async function listRecentMessages(db: D1Database, limit = 50): Promise<IngestedMessage[]> {
  const { results } = await db
    .prepare(`SELECT * FROM ingested_messages ORDER BY received_at DESC, created_at DESC LIMIT ?`)
    .bind(limit)
    .all<IngestedMessage>();
  return results || [];
}

export async function getQuotaUsed(db: D1Database, provider: string, monthKey = currentMonthKey()): Promise<number> {
  const row = await db
    .prepare(`SELECT used_count FROM provider_quotas WHERE provider = ? AND month_key = ?`)
    .bind(provider, monthKey)
    .first<{ used_count: number }>();
  return row?.used_count || 0;
}

export async function incrementQuota(db: D1Database, provider: string, monthlyLimit: number, monthKey = currentMonthKey()): Promise<number> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO provider_quotas (provider, month_key, used_count, monthly_limit, updated_at)
       VALUES (?, ?, 1, ?, ?)
       ON CONFLICT(provider, month_key) DO UPDATE SET
         used_count = used_count + 1,
         monthly_limit = excluded.monthly_limit,
         updated_at = excluded.updated_at`
    )
    .bind(provider, monthKey, monthlyLimit, now)
    .run();
  return getQuotaUsed(db, provider, monthKey);
}
