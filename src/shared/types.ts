export type ParcelStatus =
  | 'ordered'
  | 'shipped'
  | 'in_transit'
  | 'out_for_delivery'
  | 'ready_for_pickup'
  | 'delivered'
  | 'exception';

export type TrackerProvider = 'none' | 'laposte' | '17track' | 'ship24';

export type EventSource = 'email' | 'sms' | 'laposte' | '17track' | 'ship24' | 'manual';

export interface Parcel {
  id: string;
  title: string;
  merchant: string | null;
  order_number: string | null;
  carrier: string | null;
  carrier_code: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  status: ParcelStatus;
  status_detail: string | null;
  estimated_delivery: string | null;
  items: string[];
  delivery_address: string | null;
  pickup_code: string | null;
  pickup_location: string | null;
  pickup_address: string | null;
  pickup_deadline: string | null;
  tracker_provider: TrackerProvider;
  tracker_external_id: string | null;
  tracker_last_sync_at: string | null;
  notes: string | null;
  archived: number;
  created_at: string;
  updated_at: string;
  latest_event?: ParcelEvent | null;
  events?: ParcelEvent[];
}

export interface ParcelEvent {
  id: string;
  parcel_id: string;
  source: EventSource;
  source_ref: string | null;
  event_time: string;
  status: ParcelStatus | null;
  location: string | null;
  title: string;
  details: string | null;
  raw_snippet: string | null;
  created_at: string;
}

export interface IngestedMessage {
  id: string;
  source: 'email' | 'sms';
  external_id: string;
  sender: string | null;
  subject: string | null;
  body_preview: string | null;
  received_at: string;
  classification: 'parcel' | 'ignored' | 'error';
  ignore_reason: string | null;
  matched_parcel_id: string | null;
  created_at: string;
}

export interface ProviderQuotaInfo {
  provider: 'laposte' | '17track' | 'ship24';
  label: string;
  configured: boolean;
  month_key: string;
  used_count: number;
  monthly_limit: number; // 0 = illimité
  description: string;
}

export interface IngestPayload {
  source: 'email' | 'sms';
  external_id?: string;
  sender?: string;
  subject?: string;
  body: string;
  received_at?: string;
  force?: boolean;
}

export const STATUS_RANK: Record<ParcelStatus, number> = {
  ordered: 1,
  shipped: 2,
  in_transit: 3,
  out_for_delivery: 4,
  ready_for_pickup: 5,
  exception: 5,
  delivered: 6,
};
