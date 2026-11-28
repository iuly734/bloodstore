# BLOOD STORE — site + système de commande

Boutique (FR/AR), panier, commande sans compte, paiement à la livraison, espace admin `/admin`, notifications e-mail et WhatsApp/SMS.
Aucune dépendance npm : il suffit de **Node.js 18 ou plus**.

## Lancer en local
1. `cp .env.example .env`, puis éditez `.env` (au minimum `ADMIN_PASSWORD`).
2. `node server.js`
3. Boutique : http://localhost:3000 — Admin : http://localhost:3000/admin

## Ce qui fonctionne (testé)
- Panier (quantités, total automatique, conservé sur l'appareil), fenêtre « Continuer mes achats / Aller au panier ».
- Formulaire Prénom, Nom, Téléphone, Adresse + récapitulatif + total avant confirmation.
- Le serveur **recalcule le total à partir de `products.json`** (les prix du navigateur ne sont jamais crus).
- Commandes enregistrées dans `data/orders.json`, visibles dans `/admin` (statuts, recherche, export CSV).
- Espace admin protégé par mot de passe (session signée, essais limités).

## Ce que VOUS devez connecter (non testé avec de vrais comptes)
Les envois sont codés mais n'ont pas pu être testés ici sans vos identifiants. Après configuration, ouvrez `/admin` et cliquez **« Tester les notifications »** : chaque canal affiche « envoyé » ou l'erreur exacte.

| Besoin | Service | À fournir (dans `.env`) |
|---|---|---|
| E-mail récapitulatif | Resend (gratuit) | `RESEND_API_KEY`, `OWNER_EMAIL` (avec l'adresse e-mail de votre compte Resend, l'expéditeur par défaut fonctionne ; pour un autre expéditeur, vérifiez un domaine) |
| WhatsApp gratuit | CallMeBot | `CALLMEBOT_PHONE`, `CALLMEBOT_APIKEY` (obtenue en activant le bot depuis votre WhatsApp, voir callmebot.com) |
| WhatsApp/SMS professionnel | Twilio (payant) | `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_FROM`, `TWILIO_TO` |

Si un canal n'est pas configuré, il est ignoré ; la commande est toujours enregistrée.

## Si « Serveur non connecté » / « Serveur injoignable » s'affiche
Ce message signifie que la page est ouverte **sans le serveur Node** (fichier `index.html` ouvert directement, aperçu publié, hébergement statique). Le compte client, les codes SMS et les commandes passent par `server.js` : le site doit être servi par lui. En local : double-clic sur `start.bat` (Windows) ou `node server.js`, puis ouvrez http://localhost:3000. En ligne : hébergez le dossier complet sur un service Node (fichiers `render.yaml` et `Dockerfile` fournis, non testés sans votre compte). Dans `/admin`, le bouton « État des services » montre si le SMS est configuré.

## Comptes clients (téléphone + code SMS)
Inscription et connexion par numéro de téléphone avec code à 6 chiffres (valable 10 min, 5 essais, envois limités). L'achat **sans compte** reste possible.
Chaque demande génère un **code aléatoire unique** envoyé uniquement au numéro saisi (normalisé en +212…), valable 10 min, 5 essais, 1 envoi toutes les 30 s par numéro.
Deux modes Twilio : **Twilio Verify** (recommandé : renseignez `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_VERIFY_SID`) ou SMS classique (`SMS_FROM` ou `TWILIO_MESSAGING_SID`). Un compte d'essai Twilio n'envoie qu'aux numéros que vous avez vérifiés ; pour tous les clients il faut un compte activé avec l'envoi vers le Maroc autorisé. Testez ensuite dans `/admin` avec « Tester le SMS ».
Il faut un compte **Twilio** avec un numéro ou un « Messaging Service » capable d'envoyer des SMS au Maroc : renseignez `TWILIO_SID`, `TWILIO_TOKEN` et `SMS_FROM` (ou `TWILIO_MESSAGING_SID`). Tant que ce n'est pas fait, le site affiche « service SMS pas encore disponible » (aucun faux code n'est envoyé). Pour tester en local sans SMS : `SMS_DEV_MODE=1` (le code s'affiche dans la console du serveur).
Les clients sont enregistrés dans `data/customers.json` (à sauvegarder avec `orders.json`).

## Contact boutique
Téléphone / WhatsApp affichés sur le site : +212 725 794 956 (Marrakech et Agadir). Mettez ce numéro dans `CALLMEBOT_PHONE` (ou `TWILIO_TO`) si c'est lui qui doit recevoir les commandes sur WhatsApp ; l'adresse e-mail de réception (`OWNER_EMAIL`) est à renseigner.

## Mettre en ligne
Il faut un hébergeur qui fait tourner Node en continu (VPS, Render, Railway, Fly.io…) avec **un disque persistant** pour `DATA_DIR` (sinon les commandes disparaissent à chaque redéploiement), un nom de domaine et HTTPS. Sauvegardez régulièrement `data/orders.json`.

## Gérer produits et prix
Modifiez `products.json` (prix, ancien prix barré, `status` : `in`, `low`, `out`). Les changements sont pris en compte sans redémarrage. Les textes, images et descriptions restent dans `public/index.html` ; un éditeur de produits dans l'admin est l'étape suivante.

## Limites actuelles
- Pas de frais de livraison (aucun montant défini) : le total = somme des articles.
- Données dans un fichier JSON : suffisant pour démarrer, à remplacer par une vraie base si le volume grandit.
- Pas de paiement en ligne ni de comptes clients (non demandés).
