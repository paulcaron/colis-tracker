export interface CarrierInfo {
  code: string;
  name: string;
  trackingUrl: (trackingNumber: string) => string;
}

const CARRIERS: Record<string, CarrierInfo> = {
  colissimo: {
    code: 'colissimo',
    name: 'Colissimo',
    trackingUrl: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${encodeURIComponent(n)}`,
  },
  chronopost: {
    code: 'chronopost',
    name: 'Chronopost',
    trackingUrl: (n) => `https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=${encodeURIComponent(n)}`,
  },
  laposte: {
    code: 'laposte',
    name: 'La Poste',
    trackingUrl: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${encodeURIComponent(n)}`,
  },
  mondial_relay: {
    code: 'mondial_relay',
    name: 'Mondial Relay',
    trackingUrl: (n) => `https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=${encodeURIComponent(n)}`,
  },
  dpd: {
    code: 'dpd',
    name: 'DPD',
    trackingUrl: (n) => `https://trace.dpd.fr/fr/trace/${encodeURIComponent(n)}`,
  },
  dhl: {
    code: 'dhl',
    name: 'DHL',
    trackingUrl: (n) => `https://www.dhl.com/fr-fr/home/suivi.html?tracking-id=${encodeURIComponent(n)}`,
  },
  ups: {
    code: 'ups',
    name: 'UPS',
    trackingUrl: (n) => `https://www.ups.com/track?loc=fr_FR&tracknum=${encodeURIComponent(n)}`,
  },
  gls: {
    code: 'gls',
    name: 'GLS',
    trackingUrl: (n) => `https://gls-group.com/FR/fr/suivi-colis/?match=${encodeURIComponent(n)}`,
  },
  fedex: {
    code: 'fedex',
    name: 'FedEx',
    trackingUrl: (n) => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`,
  },
  colis_prive: {
    code: 'colis_prive',
    name: 'Colis Privé',
    trackingUrl: (n) => `https://colisprive.com/moncolis/pages/detailColis.aspx?numColis=${encodeURIComponent(n)}`,
  },
  relais_colis: {
    code: 'relais_colis',
    name: 'Relais Colis',
    trackingUrl: (n) => `https://www.relaiscolis.com/suivi-de-colis/?parcelNumber=${encodeURIComponent(n)}`,
  },
  amazon: {
    code: 'amazon',
    name: 'Amazon Logistics',
    trackingUrl: () => `https://www.amazon.fr/gp/your-account/order-history`,
  },
  vinted_go: {
    code: 'vinted_go',
    name: 'Vinted Go',
    trackingUrl: (n) => `https://vintedgo.com/fr/tracking/${encodeURIComponent(n)}`,
  },
  shop2shop: {
    code: 'shop2shop',
    name: 'Shop2Shop (Chronopost)',
    trackingUrl: (n) => `https://www.chronoshop2shop.fr/fr/suivi-colis?listeNumerosLT=${encodeURIComponent(n)}`,
  },
  cainiao: {
    code: 'cainiao',
    name: 'Cainiao / AliExpress',
    trackingUrl: (n) => `https://global.cainiao.com/newDetail.htm?mailNoList=${encodeURIComponent(n)}`,
  },
  tnt: {
    code: 'tnt',
    name: 'TNT',
    trackingUrl: (n) => `https://www.tnt.com/express/fr_fr/site/outils-expedition/suivi.html?searchType=con&cons=${encodeURIComponent(n)}`,
  },
};

export function normalizeCarrier(rawCarrier?: string | null, trackingNumber?: string | null): { code: string | null; name: string | null } {
  const cleaned = (rawCarrier || '').trim().toLowerCase();

  if (cleaned) {
    if (cleaned.includes('colissimo')) return { code: 'colissimo', name: 'Colissimo' };
    if (cleaned.includes('shop2shop') || cleaned.includes('shop 2 shop')) return { code: 'shop2shop', name: 'Shop2Shop (Chronopost)' };
    if (cleaned.includes('chronopost') || cleaned.includes('chrono')) return { code: 'chronopost', name: 'Chronopost' };
    if (cleaned.includes('poste') || cleaned.includes('laposte')) return { code: 'laposte', name: 'La Poste' };
    if (cleaned.includes('mondial')) return { code: 'mondial_relay', name: 'Mondial Relay' };
    if (cleaned.includes('vinted')) return { code: 'vinted_go', name: 'Vinted Go' };
    if (cleaned.includes('colis priv') || cleaned.includes('colisprive')) return { code: 'colis_prive', name: 'Colis Privé' };
    if (cleaned.includes('relais colis') || cleaned.includes('relaiscolis')) return { code: 'relais_colis', name: 'Relais Colis' };
    if (cleaned.includes('amazon') || cleaned.includes('amzl')) return { code: 'amazon', name: 'Amazon Logistics' };
    if (cleaned.includes('dpd')) return { code: 'dpd', name: 'DPD' };
    if (cleaned.includes('dhl')) return { code: 'dhl', name: 'DHL' };
    if (cleaned.includes('ups')) return { code: 'ups', name: 'UPS' };
    if (cleaned.includes('gls')) return { code: 'gls', name: 'GLS' };
    if (cleaned.includes('fedex')) return { code: 'fedex', name: 'FedEx' };
    if (cleaned.includes('cainiao') || cleaned.includes('aliexpress')) return { code: 'cainiao', name: 'Cainiao / AliExpress' };
    if (cleaned.includes('tnt')) return { code: 'tnt', name: 'TNT' };
  }

  const tn = cleanTrackingNumber(trackingNumber);
  if (tn) {
    if (/^1Z[0-9A-Z]{16}$/i.test(tn)) return { code: 'ups', name: 'UPS' };
    if (/^(XY|XR|XT|XW|CH|EA|EE)[0-9]{9}FR$/i.test(tn)) return { code: 'chronopost', name: 'Chronopost' };
    if (/^(6A|6C|6G|6H|6L|6M|6Q|6W|6Z|8G|8L|8N|8Q|8R|8U|8V|9L|9V|CB|CC|CK|EY|EZ)[0-9]{11}$/i.test(tn)) {
      return { code: 'colissimo', name: 'Colissimo' };
    }
    if (/^(1A|1C|1D|1H|1K|1L|2L|3C|3S|4G|5W)[0-9]{11}$/i.test(tn)) return { code: 'laposte', name: 'La Poste' };
    if (/^FR[0-9]{10,}$/i.test(tn) && cleaned.includes('amazon')) return { code: 'amazon', name: 'Amazon Logistics' };
    if (/^(LP|CN|CAINIAO)[0-9A-Z]{10,}$/i.test(tn)) return { code: 'cainiao', name: 'Cainiao / AliExpress' };
  }

  const singleLine = rawCarrier?.split(/[\r\n]/)[0]?.trim() || '';
  return singleLine && singleLine.length <= 45 ? { code: 'other', name: singleLine } : { code: null, name: null };
}

export function cleanTrackingNumber(trackingNumber?: string | null): string | null {
  if (!trackingNumber) return null;
  const cleaned = trackingNumber.replace(/[\s\-]+/g, '').trim().toUpperCase();
  return cleaned.length >= 6 ? cleaned : null;
}

export function buildTrackingUrl(carrierCode?: string | null, trackingNumber?: string | null, existingUrl?: string | null): string | null {
  if (existingUrl && /^https?:\/\//i.test(existingUrl.trim())) {
    return existingUrl.trim();
  }
  const tn = cleanTrackingNumber(trackingNumber);
  if (!tn) return null;
  if (carrierCode && CARRIERS[carrierCode]) {
    return CARRIERS[carrierCode].trackingUrl(tn);
  }
  return `https://t.17track.net/fr#nums=${encodeURIComponent(tn)}`;
}

export function isLaPosteGroup(carrierCode?: string | null, trackingNumber?: string | null): boolean {
  if (carrierCode === 'colissimo' || carrierCode === 'chronopost' || carrierCode === 'laposte' || carrierCode === 'shop2shop') {
    return true;
  }
  const tn = cleanTrackingNumber(trackingNumber);
  if (!tn) return false;
  return /^(1A|1C|1D|1H|1K|1L|2L|3C|3S|4G|5W|6A|6C|6G|6H|6L|6M|6Q|6W|6Z|8G|8L|8N|8Q|8R|8U|8V|9L|9V|CB|CC|CK|EY|EZ)[0-9]{11}$/i.test(tn) ||
    /^(XY|XR|XT|XW|CH)[0-9]{9}FR$/i.test(tn);
}

export function isAmazonLogistics(carrierCode?: string | null, trackingNumber?: string | null, merchant?: string | null): boolean {
  if (carrierCode === 'amazon') return true;
  const tn = cleanTrackingNumber(trackingNumber);
  if (tn && /^FR[0-9]{10}$/i.test(tn) && (merchant || '').toLowerCase().includes('amazon')) {
    return true;
  }
  return false;
}
