# Intégration SMS Android (MacroDroid)

Tu as **deux options** avec MacroDroid — les deux fonctionnent très bien avec ColisTrack :

## Option 1 — Via l'alias Gmail `ton-email+colis@gmail.com` (zéro config supplémentaire)
Si tu as déjà configuré MacroDroid pour envoyer les SMS vers `ton-email+colis@gmail.com` avec l'objet `[SMS-COLIS] ...` :
* **Rien d'autre à faire !** Le script Google Apps Script (`Code.gs`) repère automatiquement ces mails et les envoie sur `/api/ingest/sms` toutes les 5 minutes.

## Option 2 — Webhook HTTP POST direct (temps réel à la seconde)
Si tu veux que tes SMS apparaissent **instantanément** sur le site (sans attendre le cycle de 5 min de Gmail) :

1. Dans MacroDroid, garde le même déclencheur **SMS reçu** (avec la regex de mots-clés colis) :
   ```regex
   colis|livraison|livré|livreur|relais|casier|locker|retrait|expédié|suivi|tracking|colissimo|chronopost|mondial|dpd|dhl|ups|gls|fedex|la poste|laposte|colis privé|colisprive|amazon|vinted|pickup|shop2shop|commande
   ```
2. Dans **Actions** → **Applications / Web** → **Requête HTTP** :
   * **Méthode** : `POST`
   * **URL** : `https://colis-tracker.TON-SOUS-DOMAINE.workers.dev/api/ingest/sms`
   * **En-tête (Header)** :
     * `Authorization` : `Bearer TON_INGEST_SECRET`
     * `Content-Type` : `application/json`
   * **Corps (Body)** :
     ```json
     {
       "source": "sms",
       "sender": "{sms_name} ({sms_number})",
       "body": "{sms_message}"
     }
     ```
     *(Utilise le bouton "Texte magique" de MacroDroid pour insérer les variables SMS exactes.)*
3. Enregistre et teste en t'envoyant un SMS contenant `colis` — il apparaît sur ColisTrack en moins de 3 secondes !
