# Sécurité — ce qui a changé et comment le mettre en ligne

Branche : `security/real-auth`

Ce document explique, sans jargon, ce qui n'allait pas, ce qui a été corrigé,
et ce qu'il reste à faire au moment du déploiement. **Rien n'est encore en
ligne** : les modifications sont sur une branche, la base de production et ses
règles n'ont pas été touchées.

---

## 1. Ce qui n'allait pas

### Trou n°1 — les données étaient lisibles sans se connecter

- `GET /api/cheques`, `/api/fournisseurs`, `/api/budget`, `/api/notifications`
  et `/api/rapport` répondaient **sans aucun contrôle de connexion**. Vérifié
  sur l'application en ligne : `curl https://…/api/cheques` renvoyait les
  chèques, sans jeton ni mot de passe.
- Les règles Firestore du dépôt (`firestore.rules`) disaient
  `allow read, write: if true` : **tout était ouvert**. Avec la clé API
  publique du projet (`firebase-applet-config.json`, présente dans le dépôt
  public), une requête Firestore sans authentification renvoyait bien les
  collections `cheques`, `fournisseurs`, `users`, `budgets`, `auditLog` et
  `notifications`. La collection `users` contenait les empreintes bcrypt des
  trois mots de passe — de quoi les retrouver hors ligne.
- Les photos de chèques étaient servies depuis un dossier public `/uploads`.

### Trou n°2 — les mots de passe étaient écrits dans le code de la page

- `src/components/LoginModal.tsx` : trois boutons « Comptes d'accès rapide »
  contenaient les mots de passe en clair, et le fichier JavaScript envoyé au
  navigateur les contenait donc aussi (vérifié sur la version en ligne).
- `server/db.ts` : les mêmes mots de passe servaient à créer les comptes.
- `mobil/index.html` et `public/index.html` : mêmes boutons, mêmes mots de
  passe en clair.

### Trou n°3 — trouvé en lisant le code, plus grave que les deux autres

Le jeton de connexion renvoyé au navigateur était
`base64({id, username})`, **sans signature ni expiration**. N'importe qui
pouvait le fabriquer :

```
Authorization: Bearer <base64 de {"id":1,"username":"gerant3"}>
```

Testé sur l'application en ligne avec la seule requête `/api/me` (lecture,
aucune modification) : le serveur a répondu `200` avec l'identité de
l'administratrice. Autrement dit, il n'était même pas nécessaire de connaître
un mot de passe pour entrer en admin.

---

## 2. Ce qui a été corrigé sur la branche

| Fichier | Changement |
| --- | --- |
| `firestore.rules` | `allow read, write: if false`. Plus aucun accès direct depuis un navigateur. |
| `server/db.ts` | Passé du SDK Web `firebase/firestore` au **SDK Admin** (`firebase-admin`), qui s'authentifie avec le compte de service. C'est ce qui permet de fermer les règles sans casser l'application. |
| `server/db.ts` | Plus aucun mot de passe dans le code. Le premier compte se crée depuis les variables d'environnement `ADMIN_*` / `GERANT1_*` / `GERANT2_*`, et uniquement si la base est vide. |
| `server/db.ts` | Le démarrage échoue franchement si Firestore est inaccessible, au lieu de continuer avec une liste de chèques vide. |
| `server.ts` | Jeton **signé HMAC-SHA256**, avec expiration (12 h) et empreinte du mot de passe : changer un mot de passe invalide les jetons déjà émis. |
| `server.ts` | `AUTH_SECRET` obligatoire en production (refus de démarrer sans lui). Plus de secret par défaut dans le code. |
| `server.ts` | `isAuthenticated` ajouté sur chèques, fournisseurs, budget, notifications, rapport, photos. |
| `server.ts` | `express-session` supprimé (plus de cookie de session, plus de magasin en mémoire). |
| `server.ts` | Limitation des tentatives de connexion (8 essais / 15 min / IP + utilisateur). |
| `server.ts` | CORS restreint à la même origine et à `APP_URL` (avant : `origin: true`). |
| `server.ts` | En-têtes de sécurité de base, limite de 1 Mo sur le JSON, upload limité à 5 Mo et aux images. |
| `server.ts` | Nouvelles routes `POST /api/me/password` et `POST /api/users/:id/password`. |
| `src/components/LoginModal.tsx` | Boutons d'accès rapide supprimés. |
| `mobil/index.html`, `public/index.html` | Boutons et `fillLogin(...)` supprimés ; échappement HTML des valeurs affichées. |
| `src/api.ts` | Toutes les requêtes passent par `authedFetch` : un `401` ramène proprement à l'écran de connexion. Photos et sauvegarde téléchargées avec le jeton. |
| `src/components/ChangePasswordModal.tsx` (nouveau) | Chacun peut changer son mot de passe ; l'administratrice peut réinitialiser celui des autres. |
| `firebase.json` (nouveau) | Permet de publier les règles sur la base nommée. |

Rôles conservés : Hiba = admin, Brahim et Anas = gérant. Les trois comptes
existants restent en place ; seuls leurs mots de passe doivent être changés.

---

## 3. Ce qu'il faut faire pour mettre en ligne

À faire **dans cet ordre**. L'ordre compte : fermer les règles avant que le
serveur ait les bons identifiants bloquerait l'application.

### Étape 1 — Un secret de signature

Dans Google Cloud, service Cloud Run, variables d'environnement :

```
AUTH_SECRET = <résultat de : openssl rand -hex 32>
```

Sans cette variable, le serveur refuse de démarrer (volontairement).

### Étape 2 — Vérifier les droits du serveur sur Firestore

Le compte de service utilisé par Cloud Run doit pouvoir lire et écrire
Firestore : rôle **Cloud Datastore User** (ou Editor) sur le projet
`buoyant-tangent-g7dgj`. Sur beaucoup de projets, le compte par défaut l'a
déjà. Sans ce droit, le nouveau serveur ne démarrera pas — c'est voulu, mieux
vaut une erreur claire qu'un écran vide.

### Étape 3 — Déployer le code

Déployer la branche. Vérifier ensuite, dans l'ordre :

1. l'écran de connexion s'affiche sans les boutons d'accès rapide ;
2. la connexion avec un vrai mot de passe fonctionne ;
3. les chèques s'affichent (les 5 existants) ;
4. une photo de chèque s'ouvre ;
5. `curl https://…/api/cheques` **sans jeton** répond `401`.

### Étape 4 — Publier les règles Firestore

Seulement quand l'étape 3 est validée :

```
firebase deploy --only firestore:rules
```

(ou, dans la console Firebase, coller le contenu de `firestore.rules`).
Le fichier `firebase.json` indique déjà la base nommée.

Contrôle : la même requête Firestore qu'avant doit maintenant répondre
`403 PERMISSION_DENIED`.

### Étape 5 — Changer les trois mots de passe

Les anciens mots de passe ont circulé en clair sur Internet : ils sont
considérés comme perdus.

- Hiba : bouton « clé » en haut à droite, puis « Changer mon mot de passe ».
- Brahim et Anas : soit ils le font eux-mêmes, soit Hiba le fait depuis
  Administration → icône clé à côté du compte.

Minimum 10 caractères, et différent de l'ancien.

---

## 4. Risques à connaître

- **Se faire enfermer dehors.** Si `AUTH_SECRET` manque ou si le compte de
  service n'a pas accès à Firestore, l'application ne démarre pas du tout
  (erreur visible dans les journaux Cloud Run, pas un écran vide). Le retour
  arrière consiste à redéployer la révision précédente.
- **Retour arrière et règles.** Si on revient au code d'avant alors que les
  règles sont fermées, l'ancien code ne pourra plus rien écrire. Un retour
  arrière doit donc inclure la restauration des anciennes règles (elles sont
  dans l'historique git). Ne jamais laisser `allow read, write: if true`
  en place : c'est la porte ouverte.
- **Les photos ne sont pas vraiment stockées.** Elles sont écrites sur le
  disque local de Cloud Run, qui est effacé à chaque redéploiement (et
  différent d'une instance à l'autre). Ce n'était pas demandé ici, mais à
  terme il faudra les mettre dans Cloud Storage, sinon des photos
  disparaîtront.
- **Sauvegardes internes.** Même problème : les fichiers de sauvegarde sont
  sur le disque local. Le téléchargement JSON, lui, fonctionne.
- **Pas encore compilé.** Les fichiers serveur ont été vérifiés
  syntaxiquement, mais `npm install` n'a pas pu aboutir dans cet
  environnement : lancer `npm install && npm run build` avant de déployer.
- **Les mots de passe restent dans l'historique git.** Ils ont été supprimés
  du code, mais restent visibles dans les anciens commits du dépôt public.
  C'est pour cela que l'étape 5 (changer les mots de passe) est obligatoire.

---

## 5. Mise à jour du 25 décembre — contrainte réelle du projet

Le projet `buoyant-tangent-g7dgj` est un projet **Google Cloud Starter Tier**
(géré par Google, créé par AI Studio). Conséquences vérifiées :

- On ne peut pas y ajouter de variables d'environnement au service Cloud Run :
  l'ancienne source du service a été supprimée du bucket, et toute mise à jour
  du service est refusée (`No object found in the specified source location`).
- On ne peut pas y activer Cloud Build, ni écrire dans le bucket de sources, ni
  créer de compte de service : seul AI Studio peut publier une nouvelle version.
  La publication se fait donc depuis l'application AI Studio (Build → Publier),
  après avoir récupéré la branche depuis GitHub.

En conséquence, `AUTH_SECRET` n'est pas obligatoire pour démarrer : au démarrage
le serveur prend, dans cet ordre,

1. `AUTH_SECRET` (ou `SESSION_SECRET`) s'il est présent et assez long ;
2. sinon un secret stable stocké dans Firestore, document `config/authSecret`,
   créé au premier démarrage (le SDK Admin ignore les règles, la collection
   reste donc inaccessible depuis un navigateur) ;
3. sinon un secret aléatoire (les sessions ne survivent pas au redémarrage).

Les jetons restent signés dans tous les cas : l'ancien jeton `base64` falsifiable
ne revient pas. Dès que la variable `AUTH_SECRET` pourra être ajoutée au service
(projet Cloud payant), elle reprendra la priorité automatiquement.
