# ColisTrack — Tracker de colis 100 % Full Cloud (0 €/mois)

Application web mobile-first (PWA) + backend serverless **Cloudflare Workers + D1** qui centralise automatiquement tous tes colis depuis :
* **Tes boîtes mail** (Gmail + éventuelles autres boîtes transférées → collecté 24/7 via Google Apps Script)
* **Tes SMS Android** (via MacroDroid par mail `+colis` ou webhook HTTP direct)
* **Un méta-agrégateur gratuit d'APIs transporteurs** avec gestion intelligente des quotas :
  1. **API La Poste Suivi v2** (gratuite, prioritaire pour Colissimo / Chronopost / La Poste)
  2. **17TRACK API** (100 colis gratuits / mois pour Mondial Relay, DPD, DHL, UPS, GLS, FedEx, Colis Privé…)
  3. **Ship24 API** (10 colis gratuits / mois en renfort automatique)
  4. **Repli gracieux** sur l'IA Gemini (mails/SMS + liens directs transporteurs, notamment pour Amazon Logistics)

---

## Déploiement Full Cloud (10 min)

### 1. Créer un compte Cloudflare (gratuit, sans CB) & se connecter
```bash
npm install
npx wrangler login
```

### 2. Créer la base de données SQLite D1
```bash
npx wrangler d1 create colis-tracker-db
```
Copie le `database_id` affiché par la commande et colle-le dans `wrangler.toml` (à la place de `00000000-0000-0000-0000-000000000000`).

Puis applique le schéma en production :
```bash
npm run db:migrate:remote
```

### 3. Configurer les secrets essentiels
```bash
# Mot de passe / PIN pour protéger ton site sur Android & Mac
npx wrangler secret put APP_PASSWORD

# Clé secrète aléatoire partagée avec Google Apps Script & MacroDroid
npx wrangler secret put INGEST_SECRET

# Clé API Google AI Studio (gratuite : https://aistudio.google.com/apikey)
npx wrangler secret put GEMINI_API_KEY
```

### 4. Déployer le site + backend en ligne

**Option A — Depuis ton terminal :**
```bash
npm run deploy
```

**Option B — Déploiement automatique via GitHub (Cloudflare Workers Builds) :**
1. Pousse ce dépôt sur GitHub.
2. Dans le dashboard Cloudflare → **Workers & Pages** → **Create** → **Import a repository**.
3. Configure :
   * **Build command** : `npm run build:web`
   * **Deploy command** : `npx wrangler deploy`
4. Ajoute les secrets (`APP_PASSWORD`, `INGEST_SECRET`, `GEMINI_API_KEY`) dans **Settings → Variables and Secrets**.

Cloudflare te donne aussitôt ton URL HTTPS publique (ex. `https://colis-tracker.ton-pseudo.workers.dev`).
Sur Android (Chrome), ouvre cette URL → menu `⋮` → **Ajouter à l'écran d'accueil** pour l'installer comme une vraie application !

### 5. Activer le monitoring continu 24/7
* **Mails** : copie `integrations/google-apps-script/Code.gs` dans https://script.google.com, renseigne `WORKER_URL`, `INGEST_SECRET` et `SMS_ALIAS`, puis exécute `setupTrigger()` une fois.
* **SMS Android** : suis `integrations/macrodroid/SETUP.md`.

---

## Activer les APIs transporteurs gratuites (optionnel, à tout moment)

Tu peux les ajouter une par une sans rien redéployer :

1. **API La Poste Suivi v2 (Colissimo / Chronopost / La Poste — gratuit)**
   * Crée un compte sur https://developer.laposte.fr et active l'API **Suivi v2**.
   * `npx wrangler secret put LAPOSTE_API_KEY`
2. **17TRACK (100 colis gratuits/mois)**
   * Crée un compte sur https://api.17track.net et récupère ta clé API.
   * `npx wrangler secret put SEVENTEENTRACK_API_KEY`
   * Dans le portail 17TRACK, configure l'URL de webhook : `https://TON-URL.workers.dev/api/webhooks/17track`
3. **Ship24 (10 colis gratuits/mois en renfort)**
   * Crée un compte sur https://www.ship24.com → API Keys.
   * `npx wrangler secret put SHIP24_API_KEY`
   * *(Optionnel)* Webhook `https://TON-URL.workers.dev/api/webhooks/ship24` + `npx wrangler secret put SHIP24_WEBHOOK_SECRET`

---

## Développement local

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```
Ouvre http://127.0.0.1:8787 pour tester l'application complète en local avec une base SQLite D1 locale.
