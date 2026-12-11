-- ColisTrack D1 Schema (SQLite)

CREATE TABLE IF NOT EXISTS parcels (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  merchant TEXT,
  order_number TEXT,
  carrier TEXT,
  carrier_code TEXT,
  tracking_number TEXT,
  tracking_url TEXT,
  status TEXT NOT NULL DEFAULT 'ordered',
  -- ordered | shipped | in_transit | out_for_delivery | ready_for_pickup | delivered | exception
  status_detail TEXT,
  estimated_delivery TEXT,
  items TEXT,
  -- JSON array of item strings
  delivery_address TEXT,
  pickup_code TEXT,
  pickup_location TEXT,
  pickup_address TEXT,
  pickup_deadline TEXT,
  tracker_provider TEXT NOT NULL DEFAULT 'none',
  -- none | laposte | 17track | ship24
  tracker_external_id TEXT,
  tracker_last_sync_at TEXT,
  notes TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_parcels_tracking_number ON parcels(tracking_number);
CREATE INDEX IF NOT EXISTS idx_parcels_status_archived ON parcels(archived, status, updated_at);

CREATE TABLE IF NOT EXISTS parcel_events (
  id TEXT PRIMARY KEY,
  parcel_id TEXT NOT NULL,
  source TEXT NOT NULL,
  -- email | sms | laposte | 17track | ship24 | manual
  source_ref TEXT,
  event_time TEXT NOT NULL,
  status TEXT,
  location TEXT,
  title TEXT NOT NULL,
  details TEXT,
  raw_snippet TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (parcel_id) REFERENCES parcels(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_events_parcel_time ON parcel_events(parcel_id, event_time DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_source_ref ON parcel_events(parcel_id, source, source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS ingested_messages (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  -- email | sms
  external_id TEXT NOT NULL UNIQUE,
  sender TEXT,
  subject TEXT,
  body_preview TEXT,
  received_at TEXT NOT NULL,
  classification TEXT NOT NULL,
  -- parcel | ignored | error
  ignore_reason TEXT,
  matched_parcel_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ingested_received ON ingested_messages(received_at DESC);

CREATE TABLE IF NOT EXISTS provider_quotas (
  provider TEXT NOT NULL,
  month_key TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  monthly_limit INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, month_key)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
