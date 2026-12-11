import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FlaskConical,
  Lock,
  LogOut,
  Mail,
  MapPin,
  MessageSquare,
  Package,
  Plus,
  RefreshCw,
  Search,
  ShoppingBag,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import type { IngestedMessage, Parcel, ParcelStatus, ProviderQuotaInfo } from '../shared/types';
import { api, type AuthStatus } from './api';

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (opts: {
            client_id: string;
            callback: (resp: { credential: string }) => void;
            auto_select?: boolean;
          }) => void;
          renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void;
          prompt: () => void;
        };
      };
    };
  }
}

const STATUS_META: Record<ParcelStatus, { label: string; step: number }> = {
  ordered: { label: 'Commandé', step: 1 },
  shipped: { label: 'Expédié', step: 2 },
  in_transit: { label: 'En transit', step: 3 },
  out_for_delivery: { label: 'En livraison', step: 3 },
  ready_for_pickup: { label: 'À retirer', step: 4 },
  exception: { label: 'Anomalie / Retard', step: 3 },
  delivered: { label: 'Livré', step: 4 },
};

const SOURCE_LABELS: Record<string, string> = {
  email: 'Mail',
  sms: 'SMS',
  laposte: 'API La Poste',
  '17track': '17TRACK',
  ship24: 'Ship24',
  manual: 'Manuel',
};

function formatDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export default function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [passwordInput, setPasswordInput] = useState('');
  const [loginError, setLoginError] = useState('');
  const googleBtnRef = useRef<HTMLDivElement | null>(null);

  const [tab, setTab] = useState<'parcels' | 'quotas' | 'simulator'>('parcels');
  const [filter, setFilter] = useState<'active' | 'pickup' | 'archived'>('active');
  const [search, setSearch] = useState('');

  const [parcels, setParcels] = useState<Parcel[]>([]);
  const [quotas, setQuotas] = useState<ProviderQuotaInfo[]>([]);
  const [messages, setMessages] = useState<IngestedMessage[]>([]);
  const [loading, setLoading] = useState(false);

  const [pushSupported, setPushSupported] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  const [selectedParcel, setSelectedParcel] = useState<Parcel | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3400);
  }, []);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        notify(`${label} copié : ${text}`);
      } catch {
        notify(`Impossible de copier ${label}`);
      }
    },
    [notify]
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [pRes, qRes, mRes] = await Promise.all([api.listParcels(true), api.getQuotas(), api.listMessages()]);
      setParcels(pRes.parcels);
      setQuotas(qRes.quotas);
      setMessages(mRes.messages);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur de chargement');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const checkPushState = useCallback(async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setPushSupported(false);
      return;
    }
    setPushSupported(true);
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      const existing = await reg.pushManager.getSubscription();
      setPushSubscribed(Boolean(existing));
    } catch {
      setPushSubscribed(false);
    }
  }, []);

  useEffect(() => {
    api
      .getAuthStatus()
      .then((s) => {
        setAuth(s);
        if (s.authenticated) {
          loadAll();
          checkPushState();
          const urlParcel = new URLSearchParams(window.location.search).get('parcel');
          if (urlParcel) {
            api
              .getParcel(urlParcel)
              .then((res) => setSelectedParcel(res.parcel))
              .catch(() => {});
          }
        }
      })
      .catch(() =>
        setAuth({
          authRequired: false,
          passwordRequired: false,
          googleClientId: null,
          authenticated: true,
          userEmail: null,
          geminiConfigured: false,
          ingestSecretConfigured: false,
          pushConfigured: false,
          vapidPublicKey: null,
        })
      );
  }, [loadAll, checkPushState]);

  // Render Google Identity Services Sign-In button when auth gate is visible
  useEffect(() => {
    if (!auth || !auth.authRequired || auth.authenticated || !auth.googleClientId) return;

    const initGsi = () => {
      if (!window.google?.accounts?.id || !googleBtnRef.current) return;
      window.google.accounts.id.initialize({
        client_id: auth.googleClientId!,
        auto_select: true,
        callback: async (resp) => {
          setLoginError('');
          try {
            await api.googleLogin(resp.credential);
            const next = await api.getAuthStatus();
            setAuth(next);
            loadAll();
            checkPushState();
          } catch (err) {
            setLoginError(err instanceof Error ? err.message : 'Connexion Google refusée');
          }
        },
      });
      googleBtnRef.current.innerHTML = '';
      window.google.accounts.id.renderButton(googleBtnRef.current, {
        theme: 'filled_blue',
        size: 'large',
        shape: 'pill',
        text: 'signin_with',
        locale: 'fr',
        width: 280,
      });
      window.google.accounts.id.prompt();
    };

    if (window.google?.accounts?.id) {
      initGsi();
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = initGsi;
    document.head.appendChild(script);
  }, [auth, loadAll, checkPushState]);

  const handleTogglePush = async () => {
    if (!auth?.vapidPublicKey || !pushSupported) {
      notify('Notifications push non disponibles sur ce navigateur');
      return;
    }
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        await api.unsubscribePush(existing.endpoint);
        await existing.unsubscribe();
        setPushSubscribed(false);
        notify('Alertes push désactivées sur cet appareil');
      } else {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          notify('Permission de notification refusée dans le navigateur');
          return;
        }
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(auth.vapidPublicKey),
        });
        const json = sub.toJSON();
        if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
          throw new Error('Clés push invalides');
        }
        await api.subscribePush({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        });
        setPushSubscribed(true);
        notify('Alertes push activées sur cet appareil !');
        await api.testPush().catch(() => {});
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur Web Push');
    } finally {
      setPushBusy(false);
    }
  };

  const handleTestPush = async () => {
    setPushBusy(true);
    try {
      const res = await api.testPush();
      notify(res.sent > 0 ? `Notification test envoyée (${res.sent} appareil)` : 'Aucun appareil abonné');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur envoi notif');
    } finally {
      setPushBusy(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    try {
      await api.login(passwordInput);
      const s = await api.getAuthStatus();
      setAuth(s);
      setPasswordInput('');
      loadAll();
      checkPushState();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Erreur de connexion');
    }
  };

  const handleLogout = async () => {
    await api.logout();
    const s = await api.getAuthStatus();
    setAuth(s);
  };

  const openDetail = async (id: string) => {
    try {
      const { parcel } = await api.getParcel(id);
      setSelectedParcel(parcel);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur');
    }
  };

  const filteredParcels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return parcels.filter((p) => {
      if (filter === 'archived') {
        if (!p.archived && p.status !== 'delivered') return false;
      } else if (filter === 'pickup') {
        if (p.archived || (p.status !== 'ready_for_pickup' && p.status !== 'exception')) return false;
      } else {
        if (p.archived) return false;
      }

      if (!q) return true;
      return [
        p.title,
        p.merchant,
        p.carrier,
        p.tracking_number,
        p.order_number,
        p.pickup_location,
        p.pickup_code,
        ...(p.items || []),
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [parcels, filter, search]);

  const priorityParcels = useMemo(
    () => filteredParcels.filter((p) => !p.archived && (p.status === 'ready_for_pickup' || p.status === 'exception')),
    [filteredParcels]
  );

  const inProgressParcels = useMemo(
    () =>
      filteredParcels.filter(
        (p) => !p.archived && p.status !== 'ready_for_pickup' && p.status !== 'exception' && p.status !== 'delivered'
      ),
    [filteredParcels]
  );

  const deliveredParcels = useMemo(
    () => filteredParcels.filter((p) => p.archived || p.status === 'delivered'),
    [filteredParcels]
  );

  const stats = useMemo(() => {
    const active = parcels.filter((p) => !p.archived);
    return {
      pickup: active.filter((p) => p.status === 'ready_for_pickup' || p.status === 'exception').length,
      transit: active.filter((p) => ['ordered', 'shipped', 'in_transit', 'out_for_delivery'].includes(p.status)).length,
      delivered: parcels.filter((p) => p.status === 'delivered').length,
    };
  }, [parcels]);

  if (!auth) {
    return (
      <div className="login-shell">
        <div className="login-card">Chargement...</div>
      </div>
    );
  }

  if (auth.authRequired && !auth.authenticated) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="brand-icon" style={{ margin: '0 auto 14px', width: 52, height: 52 }}>
            <Lock size={24} color="#fff" />
          </div>
          <h2 style={{ margin: '0 0 6px' }}>ColisTrack</h2>
          <p style={{ margin: '0 0 14px', color: 'var(--muted)', fontSize: '0.88rem' }}>
            {auth.googleClientId
              ? 'Connecte-toi avec ton compte Google pour accéder à tes colis.'
              : 'Entre ton code d’accès pour voir tes colis.'}
          </p>

          {auth.googleClientId && <div ref={googleBtnRef} className="google-btn-wrap" />}

          {auth.passwordRequired && (
            <form onSubmit={handleLogin} style={{ marginTop: auth.googleClientId ? 14 : 0 }}>
              <div className="form-field" style={{ textAlign: 'left', marginBottom: 12 }}>
                <input
                  type="password"
                  placeholder="Mot de passe / PIN"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn-primary" style={{ width: '100%' }}>
                Se connecter
              </button>
            </form>
          )}

          {loginError && <p style={{ color: '#fda4af', fontSize: '0.84rem', margin: '12px 0 0' }}>{loginError}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Package size={20} color="#fff" />
          </div>
          <div>
            <h1>ColisTrack</h1>
            <p>{auth.userEmail ? auth.userEmail : 'Mails + SMS + Transporteurs'}</p>
          </div>
        </div>
        <div className="topbar-actions">
          {auth.pushConfigured && pushSupported && (
            <button
              className={`btn btn-icon ${pushSubscribed ? 'btn-emerald' : ''}`}
              onClick={handleTogglePush}
              disabled={pushBusy}
              title={pushSubscribed ? 'Alertes push activées (cliquer pour désactiver)' : 'Activer les alertes push'}
            >
              {pushSubscribed ? <Bell size={16} /> : <BellOff size={16} />}
            </button>
          )}
          <button className="btn btn-icon" onClick={loadAll} disabled={loading} title="Actualiser">
            <RefreshCw size={16} />
          </button>
          <button className="btn btn-primary" onClick={() => setShowAddModal(true)}>
            <Plus size={16} /> Ajouter
          </button>
          {auth.authRequired && (
            <button className="btn btn-icon" onClick={handleLogout} title="Déconnexion">
              <LogOut size={16} />
            </button>
          )}
        </div>
      </header>

      {auth.pushConfigured && pushSupported && !pushSubscribed && (
        <div className="push-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Bell size={16} color="#6ee7b7" />
            <span>Active les alertes push pour être prévenu dès qu&apos;un colis arrive ou est prêt à retirer !</span>
          </div>
          <button className="btn btn-emerald btn-sm" onClick={handleTogglePush} disabled={pushBusy}>
            Activer les alertes
          </button>
        </div>
      )}

      {!auth.geminiConfigured && (
        <div className="alert-banner">
          Mode local sans clé <strong>GEMINI_API_KEY</strong> : un analyseur de secours par règles est actif.
        </div>
      )}

      <nav className="tabs">
        <button className={`tab ${tab === 'parcels' ? 'active' : ''}`} onClick={() => setTab('parcels')}>
          <Truck size={15} /> Mes Colis
        </button>
        <button className={`tab ${tab === 'quotas' ? 'active' : ''}`} onClick={() => setTab('quotas')}>
          <Activity size={15} /> Quotas & Flux
        </button>
        <button className={`tab ${tab === 'simulator' ? 'active' : ''}`} onClick={() => setTab('simulator')}>
          <FlaskConical size={15} /> Tester l&apos;IA
        </button>
      </nav>

      {tab === 'parcels' && (
        <>
          <div className="stats-row">
            <div className="stat-card">
              <div className="stat-value" style={{ color: stats.pickup > 0 ? '#fbbf24' : 'var(--text)' }}>
                {stats.pickup}
              </div>
              <div className="stat-label">À retirer / Action</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ color: '#93c5fd' }}>
                {stats.transit}
              </div>
              <div className="stat-label">En cours</div>
            </div>
            <div className="stat-card">
              <div className="stat-value" style={{ color: '#6ee7b7' }}>
                {stats.delivered}
              </div>
              <div className="stat-label">Livrés</div>
            </div>
          </div>

          <div className="toolbar">
            <div className="search-box">
              <Search size={16} />
              <input
                type="search"
                placeholder="Rechercher un colis, article, marchand, numéro..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="filter-pills">
              <button className={`pill ${filter === 'active' ? 'active' : ''}`} onClick={() => setFilter('active')}>
                Actifs
              </button>
              <button className={`pill ${filter === 'pickup' ? 'active' : ''}`} onClick={() => setFilter('pickup')}>
                À retirer ({stats.pickup})
              </button>
              <button className={`pill ${filter === 'archived' ? 'active' : ''}`} onClick={() => setFilter('archived')}>
                Livrés / Archives
              </button>
            </div>
          </div>

          {filteredParcels.length === 0 ? (
            <div className="empty-state">
              <Package size={34} style={{ opacity: 0.5 }} />
              <h3>Aucun colis ici pour l&apos;instant</h3>
              <p style={{ maxWidth: 420, margin: '0 auto 16px', fontSize: '0.88rem' }}>
                Tes prochains mails et SMS apparaîtront ici automatiquement. Tu peux aussi tester dans l&apos;onglet &laquo; Tester l&apos;IA &raquo; ou ajouter un numéro manuellement.
              </p>
              <button className="btn btn-primary" onClick={() => setShowAddModal(true)}>
                <Plus size={16} /> Ajouter un colis
              </button>
            </div>
          ) : (
            <>
              {priorityParcels.length > 0 && (
                <>
                  <div className="section-title priority">
                    <AlertTriangle size={14} /> À retirer / Action requise ({priorityParcels.length})
                  </div>
                  <div className="parcel-list">
                    {priorityParcels.map((p) => (
                      <ParcelCard key={p.id} parcel={p} onOpen={openDetail} onCopy={copyText} />
                    ))}
                  </div>
                </>
              )}

              {inProgressParcels.length > 0 && (
                <>
                  <div className="section-title">
                    <Truck size={14} /> En cours ({inProgressParcels.length})
                  </div>
                  <div className="parcel-list">
                    {inProgressParcels.map((p) => (
                      <ParcelCard key={p.id} parcel={p} onOpen={openDetail} onCopy={copyText} />
                    ))}
                  </div>
                </>
              )}

              {deliveredParcels.length > 0 && (
                <>
                  <div className="section-title">
                    <CheckCircle2 size={14} /> Livrés & Archives ({deliveredParcels.length})
                  </div>
                  <div className="parcel-list">
                    {deliveredParcels.map((p) => (
                      <ParcelCard key={p.id} parcel={p} onOpen={openDetail} onCopy={copyText} />
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}

      {tab === 'quotas' && (
        <QuotasAndLogsView
          quotas={quotas}
          messages={messages}
          pushSubscribed={pushSubscribed}
          pushSupported={pushSupported && auth.pushConfigured}
          pushBusy={pushBusy}
          onTogglePush={handleTogglePush}
          onTestPush={handleTestPush}
        />
      )}

      {tab === 'simulator' && (
        <SimulatorView
          onResult={async (res) => {
            if (res.status === 'created' || res.status === 'updated') {
              notify(`Colis ${res.status === 'created' ? 'créé' : 'mis à jour'} !`);
              await loadAll();
            } else {
              notify(`Message ignoré : ${res.reason || res.status}`);
              await loadAll();
            }
          }}
        />
      )}

      {showAddModal && (
        <AddParcelModal
          onClose={() => setShowAddModal(false)}
          onCreated={async () => {
            setShowAddModal(false);
            notify('Colis ajouté');
            await loadAll();
          }}
        />
      )}

      {selectedParcel && (
        <ParcelDetailModal
          parcel={selectedParcel}
          onClose={() => setSelectedParcel(null)}
          onCopy={copyText}
          onUpdated={async (updated) => {
            setSelectedParcel(updated);
            await loadAll();
          }}
          onDeleted={async () => {
            setSelectedParcel(null);
            notify('Colis supprimé');
            await loadAll();
          }}
          notify={notify}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function ParcelCard({
  parcel,
  onOpen,
  onCopy,
}: {
  parcel: Parcel;
  onOpen: (id: string) => void;
  onCopy: (text: string, label: string) => void;
}) {
  const meta = STATUS_META[parcel.status] || STATUS_META.in_transit;
  const isPickup = parcel.status === 'ready_for_pickup';
  const isException = parcel.status === 'exception';
  const mapsUrl =
    parcel.pickup_address || parcel.pickup_location
      ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
          [parcel.pickup_location, parcel.pickup_address].filter(Boolean).join(' ')
        )}`
      : null;

  const items = parcel.items || [];

  return (
    <article
      className={`parcel-card ${isPickup ? 'pickup' : ''} ${isException ? 'exception' : ''}`}
      onClick={() => onOpen(parcel.id)}
    >
      <div className="parcel-header">
        <div>
          <h3 className="parcel-title">{parcel.title}</h3>
          <div className="parcel-meta">
            {parcel.merchant && <span>{parcel.merchant}</span>}
            {parcel.merchant && parcel.carrier && <span>•</span>}
            {parcel.carrier && <span>{parcel.carrier}</span>}
            {parcel.estimated_delivery && (
              <>
                <span>•</span>
                <span style={{ color: '#93c5fd', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Clock size={12} /> {parcel.estimated_delivery}
                </span>
              </>
            )}
          </div>
        </div>
        <span className={`badge badge-${parcel.status}`}>{meta.label}</span>
      </div>

      {items.length > 0 && (
        <div className="items-chips">
          {items.slice(0, 3).map((item, idx) => (
            <span key={idx} className="item-chip">
              <ShoppingBag size={11} color="#94a3b8" />
              {item}
            </span>
          ))}
          {items.length > 3 && <span className="item-chip">+{items.length - 3} autre(s)</span>}
        </div>
      )}

      {(parcel.pickup_code || parcel.pickup_location || parcel.pickup_address) && (
        <div className="pickup-banner" onClick={(e) => e.stopPropagation()}>
          <div>
            {parcel.pickup_code && (
              <>
                <div className="pickup-code-label">Code de retrait</div>
                <div className="pickup-code-value">{parcel.pickup_code}</div>
              </>
            )}
            {(parcel.pickup_location || parcel.pickup_address) && (
              <div className="pickup-address">
                {[parcel.pickup_location, parcel.pickup_address].filter(Boolean).join(' — ')}
              </div>
            )}
            {parcel.pickup_deadline && (
              <div style={{ fontSize: '0.75rem', color: '#fde68a', marginTop: 2 }}>
                Date limite : {parcel.pickup_deadline}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {parcel.pickup_code && (
              <button className="btn btn-amber btn-sm" onClick={() => onCopy(parcel.pickup_code!, 'Code')}>
                <Copy size={13} /> Copier
              </button>
            )}
            {mapsUrl && (
              <a className="btn btn-sm" href={mapsUrl} target="_blank" rel="noreferrer">
                <MapPin size={13} /> Maps
              </a>
            )}
          </div>
        </div>
      )}

      <div className="progress-track">
        {[1, 2, 3, 4].map((n) => {
          const filled = n <= meta.step;
          const cls = !filled
            ? 'progress-step'
            : isException
              ? 'progress-step exception'
              : isPickup
                ? 'progress-step pickup'
                : parcel.status === 'delivered'
                  ? 'progress-step delivered'
                  : 'progress-step done';
          return <div key={n} className={cls} />;
        })}
      </div>

      {parcel.status_detail && <div className="parcel-detail-line">{parcel.status_detail}</div>}

      <div className="parcel-footer" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {parcel.tracking_number && (
            <button
              className="btn btn-sm mono"
              style={{ padding: '4px 8px', fontSize: '0.75rem' }}
              onClick={() => onCopy(parcel.tracking_number!, 'Numéro')}
              title="Copier le numéro de suivi"
            >
              {parcel.tracking_number} <Copy size={11} />
            </button>
          )}
          <span style={{ fontSize: '0.74rem' }}>
            Source : {parcel.tracker_provider !== 'none' ? SOURCE_LABELS[parcel.tracker_provider] : 'Mails/SMS'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>{formatDate(parcel.updated_at)}</span>
          {parcel.tracking_url && (
            <a className="btn btn-sm" href={parcel.tracking_url} target="_blank" rel="noreferrer">
              Suivre <ExternalLink size={12} />
            </a>
          )}
        </div>
      </div>
    </article>
  );
}

function ParcelDetailModal({
  parcel,
  onClose,
  onCopy,
  onUpdated,
  onDeleted,
  notify,
}: {
  parcel: Parcel;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
  onUpdated: (p: Parcel) => Promise<void>;
  onDeleted: () => Promise<void>;
  notify: (msg: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [form, setForm] = useState({
    title: parcel.title,
    merchant: parcel.merchant || '',
    carrier: parcel.carrier || '',
    tracking_number: parcel.tracking_number || '',
    status: parcel.status,
    itemsText: (parcel.items || []).join('\n'),
    delivery_address: parcel.delivery_address || '',
    pickup_code: parcel.pickup_code || '',
    pickup_location: parcel.pickup_location || '',
    pickup_address: parcel.pickup_address || '',
    estimated_delivery: parcel.estimated_delivery || '',
    notes: parcel.notes || '',
  });

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await api.syncParcel(parcel.id);
      notify(res.sync.reason);
      await onUpdated(res.parcel);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur de synchro');
    } finally {
      setSyncing(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const items = form.itemsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.updateParcel(parcel.id, {
        title: form.title,
        merchant: form.merchant || null,
        carrier: form.carrier || null,
        tracking_number: form.tracking_number || null,
        status: form.status,
        items,
        delivery_address: form.delivery_address || null,
        pickup_code: form.pickup_code || null,
        pickup_location: form.pickup_location || null,
        pickup_address: form.pickup_address || null,
        estimated_delivery: form.estimated_delivery || null,
        notes: form.notes || null,
      });
      setEditing(false);
      notify('Colis mis à jour');
      await onUpdated(res.parcel);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Erreur');
    }
  };

  const handleToggleArchive = async () => {
    const res = await api.updateParcel(parcel.id, { archived: parcel.archived ? 0 : 1 });
    notify(parcel.archived ? 'Colis désarchivé' : 'Colis archivé');
    await onUpdated(res.parcel);
  };

  const handleMarkDelivered = async () => {
    const res = await api.updateParcel(parcel.id, { status: 'delivered' });
    notify('Marqué comme livré');
    await onUpdated(res.parcel);
  };

  const handleDelete = async () => {
    if (!confirm('Supprimer définitivement ce colis ?')) return;
    await api.deleteParcel(parcel.id);
    await onDeleted();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>{parcel.title}</h2>
            <div className="parcel-meta">
              <span className={`badge badge-${parcel.status}`}>{STATUS_META[parcel.status].label}</span>
              {parcel.carrier && <span>{parcel.carrier}</span>}
              {parcel.order_number && <span>Cmd #{parcel.order_number}</span>}
            </div>
          </div>
          <button className="btn btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
          {parcel.tracking_number && (
            <button className="btn btn-sm" onClick={handleSync} disabled={syncing}>
              <RefreshCw size={13} /> {syncing ? 'Synchro...' : 'Sync API transporteur'}
            </button>
          )}
          {parcel.tracking_url && (
            <a className="btn btn-sm" href={parcel.tracking_url} target="_blank" rel="noreferrer">
              <ExternalLink size={13} /> Page transporteur
            </a>
          )}
          {parcel.status !== 'delivered' && (
            <button className="btn btn-sm" onClick={handleMarkDelivered}>
              <Check size={13} /> Marquer livré
            </button>
          )}
          <button className="btn btn-sm" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Annuler édition' : 'Modifier'}
          </button>
          <button className="btn btn-sm" onClick={handleToggleArchive}>
            <Archive size={13} /> {parcel.archived ? 'Désarchiver' : 'Archiver'}
          </button>
          <button className="btn btn-danger btn-sm" onClick={handleDelete}>
            <Trash2 size={13} />
          </button>
        </div>

        {parcel.items && parcel.items.length > 0 && !editing && (
          <div className="items-detail-box">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78rem', fontWeight: 700, color: 'var(--muted)' }}>
              <ShoppingBag size={13} /> CONTENU DU COLIS ({parcel.items.length})
            </div>
            <ul>
              {parcel.items.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        {(parcel.pickup_code || parcel.pickup_location || parcel.pickup_address) && (
          <div className="pickup-banner" style={{ marginBottom: 16 }}>
            <div>
              {parcel.pickup_code && (
                <>
                  <div className="pickup-code-label">Code de retrait</div>
                  <div className="pickup-code-value">{parcel.pickup_code}</div>
                </>
              )}
              {(parcel.pickup_location || parcel.pickup_address) && (
                <div className="pickup-address">
                  {[parcel.pickup_location, parcel.pickup_address].filter(Boolean).join(' — ')}
                </div>
              )}
            </div>
            {parcel.pickup_code && (
              <button className="btn btn-amber btn-sm" onClick={() => onCopy(parcel.pickup_code!, 'Code')}>
                <Copy size={13} /> Copier
              </button>
            )}
          </div>
        )}

        {editing ? (
          <form onSubmit={handleSave} className="form-grid" style={{ marginBottom: 16 }}>
            <div className="form-field full">
              <label>Titre</label>
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
            </div>
            <div className="form-field full">
              <label>Contenu du colis (un article par ligne)</label>
              <textarea rows={3} value={form.itemsText} onChange={(e) => setForm({ ...form, itemsText: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Marchand</label>
              <input value={form.merchant} onChange={(e) => setForm({ ...form, merchant: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Transporteur</label>
              <input value={form.carrier} onChange={(e) => setForm({ ...form, carrier: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Numéro de suivi</label>
              <input value={form.tracking_number} onChange={(e) => setForm({ ...form, tracking_number: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Statut</label>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as ParcelStatus })}>
                {Object.entries(STATUS_META).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Code de retrait (relais/locker)</label>
              <input value={form.pickup_code} onChange={(e) => setForm({ ...form, pickup_code: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Livraison estimée</label>
              <input value={form.estimated_delivery} onChange={(e) => setForm({ ...form, estimated_delivery: e.target.value })} />
            </div>
            <div className="form-field full">
              <label>Adresse de livraison (domicile)</label>
              <input value={form.delivery_address} onChange={(e) => setForm({ ...form, delivery_address: e.target.value })} />
            </div>
            <div className="form-field full">
              <label>Point relais / Locker</label>
              <input value={form.pickup_location} onChange={(e) => setForm({ ...form, pickup_location: e.target.value })} />
            </div>
            <div className="form-field full">
              <label>Notes</label>
              <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <div className="form-field full">
              <button type="submit" className="btn btn-primary">
                Enregistrer
              </button>
            </div>
          </form>
        ) : (
          <div style={{ fontSize: '0.84rem', color: 'var(--muted)', marginBottom: 16 }}>
            {parcel.tracking_number && (
              <div style={{ marginBottom: 6 }}>
                N° de suivi :{' '}
                <strong className="mono" style={{ color: 'var(--text)' }}>
                  {parcel.tracking_number}
                </strong>
              </div>
            )}
            {parcel.delivery_address && (
              <div style={{ marginBottom: 6 }}>
                Adresse de livraison : <strong style={{ color: 'var(--text)' }}>{parcel.delivery_address}</strong>
              </div>
            )}
            <div>
              Agrégateur actif :{' '}
              <strong style={{ color: 'var(--text)' }}>
                {parcel.tracker_provider !== 'none' ? SOURCE_LABELS[parcel.tracker_provider] : 'Mails / SMS uniquement'}
              </strong>
              {parcel.tracker_last_sync_at && ` (synchro ${formatDate(parcel.tracker_last_sync_at)})`}
            </div>
            {parcel.notes && <div style={{ marginTop: 6, color: 'var(--text)' }}>Note : {parcel.notes}</div>}
          </div>
        )}

        <div className="section-title" style={{ marginTop: 8 }}>
          Historique unifié ({parcel.events?.length || 0})
        </div>
        <div className="timeline">
          {(parcel.events || []).map((ev) => (
            <div key={ev.id} className="timeline-item">
              <div className="timeline-dot" />
              <div className="timeline-title">{ev.title}</div>
              <div className="timeline-meta">
                {SOURCE_LABELS[ev.source] || ev.source} • {formatDate(ev.event_time)}
                {ev.location ? ` • ${ev.location}` : ''}
              </div>
              {ev.details && <div style={{ fontSize: '0.82rem', color: '#cbd5e1', marginTop: 3 }}>{ev.details}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AddParcelModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [merchant, setMerchant] = useState('');
  const [carrier, setCarrier] = useState('');
  const [trackingNumber, setTrackingNumber] = useState('');
  const [pickupCode, setPickupCode] = useState('');
  const [itemsText, setItemsText] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const items = itemsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      await api.createParcel({
        title: title.trim() || undefined,
        merchant: merchant.trim() || null,
        carrier: carrier.trim() || null,
        tracking_number: trackingNumber.trim() || null,
        pickup_code: pickupCode.trim() || null,
        items,
      });
      await onCreated();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Ajouter un colis</h2>
          <button className="btn btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="form-grid">
          <div className="form-field full">
            <label>Nom du colis *</label>
            <input placeholder="Ex : Chaussures Nike, Casque Sony..." value={title} onChange={(e) => setTitle(e.target.value)} required />
          </div>
          <div className="form-field">
            <label>Numéro de suivi</label>
            <input placeholder="Ex : 6A12345678901" value={trackingNumber} onChange={(e) => setTrackingNumber(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Transporteur (auto-détecté si vide)</label>
            <input placeholder="Colissimo, Mondial Relay, DPD..." value={carrier} onChange={(e) => setCarrier(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Marchand</label>
            <input placeholder="Amazon, Vinted, Fnac..." value={merchant} onChange={(e) => setMerchant(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Code de retrait (optionnel)</label>
            <input placeholder="Ex : 482910" value={pickupCode} onChange={(e) => setPickupCode(e.target.value)} />
          </div>
          <div className="form-field full">
            <label>Contenu / Articles (optionnel, un par ligne)</label>
            <textarea rows={2} placeholder="Ex : Casque Sony WH-1000XM5 × 1" value={itemsText} onChange={(e) => setItemsText(e.target.value)} />
          </div>
          <div className="form-field full">
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Enregistrement...' : 'Ajouter et synchroniser'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function QuotasAndLogsView({
  quotas,
  messages,
  pushSubscribed,
  pushSupported,
  pushBusy,
  onTogglePush,
  onTestPush,
}: {
  quotas: ProviderQuotaInfo[];
  messages: IngestedMessage[];
  pushSubscribed: boolean;
  pushSupported: boolean;
  pushBusy: boolean;
  onTogglePush: () => void;
  onTestPush: () => void;
}) {
  return (
    <div>
      {pushSupported && (
        <div className="quota-card" style={{ marginBottom: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Bell size={15} color="#6ee7b7" /> Alertes Push sur cet appareil
              </strong>
              <div style={{ fontSize: '0.78rem', color: 'var(--muted)', marginTop: 4 }}>
                Notifie automatiquement en cas de livraison aujourd&apos;hui, mise à disposition en relais (avec code), livraison ou anomalie.
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {pushSubscribed && (
                <button className="btn btn-sm" onClick={onTestPush} disabled={pushBusy}>
                  Tester la notif
                </button>
              )}
              <button
                className={`btn btn-sm ${pushSubscribed ? 'btn-danger' : 'btn-emerald'}`}
                onClick={onTogglePush}
                disabled={pushBusy}
              >
                {pushSubscribed ? 'Désactiver' : 'Activer'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="section-title" style={{ marginTop: 4 }}>
        Méta-agrégateur gratuit — Quotas du mois
      </div>
      <div className="quota-grid">
        {quotas.map((q) => {
          const pct = q.monthly_limit > 0 ? Math.min(100, Math.round((q.used_count / q.monthly_limit) * 100)) : 0;
          return (
            <div key={q.provider} className="quota-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong>{q.label}</strong>
                <span className={`badge ${q.configured ? 'badge-delivered' : 'badge-ordered'}`}>
                  {q.configured ? 'Actif' : 'Non configuré'}
                </span>
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--muted)', marginTop: 6 }}>{q.description}</div>
              {q.monthly_limit > 0 ? (
                <>
                  <div className="quota-bar">
                    <div className="quota-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div style={{ fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between' }}>
                    <span>
                      <strong>{q.used_count}</strong> / {q.monthly_limit} colis ({q.month_key})
                    </span>
                    <span style={{ color: 'var(--muted)' }}>{pct}%</span>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: '0.8rem', marginTop: 10, color: '#6ee7b7' }}>
                  <strong>{q.used_count}</strong> synchro(s) ce mois • Quota mensuel illimité
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="section-title">Journal des mails & SMS reçus ({messages.length})</div>
      {messages.length === 0 ? (
        <div className="empty-state">Aucun mail ou SMS encore reçu par le backend.</div>
      ) : (
        messages.map((m) => (
          <div key={m.id} className="msg-row">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                {m.source === 'sms' ? <MessageSquare size={14} color="#fbbf24" /> : <Mail size={14} color="#93c5fd" />}
                <span>{m.subject || m.sender || 'Message'}</span>
              </div>
              <span
                className={`badge ${
                  m.classification === 'parcel'
                    ? 'badge-delivered'
                    : m.classification === 'error'
                      ? 'badge-exception'
                      : 'badge-ordered'
                }`}
              >
                {m.classification === 'parcel' ? 'Colis' : m.classification === 'error' ? 'Erreur' : 'Ignoré'}
              </span>
            </div>
            <div style={{ fontSize: '0.76rem', color: 'var(--muted)', marginTop: 4 }}>
              {m.sender} • {formatDate(m.received_at)}
              {m.ignore_reason ? ` • ${m.ignore_reason}` : ''}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

const PRESETS = [
  {
    label: 'Mail Colissimo expédié',
    source: 'email' as const,
    sender: 'Fnac <commandes@fnac.com>',
    subject: 'Votre commande Fnac #FN982341 a été expédiée !',
    body: 'Bonjour, bonne nouvelle ! Votre article Casque Sony WH-1000XM5 a été remis à Colissimo. Numéro de suivi : 6A12345678901. Livraison estimée le 14 décembre.',
  },
  {
    label: 'SMS Mondial Relay (code retrait)',
    source: 'sms' as const,
    sender: 'MondialRelay',
    subject: 'SMS Mondial Relay',
    body: 'Mondial Relay : Votre colis Fnac #FN982341 est disponible au Locker Carrefour City (12 rue Sainte-Catherine, Bordeaux). Code de retrait : 482910. A retirer avant le 19/12.',
  },
  {
    label: 'Faux positif (Deliveroo)',
    source: 'email' as const,
    sender: 'Deliveroo <hello@updates.deliveroo.fr>',
    subject: 'Votre commande McDonald’s arrive !',
    body: 'Votre livreur est en route avec votre repas.',
  },
];

function SimulatorView({
  onResult,
}: {
  onResult: (res: { status: string; reason?: string; parcel?: Parcel }) => Promise<void>;
}) {
  const [source, setSource] = useState<'email' | 'sms'>('email');
  const [sender, setSender] = useState(PRESETS[0].sender);
  const [subject, setSubject] = useState(PRESETS[0].subject);
  const [body, setBody] = useState(PRESETS[0].body);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<string | null>(null);

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    setRunning(true);
    setOutput(null);
    try {
      const res = await api.ingestTest({
        source,
        external_id: `sim_${Date.now()}`,
        sender,
        subject,
        body,
        received_at: new Date().toISOString(),
      });
      setOutput(JSON.stringify(res, null, 2));
      await onResult(res);
    } catch (err) {
      setOutput(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div>
      <div className="section-title" style={{ marginTop: 4 }}>
        Simulateur d&apos;ingestion Mail & SMS
      </div>
      <p style={{ color: 'var(--muted)', fontSize: '0.86rem', marginTop: 0 }}>
        Colle n&apos;importe quel vrai mail ou SMS de colis pour tester l&apos;extraction, la déduplication et le filtrage en direct.
      </p>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setSource(p.source);
              setSender(p.sender);
              setSubject(p.subject);
              setBody(p.body);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>

      <form onSubmit={run} className="form-grid">
        <div className="form-field">
          <label>Source</label>
          <select value={source} onChange={(e) => setSource(e.target.value as 'email' | 'sms')}>
            <option value="email">Mail</option>
            <option value="sms">SMS</option>
          </select>
        </div>
        <div className="form-field">
          <label>Expéditeur</label>
          <input value={sender} onChange={(e) => setSender(e.target.value)} />
        </div>
        <div className="form-field full">
          <label>Objet</label>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} />
        </div>
        <div className="form-field full">
          <label>Contenu du message</label>
          <textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} required />
        </div>
        <div className="form-field full">
          <button type="submit" className="btn btn-primary" disabled={running}>
            {running ? 'Analyse en cours...' : 'Analyser & Ingérer'}
          </button>
        </div>
      </form>

      {output && (
        <pre
          className="mono"
          style={{
            marginTop: 16,
            padding: 14,
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            fontSize: '0.76rem',
            overflowX: 'auto',
          }}
        >
          {output}
        </pre>
      )}
    </div>
  );
}
