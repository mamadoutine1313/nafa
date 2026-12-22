# NAFA SaaS

Application web de comptabilité en partie double pour TPE et PME de l’espace OHADA. Les écritures suivent le plan de comptes SYSCOHADA révisé fourni par le projet (96 comptes). L’interface est en français et les montants sont affichés en FCFA.

## Fonctionnalités

- Saisie d’opérations en langage naturel et génération d’écritures équilibrées.
- Moteur de règles déterministe en priorité ; un service IA facultatif peut aider lorsque les règles ne reconnaissent pas une opération. Les résultats IA sont validés avant enregistrement.
- Authentification par entreprise : chaque compte crée son propre espace et son plan de comptes. Les API métier exigent une session.
- Tableau de bord, journal des écritures, soldes de trésorerie et indicateurs.
- Rapports filtrés par exercice : balance générale et compte de résultat pour l’année sélectionnée ; bilan Actif / Passif arrêté au 31 décembre de cette année.
- Export annuel des lignes d’écriture en CSV séparé par des points-virgules, avec des colonnes de correspondance courantes pour Sage.
- Espace cabinet comptable : un dirigeant peut autoriser un compte NAFA existant à gérer son dossier, et l’expert peut basculer entre ses entreprises clientes.

> Les écritures créées depuis l’application sont datées du jour de leur saisie. Les rapports annuels s’appuient sur cette date comptable (`entry_date`). L’export Sage est un CSV de correspondance : le modèle, le code journal et les formats de date/montant doivent être vérifiés selon la version et le paramétrage Sage utilisés.

## Prérequis

- Node.js 22 ou version compatible avec les dépendances du projet.
- Docker avec le plugin Docker Compose.
- Un fichier `.env` local, créé à partir de `.env.example`.

## Installation et lancement local

Depuis la racine du dépôt :

```powershell
Copy-Item .env.example .env
```

Modifiez `.env` et remplacez `POSTGRES_PASSWORD` ainsi que le mot de passe correspondant dans `DATABASE_URL` par le même secret. Gardez `.env` privé et ne le commitez pas. Les valeurs par défaut utilisent PostgreSQL sur le port `55432` de la machine hôte et l’application sur le port `5000`.

```powershell
npm install
docker compose up -d postgres
npm run init-db
npm start
```

Ouvrez ensuite [http://localhost:5000](http://localhost:5000), puis créez un compte depuis l’écran de connexion. L’inscription demande le nom du responsable, le nom de l’entreprise, une adresse e-mail et un mot de passe d’au moins 12 caractères.

Docker Compose ne lance que PostgreSQL. Le serveur Node.js est lancé séparément sur la machine hôte avec `npm start`.

## Configuration

Les principales variables sont documentées dans `.env.example` :

| Variable | Rôle |
| --- | --- |
| `PORT` | Port HTTP de l’application (5000 par défaut) |
| `NODE_ENV` | En `production`, active le cookie de session `Secure` ; utiliser HTTPS |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT` | Configuration du conteneur PostgreSQL |
| `DATABASE_URL` | URL de connexion PostgreSQL utilisée par l’application |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Fournisseur IA facultatif Google Gemini |
| `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` | Fournisseur IA facultatif Anthropic Claude |

Sans clé IA, le moteur déterministe reste disponible. Les modèles peuvent être changés via les variables d’environnement ; les valeurs d’exemple de `.env.example` sont celles configurées dans le dépôt.

## Commandes

```powershell
npm start                 # Démarrer le serveur web
npm run init-db            # Créer ou mettre à jour le schéma PostgreSQL
npm test                   # Lancer les tests unitaires et API
npm run test:nlp           # Lancer les tests NLP
npm run migrate:sqlite     # Importer une ancienne base SQLite vers PostgreSQL
```

Pour arrêter PostgreSQL sans supprimer ses données :

```powershell
docker compose stop postgres
```

Les données PostgreSQL persistent dans le volume Docker `nafa-postgres-data`. Ne supprimez pas ce volume si vous souhaitez les conserver.

## Rapports et export

Dans l’onglet **Rapports**, choisissez une année. Le compte de résultat et la balance sont filtrés du 1er janvier au 31 décembre ; le bilan reprend les mouvements jusqu’à la date de clôture. Les écritures datées d’une autre année ne sont pas incluses dans le compte de résultat de l’année sélectionnée.

Le bouton **Exporter les écritures pour Sage** télécharge les lignes de l’exercice choisi en CSV UTF-8, séparateur `;`. Chaque ligne contient le journal, le numéro de pièce/écriture, la date, le compte, le libellé, le débit et le crédit. Confirmez le format d’import dans Sage avant de charger le fichier dans une comptabilité de production.

## API principale

Toutes les routes ci-dessous nécessitent une session, sauf `/api/health` et les routes d’authentification.

| Route | Description |
| --- | --- |
| `GET /api/health` | Vérification de disponibilité |
| `POST /api/auth/register` / `POST /api/auth/login` / `POST /api/auth/logout` | Inscription et gestion de session |
| `GET /api/dashboard/stats` | Indicateurs du tableau de bord |
| `GET /api/entries?limit=&offset=` | Journal paginé |
| `POST /api/messages` | Analyser et enregistrer une opération |
| `GET /api/reports/trial-balance?start=AAAA-MM-JJ&end=AAAA-MM-JJ` | Balance générale sur une période |
| `GET /api/reports/income-statement?start=AAAA-MM-JJ&end=AAAA-MM-JJ` | Compte de résultat sur une période |
| `GET /api/reports/balance-sheet?as_of=AAAA-MM-JJ` | Bilan à une date de clôture |
| `GET /api/exports/sage?start=AAAA-MM-JJ&end=AAAA-MM-JJ` | Export CSV des écritures d’une période |

Les identifiants de l’entreprise sont déterminés par la session, pas par un identifiant fourni par le navigateur. Les sessions sont stockées côté serveur ; le cookie est `HttpOnly` et `SameSite=Strict`, et dure 12 heures.

## Structure du projet

- `src/server.js` : serveur Express, API, rapports et export.
- `src/postgres-db.js` : schéma, accès et écritures PostgreSQL.
- `src/accounting-engine.js` : règles comptables déterministes.
- `src/ai-fallback.js` : fournisseurs IA facultatifs et validation de leurs résultats.
- `src/auth.js` : inscription, authentification et sessions.
- `src/syscohada.js` : plan de comptes.
- `public/index.html` : interface HTML, CSS et JavaScript sans étape de compilation.
- `tests/`, `test_nlp_eval.js` : tests unitaires, API et scénarios NLP.

## Espace commercial (socle initial)

## Cabinet comptable

Le dirigeant autorise son expert depuis **Mon Entreprise & TVA**, avec l’adresse e-mail d’un compte NAFA déjà créé. Le titulaire de ce compte retrouve les dossiers partagés dans le sélecteur d’entreprise et l’onglet **Cabinet comptable**. L’autorisation donne accès aux données et opérations comptables de l’entreprise; les informations légales, les accès du cabinet et l’abonnement restent réservés au dirigeant. Le dirigeant peut révoquer l’accès depuis le même écran. La révocation invalide immédiatement les sessions de l’expert qui consultent ce dossier.

À l’inscription, le titulaire doit accepter les conditions versionnées (2026-12). NAFA crée l’entreprise et son plan comptable, puis envoie un lien de confirmation valable 24 heures. La validation déclenche un essai de 30 jours, unique pour l’adresse e-mail. En développement sans Resend, l’API retourne le lien dans `developmentVerificationUrl`; ce comportement n’existe pas en production. Pour l’envoi réel, renseignez `RESEND_API_KEY`, `EMAIL_FROM` et `APP_BASE_URL`. Le domaine expéditeur doit être validé chez Resend.

Depuis l’écran de connexion, **Mot de passe oublié ?** envoie un lien de réinitialisation à l’adresse du compte confirmé. Le lien expire après une heure, ne s’utilise qu’une seule fois et la demande est limitée à cinq par minute et par adresse IP. En développement, l’API peut renvoyer `developmentResetUrl`; en production, le lien est transmis uniquement par e-mail. Après modification, toutes les sessions existantes du compte sont révoquées.

Routes concernées : `POST /api/auth/forgot-password` (corps `{ "email": "..." }`) et `POST /api/auth/reset-password` (corps `{ "token": "...", "password": "..." }`). Le nouveau mot de passe doit contenir au moins 12 caractères.

L’onglet **Abonnement** propose l’essai gratuit de 30 jours, la formule mensuelle à 5 000 FCFA et la formule annuelle à 50 000 FCFA (prix de référence 60 000 FCFA). Le paiement Wave passe directement par Wave Business Checkout : configurez `WAVE_API_KEY` et une valeur HTTPS publique pour `APP_BASE_URL` (un tunnel HTTPS est nécessaire en local). NAFA vérifie l’état de la session directement auprès de l’API Wave avant activation. Aucun renouvellement automatique n’est effectué; l’abonnement payant est valable 30 ou 365 jours. La documentation publique de Wave Checkout consultée ne décrit pas de bac à sable; ne testez pas avec une clé de production si vous ne souhaitez pas encaisser un vrai paiement. Le paiement par carte n’est pas activé : il faut identifier la banque ou passerelle bancaire et intégrer son API avant de l’annoncer comme disponible.

Après expiration ou suspension, les fonctions comptables sont bloquées, mais les routes commerciales et superadministrateur restent disponibles. L’espace privé **Diwaane** est accessible directement sur `/diwaane` et n’a aucun lien de navigation dans NAFA. Ajoutez les adresses de l’équipe dans `PLATFORM_ADMIN_EMAILS`, séparées par des virgules; chaque membre doit avoir un compte NAFA actif. `PLATFORM_OWNER_EMAIL` reste accepté comme accès historique. Chaque API vérifie la session et l’adresse autorisée côté serveur.

Diwaane regroupe les indicateurs globaux, les entreprises, les utilisateurs, les paiements, les demandes de changement d’offre, le catalogue des offres, l’attribution/révocation d’accès d’un utilisateur à plusieurs entreprises et les visibilités fonctionnelles par compte ou entreprise. Les administrateurs peuvent suspendre/rétablir une entreprise ou un utilisateur et traiter les demandes d’offre. Les décisions et modifications sont inscrites au journal d’audit. Les remboursements restent disponibles pour les paiements Wave confirmés. Un remboursement ne révoque pas automatiquement l’abonnement.

Les entreprises peuvent transmettre une demande de changement d’offre depuis **Abonnement**; l’équipe la voit dans Diwaane et peut l’approuver ou la refuser. L’approbation active la formule et sa durée définies dans le catalogue. Le prix et la durée des formules actives pilotent aussi les paiements Wave.

Les pages [conditions d’utilisation](./public/conditions-utilisation.html) et [politique de confidentialité](./public/politique-confidentialite.html) constituent une première base produit et doivent être adaptées aux obligations contractuelles et de protection des données applicables avant une commercialisation publique. Les comptes préexistants sont considérés comme vérifiés lors de l’ajout de la colonne; ils ne reçoivent pas automatiquement de période d’essai.
