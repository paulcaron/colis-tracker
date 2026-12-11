import type { IngestedMessage, IngestPayload, Parcel, ProviderQuotaInfo } from '../shared/types';

export interface AuthStatus {
  authRequired: boolean;
  passwordRequired: boolean;
  googleClientId: string | null;
  authenticated: boolean;
  userEmail: string | null;
  geminiConfigured: boolean;
  ingestSecretConfigured: boolean;
  pushConfigured: boolean;
  vapidPublicKey: string | null;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Erreur HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  getAuthStatus: () => request<AuthStatus>('/api/auth/status'),
  googleLogin: (credential: string) =>
    request<{ ok: boolean; email: string }>('/api/auth/google', {
      method: 'POST',
      body: JSON.stringify({ credential }),
    }),
  login: (password: string) => request<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  getPushStatus: () =>
    request<{ configured: boolean; vapidPublicKey: string | null; subscriptionsCount: number }>('/api/push/status'),
  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    request<{ ok: boolean }>('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub) }),
  unsubscribePush: (endpoint: string) =>
    request<{ ok: boolean }>('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }),
  testPush: () => request<{ ok: boolean; sent: number; failed: number; removed: number }>('/api/push/test', { method: 'POST' }),

  listParcels: (includeArchived = false) =>
    request<{ parcels: Parcel[] }>(`/api/parcels${includeArchived ? '?includeArchived=1' : ''}`),
  getParcel: (id: string) => request<{ parcel: Parcel }>(`/api/parcels/${encodeURIComponent(id)}`),
  createParcel: (payload: Partial<Parcel>) =>
    request<{ parcel: Parcel; sync: { synced: boolean; provider: string; reason: string } }>('/api/parcels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateParcel: (id: string, payload: Partial<Parcel>) =>
    request<{ parcel: Parcel }>(`/api/parcels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteParcel: (id: string) => request<{ ok: boolean }>(`/api/parcels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  syncParcel: (id: string) =>
    request<{ parcel: Parcel; sync: { synced: boolean; provider: string; reason: string } }>(`/api/parcels/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
    }),

  getQuotas: () => request<{ quotas: ProviderQuotaInfo[] }>('/api/quotas'),
  listMessages: () => request<{ messages: IngestedMessage[] }>('/api/messages'),

  ingestTest: (payload: IngestPayload) =>
    request<{ status: string; reason?: string; parcel?: Parcel; sync?: { synced: boolean; provider: string; reason: string } }>(
      payload.source === 'sms' ? '/api/ingest/sms' : '/api/ingest/email',
      { method: 'POST', body: JSON.stringify(payload) }
    ),
};
