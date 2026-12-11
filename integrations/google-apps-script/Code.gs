/**
 * ColisTrack — Collecteur & Rangeur Gmail 24/7 (Google Apps Script)
 *
 * Installation (3 minutes) :
 * 1. Ouvre https://script.google.com avec ton compte Gmail
 * 2. Nouveau projet -> colle ce code dans Code.gs
 * 3. Remplis WORKER_URL, INGEST_SECRET et SMS_ALIAS ci-dessous
 * 4. Exécute une première fois la fonction `setupTrigger()` (et accepte les permissions Gmail)
 *    -> Le script tournera automatiquement toutes les 5 minutes dans le cloud Google !
 */

const CONFIG = {
  // Remplace par l'URL de ton Cloudflare Worker après déploiement :
  WORKER_URL: 'https://colis-tracker.TON-SOUS-DOMAINE.workers.dev',

  // Doit correspondre au secret INGEST_SECRET configuré sur Cloudflare :
  INGEST_SECRET: 'REMPLACER_PAR_TON_INGEST_SECRET',

  // Alias Gmail utilisé par MacroDroid pour transférer les SMS (optionnel) :
  SMS_ALIAS: 'ton-email+colis@gmail.com',

  // Adresse secondaire transférée (optionnel, ex. Hotmail -> applique le libellé Hotmail)
  FORWARDED_FROM_EMAIL: '',

  // Rangement automatique de la boîte Gmail
  AUTO_LABEL_PARCELS: 'Colis',
  AUTO_LABEL_SMS: 'SMS-Colis',
  AUTO_ARCHIVE_SMS: true, // Archive automatiquement les SMS transférés pour ne pas encombrer la boîte de réception
  AUTO_LABEL_FORWARDED: 'Hotmail',

  // Fenêtre de scan (3 jours pour rattraper facilement les fils de discussion mis à jour)
  LOOKBACK_QUERY: 'newer_than:3d',

  // Max de threads scannés par exécution
  MAX_THREADS: 40,
};

const PARCEL_QUERY = [
  CONFIG.LOOKBACK_QUERY,
  '(',
  [
    'to:' + CONFIG.SMS_ALIAS,
    'subject:"[SMS-COLIS]"',
    'colis',
    'livraison',
    'expédié',
    'expédiée',
    'expédition',
    '"numéro de suivi"',
    '"suivi de colis"',
    '"point relais"',
    'locker',
    'casier',
    '"code de retrait"',
    'colissimo',
    'chronopost',
    '"mondial relay"',
    'dpd',
    'dhl',
    'ups',
    'gls',
    'fedex',
    'laposte',
    '"colis privé"',
    '"relais colis"',
    '"vinted go"',
    'shop2shop',
    'shipped',
    '"out for delivery"',
    'tracking',
    'subject:commande',
    'subject:order',
  ].join(' OR '),
  ')',
  '-from:seloger',
  '-from:deliveroo',
  '-from:ubereats',
  '-from:googleplay-noreply',
  '-from:sippdelivery',
  '-in:trash',
  '-in:spam',
].join(' ');

function getOrCreateLabel(name) {
  if (!name) return null;
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function organizeForwardedInbox() {
  if (!CONFIG.FORWARDED_FROM_EMAIL || !CONFIG.AUTO_LABEL_FORWARDED) return;
  const label = getOrCreateLabel(CONFIG.AUTO_LABEL_FORWARDED);
  if (!label) return;
  const threads = GmailApp.search(
    CONFIG.LOOKBACK_QUERY + ' to:' + CONFIG.FORWARDED_FROM_EMAIL + ' -label:' + CONFIG.AUTO_LABEL_FORWARDED,
    0,
    30
  );
  for (const t of threads) {
    t.addLabel(label);
  }
}

function syncRecentEmails() {
  if (CONFIG.WORKER_URL.includes('TON-SOUS-DOMAINE')) {
    throw new Error('Configure CONFIG.WORKER_URL et CONFIG.INGEST_SECRET avant de lancer le script.');
  }

  organizeForwardedInbox();

  const parcelLabel = getOrCreateLabel(CONFIG.AUTO_LABEL_PARCELS);
  const smsLabel = getOrCreateLabel(CONFIG.AUTO_LABEL_SMS);

  const props = PropertiesService.getScriptProperties();
  const seenRaw = props.getProperty('PROCESSED_IDS') || '[]';
  let seenIds = [];
  try {
    seenIds = JSON.parse(seenRaw);
  } catch (e) {
    seenIds = [];
  }
  const seenSet = new Set(seenIds);

  const threads = GmailApp.search(PARCEL_QUERY, 0, CONFIG.MAX_THREADS);
  let sentCount = 0;

  for (const thread of threads) {
    const messages = thread.getMessages();
    for (const msg of messages) {
      const msgId = msg.getId();
      if (seenSet.has(msgId)) continue;

      const to = (msg.getTo() || '').toLowerCase();
      const subject = msg.getSubject() || '';
      const sender = msg.getFrom() || '';
      const isSms = to.includes('+colis@') || subject.includes('[SMS-COLIS]');

      const plainBody = (msg.getPlainBody() || '').trim();
      const body = plainBody.slice(0, 8000);

      const endpoint = CONFIG.WORKER_URL.replace(/\/$/, '') + (isSms ? '/api/ingest/sms' : '/api/ingest/email');
      const payload = {
        source: isSms ? 'sms' : 'email',
        external_id: 'gmail_' + msgId,
        sender: sender,
        subject: subject,
        body: body,
        received_at: msg.getDate().toISOString(),
      };

      const resp = UrlFetchApp.fetch(endpoint, {
        method: 'post',
        contentType: 'application/json',
        headers: {
          Authorization: 'Bearer ' + CONFIG.INGEST_SECRET,
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true,
      });

      const code = resp.getResponseCode();
      if (code >= 200 && code < 300) {
        seenSet.add(msgId);
        seenIds.push(msgId);
        sentCount++;

        const text = resp.getContentText();
        let resJson = {};
        try {
          resJson = JSON.parse(text);
        } catch (e) {}

        // Rangement automatique dans Gmail
        if (isSms) {
          if (smsLabel) thread.addLabel(smsLabel);
          if (CONFIG.AUTO_ARCHIVE_SMS) thread.moveToArchive();
        }
        if ((resJson.status === 'created' || resJson.status === 'updated') && parcelLabel) {
          thread.addLabel(parcelLabel);
        }

        Logger.log('OK [' + code + '] ' + subject + ' -> ' + text.slice(0, 180));
      } else {
        Logger.log('ERR [' + code + '] ' + subject + ' -> ' + resp.getContentText().slice(0, 200));
      }
    }
  }

  if (seenIds.length > 1500) {
    seenIds = seenIds.slice(seenIds.length - 1500);
  }
  props.setProperty('PROCESSED_IDS', JSON.stringify(seenIds));
  Logger.log('Sync terminée : ' + sentCount + ' nouveau(x) message(s) envoyé(s).');
}

function setupTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (const t of existing) {
    if (t.getHandlerFunction() === 'syncRecentEmails') {
      ScriptApp.deleteTrigger(t);
    }
  }
  ScriptApp.newTrigger('syncRecentEmails').timeBased().everyMinutes(5).create();
  syncRecentEmails();
}

function resetProcessedCache() {
  PropertiesService.getScriptProperties().deleteProperty('PROCESSED_IDS');
}
