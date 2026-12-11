import type { Parcel, ParcelStatus } from '../shared/types';
import { cleanTrackingNumber, normalizeCarrier } from './carriers';

export interface ParsedMessageResult {
  is_physical_parcel: boolean;
  ignore_reason: string | null;
  matched_parcel_id: string | null;
  title: string | null;
  merchant: string | null;
  order_number: string | null;
  carrier: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  status: ParcelStatus | null;
  status_detail: string | null;
  estimated_delivery: string | null;
  items: string[];
  delivery_address: string | null;
  pickup_code: string | null;
  pickup_location: string | null;
  pickup_address: string | null;
  pickup_deadline: string | null;
  event_summary: string | null;
}

const VALID_STATUSES = new Set<ParcelStatus>([
  'ordered',
  'shipped',
  'in_transit',
  'out_for_delivery',
  'ready_for_pickup',
  'delivered',
  'exception',
]);

// Fast pre-filter for obvious noise seen in real inboxes (saves Gemini calls)
export function quickNoiseFilter(sender: string, subject: string, body: string): string | null {
  const s = `${sender} ${subject}`.toLowerCase();
  if (s.includes('seloger') || s.includes('alertes.seloger')) return 'Alerte immobilière SeLoger';
  if (s.includes('deliveroo') || s.includes('ubereats') || s.includes('uber eats') || s.includes('sippdelivery')) {
    return 'Livraison repas / locale express';
  }
  if (s.includes('google play') || s.includes('googleplay-noreply')) return 'Achat numérique Google Play';
  if (s.includes('newsletter') && !/(suivi|colis|expédi|livraison prévue|point relais|code de retrait|tracking)/i.test(`${subject} ${body.slice(0, 600)}`)) {
    return 'Newsletter promotionnelle';
  }
  return null;
}

export async function parseMessageWithGemini(opts: {
  apiKey?: string;
  model?: string;
  source: 'email' | 'sms';
  sender: string;
  subject: string;
  body: string;
  receivedAt: string;
  activeParcels: Parcel[];
}): Promise<ParsedMessageResult> {
  if (!opts.apiKey) {
    return fallbackDeterministicParse(opts);
  }

  const activeContext = opts.activeParcels.slice(0, 30).map((p) => ({
    id: p.id,
    title: p.title,
    merchant: p.merchant,
    order_number: p.order_number,
    carrier: p.carrier,
    tracking_number: p.tracking_number,
    status: p.status,
  }));

  const prompt = `Tu es un assistant spécialisé dans le suivi de COLIS PHYSIQUES (e-commerce et transporteurs postaux/relais en France et à l'international).

Analyse le ${opts.source === 'sms' ? 'SMS' : 'mail'} ci-dessous et renvoie UNIQUEMENT un objet JSON valide respectant exactement ce schéma :
{
  "is_physical_parcel": boolean,
  "ignore_reason": string | null,
  "matched_parcel_id": string | null,
  "title": string | null,
  "merchant": string | null,
  "order_number": string | null,
  "carrier": string | null,
  "tracking_number": string | null,
  "tracking_url": string | null,
  "status": "ordered" | "shipped" | "in_transit" | "out_for_delivery" | "ready_for_pickup" | "delivered" | "exception" | null,
  "status_detail": string | null,
  "estimated_delivery": string | null,
  "items": string[],
  "delivery_address": string | null,
  "pickup_code": string | null,
  "pickup_location": string | null,
  "pickup_address": string | null,
  "pickup_deadline": string | null,
  "event_summary": string | null
}

RÈGLES STRICTES :
1. "is_physical_parcel" = true UNIQUEMENT pour un vrai colis physique / commande livrée par transporteur (Colissimo, Chronopost, La Poste, Mondial Relay, DPD, DHL, UPS, GLS, FedEx, Colis Privé, Relais Colis, Amazon, Vinted, Fnac, Zalando, Decathlon, etc.).
2. "is_physical_parcel" = false pour :
   - Livraisons de repas ou courses express (Deliveroo, Uber Eats, SIPP, Just Eat, Frichti...)
   - Achats numériques / abonnements / factures SaaS (Google Play, App Store, Netflix, Spotify, ChatGPT, billets de train/cinéma)
   - Newsletters, promos, idées cadeaux, alertes immobilières (SeLoger), codes OTP bancaires ou de connexion, mails de bienvenue ou relances panier abandonné.
3. Déduplication : regarde la liste des colis actifs ci-dessous. Si ce message concerne un colis déjà existant (même numéro de suivi, même numéro de commande, même marchand récent, ou SMS/mail transporteur mentionnant le marchand d'un colis en cours), mets son "id" dans "matched_parcel_id".
4. "items" : liste concise des articles contenus dans le colis si mentionnés (ex: ["Coffret de Noël - Oud Tonka × 1", "Briquet rechargeable × 1"]). Sinon [].
5. Distinction adresse :
   - "delivery_address" : adresse de livraison à domicile si mentionnée.
   - "pickup_location", "pickup_address", "pickup_code", "pickup_deadline" : UNIQUEMENT s'il s'agit d'un point relais, locker/casier ou bureau de poste ! Ne mets JAMAIS une adresse de domicile dans "pickup_address".
6. "status" :
   - "ordered" : commande confirmée, pas encore expédiée
   - "shipped" : étiquette créée / pris en charge / expédié
   - "in_transit" : en transit / en cours d'acheminement
   - "out_for_delivery" : livraison aujourd'hui / en cours de livraison par le livreur
   - "ready_for_pickup" : disponible en point relais, bureau de poste ou locker/casier
   - "delivered" : livré / retiré
   - "exception" : retard, adresse incorrecte, avis de passage, échec de livraison, bloqué en douane
7. "title" : nom court et clair en français (ex: "Coffret Oud Tonka (Poudrée)", "Baskets Nike Air", "Commande Amazon").
8. "event_summary" : résumé en 1 courte phrase française de cette mise à jour.

COLIS ACTIFS EN BASE :
${JSON.stringify(activeContext)}

MESSAGE À ANALYSER :
Source : ${opts.source}
Date : ${opts.receivedAt}
Expéditeur : ${opts.sender || '(inconnu)'}
Objet : ${opts.subject || '(aucun)'}
Contenu :
${opts.body.slice(0, 7000)}`;

  const model = opts.model || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }

  const data = (await resp.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };

  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  const parsed = JSON.parse(cleanedJson) as Partial<ParsedMessageResult>;

  const status = parsed.status && VALID_STATUSES.has(parsed.status) ? parsed.status : null;
  const activeIds = new Set(opts.activeParcels.map((p) => p.id));
  const matchedId = parsed.matched_parcel_id && activeIds.has(parsed.matched_parcel_id) ? parsed.matched_parcel_id : null;
  const items = Array.isArray(parsed.items)
    ? parsed.items.map((x) => String(x).trim()).filter(Boolean).slice(0, 20)
    : [];

  return {
    is_physical_parcel: Boolean(parsed.is_physical_parcel),
    ignore_reason: parsed.ignore_reason || null,
    matched_parcel_id: matchedId,
    title: parsed.title || null,
    merchant: parsed.merchant || null,
    order_number: parsed.order_number || null,
    carrier: parsed.carrier || null,
    tracking_number: cleanTrackingNumber(parsed.tracking_number),
    tracking_url: parsed.tracking_url || null,
    status,
    status_detail: parsed.status_detail || null,
    estimated_delivery: parsed.estimated_delivery || null,
    items,
    delivery_address: parsed.delivery_address || null,
    pickup_code: parsed.pickup_code || null,
    pickup_location: parsed.pickup_location || null,
    pickup_address: parsed.pickup_address || null,
    pickup_deadline: parsed.pickup_deadline || null,
    event_summary: parsed.event_summary || null,
  };
}

// Deterministic fallback parser when GEMINI_API_KEY is not configured yet
function fallbackDeterministicParse(opts: {
  source: 'email' | 'sms';
  sender: string;
  subject: string;
  body: string;
}): ParsedMessageResult {
  const full = `${opts.sender}\n${opts.subject}\n${opts.body}`;
  const lower = full.toLowerCase();

  const parcelSignals =
    /(colis|colissimo|chronopost|mondial relay|point relais|locker|casier|numéro de suivi|suivi de colis|dpd|dhl|ups|gls|fedex|colis privé|vinted go|relais colis|expédié|en cours de livraison|code de retrait)/i;

  if (!parcelSignals.test(full)) {
    return {
      is_physical_parcel: false,
      ignore_reason: 'Aucun signal colis détecté (mode sans clé Gemini)',
      matched_parcel_id: null,
      title: null,
      merchant: null,
      order_number: null,
      carrier: null,
      tracking_number: null,
      tracking_url: null,
      status: null,
      status_detail: null,
      estimated_delivery: null,
      items: [],
      delivery_address: null,
      pickup_code: null,
      pickup_location: null,
      pickup_address: null,
      pickup_deadline: null,
      event_summary: null,
    };
  }

  const tnMatch =
    full.match(/\b(1Z[0-9A-Z]{16})\b/i) ||
    full.match(/\b((?:XY|XR|XT|XW|CH)[0-9]{9}FR)\b/i) ||
    full.match(/\b((?:6A|6C|6G|6H|6L|6M|6Q|6W|6Z|8G|8L|8N|8Q|8R|8U|8V|9L|9V|CB|CC|1A|2L|3C)[0-9]{11})\b/i) ||
    full.match(/(?:suivi|tracking|colis)\s*(?:n°|numéro|#|:)?\s*([A-Z0-9]{8,22})/i);
  const trackingNumber = cleanTrackingNumber(tnMatch ? tnMatch[1] : null);

  const codeMatch = full.match(/(?:code(?:\s+de\s+retrait|\s+pin|\s+casier)?|pin)\s*(?::|est|n°)?\s*([A-Z0-9]{4,8})/i);
  const urlMatch = full.match(/https?:\/\/[^\s"'<>]+/i);

  let status: ParcelStatus = 'in_transit';
  if (/(a été livré|est livré|colis livré|retiré|delivered)/i.test(lower)) status = 'delivered';
  else if (/(disponible|point relais|locker|casier|à retirer|code de retrait|prêt à être retiré)/i.test(lower)) status = 'ready_for_pickup';
  else if (/(aujourd'hui|en cours de livraison|livreur|out for delivery)/i.test(lower)) status = 'out_for_delivery';
  else if (/(retard|anomalie|échec|avis de passage|impossible|bloqué)/i.test(lower)) status = 'exception';
  else if (/(expédié|expédiée|shipped|pris en charge)/i.test(lower)) status = 'shipped';
  else if (/(confirmée|commande enregistrée)/i.test(lower)) status = 'ordered';

  const carrier = normalizeCarrier(full, trackingNumber);

  return {
    is_physical_parcel: true,
    ignore_reason: null,
    matched_parcel_id: null,
    title: opts.subject?.trim().slice(0, 70) || (carrier.name ? `Colis ${carrier.name}` : 'Colis détecté'),
    merchant: opts.sender?.split('<')[0].replace(/["']/g, '').trim() || null,
    order_number: null,
    carrier: carrier.name,
    tracking_number: trackingNumber,
    tracking_url: urlMatch ? urlMatch[0] : null,
    status,
    status_detail: opts.body.trim().slice(0, 140),
    estimated_delivery: null,
    items: [],
    delivery_address: null,
    pickup_code: codeMatch ? codeMatch[1] : null,
    pickup_location: null,
    pickup_address: null,
    pickup_deadline: null,
    event_summary: opts.subject?.trim() || opts.body.trim().slice(0, 120),
  };
}
