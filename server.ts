import express, { Request, Response, NextFunction } from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import crypto from 'crypto';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  initFirebaseDatabase,
  verifyDatabaseAccess,
  getOrCreateStoredAuthSecret,
  checkPassword,
  checkPasswordPolicy,
  hashPassword,
  getAllUsers,
  findUserByUsername,
  addUserToDb,
  updateUserInDb,
  deleteUserFromDb,
  getAllCheques,
  addChequeToDb,
  updateChequeStatusInDb,
  deleteChequeFromDb,
  getAllFournisseurs,
  addFournisseurToDb,
  getBudgetForMonth,
  updateBudgetCapInDb,
  getAuditLogs,
  logAuditAction,
  getNotifications,
  addNotificationToDb,
  getDatabaseBackupData,
  createInternalBackupFile,
  listInternalBackups,
  deleteInternalBackupFile,
  restoreFromBackupData,
  bulkImportCheques,
  bulkImportFournisseurs
} from './server/db';
import { User, Cheque, Fournisseur } from './src/types';

interface AuthUser {
  id: number;
  username: string;
  name: string;
  role: 'admin' | 'gerant';
}

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

// ---------------------------------------------------------------------------
// Jetons de session
// ---------------------------------------------------------------------------
//
// Avant : le jeton renvoyé au navigateur était `base64({id, username})`.
// N'importe qui pouvait le fabriquer (par exemple celui de l'admin) et entrer
// sans mot de passe. Il n'était ni signé, ni daté, ni révocable.
//
// Maintenant : jeton signé HMAC-SHA256 avec une date d'expiration et une
// empreinte du mot de passe en cours. Changer un mot de passe invalide donc
// immédiatement les anciens jetons.
const LEGACY_SESSION_SECRET = 'chez-sahraoui-secret-2026';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 h

// Le secret est résolu au démarrage (voir startServer), dans cet ordre :
//   1. variable d'environnement AUTH_SECRET (ou SESSION_SECRET) si elle est
//      assez longue ;
//   2. sinon un secret stable conservé dans Firestore (collection `config`),
//      créé au premier démarrage. Nécessaire sur Google Cloud Starter Tier, qui
//      ne permet pas d'ajouter des variables d'environnement au service ;
//   3. sinon un secret aléatoire : les sessions ne survivent alors pas à un
//      redémarrage, mais les jetons restent infalsifiables.
// Dans tous les cas, le serveur ne démarre plus avec l'ancien secret par défaut.
let AUTH_SECRET = '';

function validSecret(secret: string): boolean {
  return !!secret && secret.length >= 32 && secret !== LEGACY_SESSION_SECRET;
}

async function loadAuthSecret(): Promise<string> {
  const fromEnv = process.env.AUTH_SECRET || process.env.SESSION_SECRET || '';
  if (validSecret(fromEnv)) return fromEnv;
  if (fromEnv) {
    console.warn(
      '[sécurité] AUTH_SECRET ignoré : trop court (< 32 caractères) ou égal à l’ancienne valeur par défaut.'
    );
  }
  try {
    const stored = await getOrCreateStoredAuthSecret();
    if (stored && validSecret(stored)) {
      console.log('[sécurité] Secret de signature chargé depuis Firestore.');
      return stored;
    }
  } catch (err) {
    console.warn('[sécurité] Lecture du secret dans Firestore impossible :', (err as Error)?.message || err);
  }
  console.warn(
    '[sécurité] Secret de signature aléatoire : les sessions seront perdues à chaque redémarrage.'
  );
  return crypto.randomBytes(32).toString('hex');
}

function requireAuthSecret(): string {
  if (!AUTH_SECRET) throw new Error('Secret de signature non initialisé.');
  return AUTH_SECRET;
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

interface TokenPayload {
  sub: number;
  username: string;
  pv: string;
  exp: number;
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Empreinte courte du hash de mot de passe : sert à invalider les jetons quand
// le mot de passe change, sans jamais exposer le hash lui-même.
function passwordVersion(passwordHash?: string): string {
  return crypto.createHash('sha256').update(passwordHash || 'none').digest('hex').slice(0, 16);
}

function signToken(user: User): string {
  const payload: TokenPayload = {
    sub: user.id,
    username: user.username,
    pv: passwordVersion(user.password),
    exp: Date.now() + TOKEN_TTL_MS
  };
  const body = toBase64Url(JSON.stringify(payload));
  const signature = toBase64Url(crypto.createHmac('sha256', requireAuthSecret()).update(body).digest());
  return `${body}.${signature}`;
}

function verifyToken(token: string): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, signature] = parts;
  const expected = toBase64Url(crypto.createHmac('sha256', requireAuthSecret()).update(body).digest());
  const givenBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (givenBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(givenBuf, expectedBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload || typeof payload.exp !== 'number' || typeof payload.sub !== 'number') return null;
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// Limitation des tentatives de connexion : 8 essais par quart d'heure et par
// couple (adresse IP, nom d'utilisateur), puis blocage temporaire.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;
const loginAttempts = new Map<string, { count: number; first: number; blockedUntil: number }>();

function loginKey(req: Request, username: string): string {
  return `${req.ip || 'inconnu'}|${(username || '').toLowerCase()}`;
}

function isLoginBlocked(key: string): boolean {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (entry.blockedUntil > Date.now()) return true;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return false;
  }
  return false;
}

function registerLoginFailure(key: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.first > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, first: now, blockedUntil: 0 });
    return;
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    entry.blockedUntil = now + LOGIN_WINDOW_MS;
    entry.count = 0;
    entry.first = now;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loginAttempts) {
    if (entry.blockedUntil < now && now - entry.first > LOGIN_WINDOW_MS) loginAttempts.delete(key);
  }
}, 5 * 60 * 1000).unref();

// Consomme le même temps de calcul bcrypt quand le nom d'utilisateur n'existe
// pas, pour que la durée de réponse ne révèle pas quels comptes existent.
let dummyPasswordHash: string | null = null;
async function burnPasswordTime(password: string): Promise<void> {
  if (!dummyPasswordHash) {
    dummyPasswordHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
  }
  await checkPassword(password, dummyPasswordHash);
}

async function startServer() {
  // 1. Initialize Firestore DB
  console.log('🚀 Démarrage de Chez Sahraoui & Synchronisation Firebase Firestore...');
  await initFirebaseDatabase();
  await verifyDatabaseAccess();
  AUTH_SECRET = await loadAuthSecret();

  const app = express();
  const PORT = 3000;

  app.set('trust proxy', 1);

  // CORS : avant, `origin: true` acceptait n'importe quel site avec les
  // cookies. On n'autorise plus que la même origine et APP_URL.
  const configuredOrigin = process.env.APP_URL ? safeOrigin(process.env.APP_URL) : null;
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // même origine / outil en ligne de commande
      if (configuredOrigin && origin === configuredOrigin) return callback(null, true);
      if (process.env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true
  }));

  // En-têtes de sécurité de base (sans dépendance supplémentaire).
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
  });

  app.use(bodyParser.json({ limit: '1mb' }));
  app.use(bodyParser.urlencoded({ extended: true, limit: '1mb' }));

  const uploadsDir = path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_'))
  });
  const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      if (!/^image\//.test(file.mimetype)) {
        return cb(new Error('Seules les images sont acceptées (photo du chèque ou du bon de livraison).'));
      }
      cb(null, true);
    }
  });

  // Lecture de l'utilisateur courant : uniquement à partir du jeton signé.
  // L'utilisateur est relu en base à chaque requête pour que les rôles et les
  // révocations soient toujours à jour.
  function getCurrentUser(req: Request): AuthUser | null {
    const authHeader = req.headers['authorization'] || req.headers['x-auth-token'];
    if (!authHeader || typeof authHeader !== 'string') return null;
    const raw = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!raw) return null;
    const payload = verifyToken(raw);
    if (!payload) return null;
    const user = getAllUsers().find(u => u.id === payload.sub && u.username === payload.username);
    if (!user) return null;
    // Jeton émis avant un changement de mot de passe : refusé.
    if (passwordVersion(user.password) !== payload.pv) return null;
    return { id: user.id, username: user.username, name: user.name, role: user.role };
  }

  function isAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    const user = getCurrentUser(req);
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ error: "Accès réservé à l'administrateur" });
    }
    req.user = user;
    next();
  }

  function isAuthenticated(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    const user = getCurrentUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Non authentifié' });
    }
    req.user = user;
    next();
  }

  // API Routes (Mounted first)
  app.get('/api/health', (req: Request, res: Response) => {
    // Page publique : ne révèle plus l'identifiant du projet Firebase.
    res.json({
      status: 'ok',
      app: 'Chez Sahraoui'
    });
  });

  // Auth routes
  app.post('/api/login', async (req: Request, res: Response) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ success: false, message: 'Nom d’utilisateur et mot de passe requis' });
    }

    const key = loginKey(req, username);
    if (isLoginBlocked(key)) {
      return res.status(429).json({
        success: false,
        message: 'Trop de tentatives de connexion. Réessayez dans quelques minutes.'
      });
    }

    const user = findUserByUsername(username);
    let passwordOk = false;
    if (user && user.password) {
      passwordOk = await checkPassword(password, user.password);
    } else {
      // Même coût de calcul pour ne pas révéler, par le temps de réponse, si le
      // nom d'utilisateur existe.
      await burnPasswordTime(password);
    }

    if (user && passwordOk) {
      loginAttempts.delete(key);
      const sessionUser: AuthUser = {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role
      };
      const token = signToken(user);
      await logAuditAction('CONNEXION', `Utilisateur ${username} connecté`, user.id, username);
      res.json({ success: true, user: sessionUser, token });
    } else {
      registerLoginFailure(key);
      res.status(401).json({ success: false, message: "Nom d'utilisateur ou mot de passe incorrect" });
    }
  });

  app.post('/api/logout', async (req: Request, res: Response) => {
    const user = getCurrentUser(req);
    if (user) {
      await logAuditAction('DÉCONNEXION', `Utilisateur ${user.username} déconnecté`, user.id, user.username);
    }
    // Les jetons sont sans état : la déconnexion consiste à les oublier côté
    // navigateur. Aucun cookie de session à détruire.
    res.json({ success: true });
  });

  app.get('/api/me', (req: Request, res: Response) => {
    const user = getCurrentUser(req);
    if (user) {
      res.json({ success: true, user });
    } else {
      res.status(401).json({ success: false });
    }
  });

  // Cheques API
  app.get('/api/cheques', isAuthenticated as any, (req: Request, res: Response) => {
    const cheques = getAllCheques();
    res.json(cheques.slice().reverse());
  });

  app.post('/api/cheques', upload.single('photo') as any, isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { numero, fournisseurId, montant, datePaiement, bonLivraison, totalBon } = req.body;
      const user = req.user!;
      const parsedMontant = parseFloat(montant) || 0;
      const parsedTotalBon = parseFloat(totalBon) || parsedMontant;

      const newCheque: Cheque = {
        id: Date.now(),
        numero,
        fournisseurId: parseInt(fournisseurId),
        montant: parsedMontant,
        datePaiement,
        bonLivraison: bonLivraison || '',
        totalBon: parsedTotalBon,
        photo: req.file ? req.file.filename : null,
        statut: 'en_attente',
        datePaiementReel: null,
        addedBy: user.id,
        addedByName: user.name,
        createdAt: new Date().toISOString()
      };

      await addChequeToDb(newCheque);
      await logAuditAction('AJOUT_CHÈQUE', `Chèque #${numero} ajouté (${parsedMontant} DH) - Échéance: ${datePaiement}`, user.id, user.username);

      // Check budget alerts
      const date = new Date(datePaiement);
      const budget = getBudgetForMonth(date.getMonth() + 1, date.getFullYear());
      if (budget && budget.spent > budget.maxAmount) {
        await addNotificationToDb('depassement', `⚠️ Budget dépassé! ${budget.spent} DH / ${budget.maxAmount} DH`, true);
      } else if (budget && budget.spent > budget.maxAmount * 0.8) {
        await addNotificationToDb('alerte', `⚡ Budget presque atteint! ${budget.spent} DH / ${budget.maxAmount} DH`, false);
      }

      res.json({ success: true, cheque: newCheque });
    } catch (err: any) {
      console.error('Erreur ajout chèque:', err);
      res.status(500).json({ error: 'Erreur lors de l\'ajout du chèque' });
    }
  });

  app.put('/api/cheques/:id/statut', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { statut, datePaiementReel } = req.body;
      const user = req.user!;
      const chequeId = parseInt(req.params.id);
      const updated = await updateChequeStatusInDb(chequeId, statut, datePaiementReel);

      if (!updated) {
        return res.status(404).json({ error: 'Chèque non trouvé' });
      }

      await logAuditAction(
        'MODIFICATION_STATUT',
        `Chèque #${updated.numero}: statut mis à jour vers "${statut}"${statut === 'paye' ? ` (Règlement effectif: ${updated.datePaiementReel})` : ''}`,
        user.id,
        user.username
      );

      await addNotificationToDb(
        'info',
        `📝 Chèque #${updated.numero} ${statut === 'paye' ? `payé (${updated.datePaiementReel})` : 'marqué impayé'} par ${user.name}`,
        false
      );

      res.json({ success: true, cheque: updated });
    } catch (err) {
      console.error('Erreur mise à jour chèque:', err);
      res.status(500).json({ error: 'Erreur lors de la mise à jour' });
    }
  });

  app.delete('/api/cheques/:id', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const chequeId = parseInt(req.params.id);
      const cheques = getAllCheques();
      const target = cheques.find(c => c.id === chequeId);
      if (!target) {
        return res.status(404).json({ error: 'Chèque non trouvé' });
      }

      await deleteChequeFromDb(chequeId);
      await logAuditAction('SUPPRESSION_CHÈQUE', `Chèque #${target.numero} supprimé (${target.montant} DH)`, user.id, user.username);
      await addNotificationToDb('info', `🗑️ Chèque #${target.numero} supprimé par ${user.name}`, false);

      res.json({ success: true });
    } catch (err) {
      console.error('Erreur suppression chèque:', err);
      res.status(500).json({ error: 'Erreur lors de la suppression' });
    }
  });

  // Fournisseurs API
  app.get('/api/fournisseurs', isAuthenticated as any, (req: Request, res: Response) => {
    res.json(getAllFournisseurs());
  });

  app.post('/api/fournisseurs', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const { nom, telephone, adresse } = req.body;
      const newFournisseur: Fournisseur = {
        id: Date.now(),
        nom,
        telephone: telephone || '',
        adresse: adresse || '',
        createdAt: new Date().toISOString()
      };
      await addFournisseurToDb(newFournisseur);
      await logAuditAction('AJOUT_FOURNISSEUR', `Fournisseur ${nom} ajouté`, user.id, user.username);
      res.json({ success: true, fournisseur: newFournisseur });
    } catch (err) {
      console.error('Erreur ajout fournisseur:', err);
      res.status(500).json({ error: 'Erreur ajout fournisseur' });
    }
  });

  // Budget API
  app.get('/api/budget/:month/:year', isAuthenticated as any, (req: Request, res: Response) => {
    const { month, year } = req.params;
    const budget = getBudgetForMonth(parseInt(month), parseInt(year));
    res.json(budget);
  });

  app.put('/api/budget/:month/:year', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const { maxAmount } = req.body;
      const { month, year } = req.params;
      const updated = await updateBudgetCapInDb(parseInt(month), parseInt(year), parseFloat(maxAmount));
      await logAuditAction('MODIFICATION_BUDGET', `Plafond budgétaire ${month}/${year} fixé à ${maxAmount} DH`, user.id, user.username);
      res.json({ success: true, budget: updated });
    } catch (err) {
      console.error('Erreur modif budget:', err);
      res.status(500).json({ error: 'Erreur mise à jour budget' });
    }
  });

  // Users Management API (Admin only)
  app.get('/api/users', isAdmin as any, (req: Request, res: Response) => {
    const users = getAllUsers().map(u => ({
      id: u.id,
      username: u.username,
      name: u.name,
      role: u.role,
      createdAt: u.createdAt
    }));
    res.json(users);
  });

  app.post('/api/users', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userAdmin = req.user!;
      const { username, password, name, role } = req.body;
      if (!username || !name) {
        return res.status(400).json({ error: 'Nom et nom d’utilisateur requis' });
      }
      const policyError = checkPasswordPolicy(password);
      if (policyError) {
        return res.status(400).json({ error: policyError });
      }
      if (role !== 'admin' && role !== 'gerant') {
        return res.status(400).json({ error: 'Rôle invalide' });
      }
      if (findUserByUsername(username)) {
        return res.status(400).json({ error: "Ce nom d'utilisateur est déjà utilisé" });
      }
      const newUser: User = {
        id: Date.now(),
        username,
        password: await hashPassword(password),
        name,
        role,
        createdAt: new Date().toISOString()
      };
      await addUserToDb(newUser);
      await logAuditAction('AJOUT_UTILISATEUR', `Compte ${username} (${role}) créé`, userAdmin.id, userAdmin.username);
      res.json({ success: true, user: { id: newUser.id, username: newUser.username, name: newUser.name, role: newUser.role } });
    } catch (err) {
      console.error('Erreur ajout utilisateur:', err);
      res.status(500).json({ error: 'Erreur création utilisateur' });
    }
  });

  app.put('/api/users/:id', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userAdmin = req.user!;
      const { username, password, name, role } = req.body;
      const id = parseInt(req.params.id);
      const updates: Partial<User> = {};
      if (username) updates.username = username;
      if (password) {
        const policyError = checkPasswordPolicy(password);
        if (policyError) {
          return res.status(400).json({ error: policyError });
        }
        updates.password = await hashPassword(password);
      }
      if (name) updates.name = name;
      if (role) {
        if (role !== 'admin' && role !== 'gerant') {
          return res.status(400).json({ error: 'Rôle invalide' });
        }
        updates.role = role;
      }

      const updated = await updateUserInDb(id, updates);
      if (!updated) {
        return res.status(404).json({ error: 'Utilisateur non trouvé' });
      }

      await logAuditAction('MODIFICATION_UTILISATEUR', `Compte ${updated.username} modifié`, userAdmin.id, userAdmin.username);
      res.json({ success: true, user: { id: updated.id, username: updated.username, name: updated.name, role: updated.role } });
    } catch (err) {
      console.error('Erreur modification utilisateur:', err);
      res.status(500).json({ error: 'Erreur mise à jour utilisateur' });
    }
  });

  app.delete('/api/users/:id', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userAdmin = req.user!;
      const userId = parseInt(req.params.id);
      if (userId === userAdmin.id) {
        return res.status(400).json({ error: 'Vous ne pouvez pas supprimer votre propre compte' });
      }
      const all = getAllUsers();
      const target = all.find(u => u.id === userId);
      if (!target) return res.status(404).json({ error: 'Utilisateur non trouvé' });

      await deleteUserFromDb(userId);
      await logAuditAction('SUPPRESSION_UTILISATEUR', `Compte ${target.username} supprimé`, userAdmin.id, userAdmin.username);
      res.json({ success: true });
    } catch (err) {
      console.error('Erreur suppression utilisateur:', err);
      res.status(500).json({ error: 'Erreur suppression utilisateur' });
    }
  });

  // Changement de son propre mot de passe.
  // Indispensable ici : les trois anciens mots de passe ont circulé en clair
  // dans le code de la page, ils doivent donc être changés après le déploiement.
  app.post('/api/me/password', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.user!;
      const { currentPassword, newPassword } = req.body || {};
      const policyError = checkPasswordPolicy(newPassword);
      if (policyError) {
        return res.status(400).json({ error: policyError });
      }
      const user = getAllUsers().find(u => u.id === authUser.id);
      if (!user || !user.password || !(await checkPassword(String(currentPassword || ''), user.password))) {
        return res.status(400).json({ error: 'Mot de passe actuel incorrect' });
      }
      if (await checkPassword(newPassword, user.password)) {
        return res.status(400).json({ error: "Le nouveau mot de passe doit être différent de l'ancien" });
      }
      const updated = await updateUserInDb(user.id, { password: await hashPassword(newPassword) });
      await logAuditAction('CHANGEMENT_MOT_DE_PASSE', `Mot de passe modifié par ${user.username}`, user.id, user.username);
      // Nouveau jeton : l'ancien est invalidé par le changement d'empreinte.
      res.json({ success: true, token: updated ? signToken(updated) : null });
    } catch (err) {
      console.error('Erreur changement mot de passe:', err);
      res.status(500).json({ error: 'Erreur lors du changement de mot de passe' });
    }
  });

  // Réinitialisation du mot de passe d'un autre compte (administrateur).
  app.post('/api/users/:id/password', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const admin = req.user!;
      const { newPassword } = req.body || {};
      const policyError = checkPasswordPolicy(newPassword);
      if (policyError) {
        return res.status(400).json({ error: policyError });
      }
      const id = parseInt(req.params.id);
      const target = getAllUsers().find(u => u.id === id);
      if (!target) {
        return res.status(404).json({ error: 'Utilisateur non trouvé' });
      }
      const updated = await updateUserInDb(id, { password: await hashPassword(newPassword) });
      await logAuditAction(
        'REINITIALISATION_MOT_DE_PASSE',
        `Mot de passe de ${target.username} réinitialisé par ${admin.username}`,
        admin.id,
        admin.username
      );
      res.json({
        success: true,
        token: updated && updated.id === admin.id ? signToken(updated) : null
      });
    } catch (err) {
      console.error('Erreur réinitialisation mot de passe:', err);
      res.status(500).json({ error: 'Erreur lors de la réinitialisation du mot de passe' });
    }
  });

  // Audit Log & Notifications API
  app.get('/api/audit-log', isAdmin as any, (req: Request, res: Response) => {
    res.json(getAuditLogs());
  });

  app.get('/api/notifications', isAuthenticated as any, (req: Request, res: Response) => {
    res.json(getNotifications());
  });

  // Financial Report API
  app.get('/api/rapport', isAuthenticated as any, (req: Request, res: Response) => {
    const cheques = getAllCheques();
    res.json({
      totalGeneral: cheques.reduce((sum, c) => sum + c.montant, 0),
      totalPaye: cheques.filter(c => c.statut === 'paye').reduce((sum, c) => sum + c.montant, 0),
      totalImpaye: cheques.filter(c => c.statut === 'impaye').reduce((sum, c) => sum + c.montant, 0),
      totalEnAttente: cheques.filter(c => c.statut === 'en_attente').reduce((sum, c) => sum + c.montant, 0),
      nbCheques: cheques.length
    });
  });

  // -------------------------------------------------------------------
  // Backup & Import Endpoints
  // -------------------------------------------------------------------
  // 1. Download database backup JSON
  app.get('/api/backup/download', isAuthenticated as any, (req: AuthenticatedRequest, res: Response) => {
    const backup = getDatabaseBackupData();
    const dateStr = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="backup-chez-sahraoui-${dateStr}.json"`);
    res.send(JSON.stringify(backup, null, 2));
  });

  // 2. Get backup data as JSON object
  app.get('/api/backup/data', isAuthenticated as any, (req: AuthenticatedRequest, res: Response) => {
    res.json(getDatabaseBackupData());
  });

  // 3. List internal snapshots
  app.get('/api/backup/list', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const list = await listInternalBackups();
      res.json(list);
    } catch (err: any) {
      res.status(500).json({ error: 'Erreur lecture liste sauvegardes' });
    }
  });

  // 4. Create internal snapshot
  app.post('/api/backup/snapshot', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const snapshot = await createInternalBackupFile(user.name);
      await logAuditAction('SAUVEGARDE_INTERNE', `Snapshot interne créé: ${snapshot.filename}`, user.id, user.username);
      await addNotificationToDb('info', `💾 Sauvegarde interne créée avec succès par ${user.name}`, false);
      res.json({ success: true, snapshot });
    } catch (err: any) {
      res.status(500).json({ error: 'Erreur création sauvegarde' });
    }
  });

  // 5. Delete internal snapshot (Admin only)
  app.delete('/api/backup/:filename', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const filename = req.params.filename;
      await deleteInternalBackupFile(filename);
      await logAuditAction('SUPPRESSION_SAUVEGARDE', `Snapshot supprimé: ${filename}`, user.id, user.username);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: 'Erreur suppression sauvegarde' });
    }
  });

  // 6. Restore from internal snapshot or JSON payload
  app.post('/api/backup/restore', isAdmin as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const { filename, backupData, mode } = req.body;
      let dataToRestore = backupData;

      if (filename) {
        const backupsDir = path.join(process.cwd(), 'backups');
        const targetPath = path.join(backupsDir, path.basename(filename));
        if (!fs.existsSync(targetPath)) {
          return res.status(404).json({ error: 'Fichier de sauvegarde introuvable' });
        }
        dataToRestore = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      }

      if (!dataToRestore) {
        return res.status(400).json({ error: 'Données de sauvegarde manquantes' });
      }

      const result = await restoreFromBackupData(dataToRestore, mode || 'replace');
      await logAuditAction(
        'RESTAURATION_SAUVEGARDE',
        `Base restaurée (${mode || 'replace'}): ${result.restored.cheques} chèques, ${result.restored.fournisseurs} fournisseurs`,
        user.id,
        user.username
      );
      await addNotificationToDb('info', `🔄 Base de données restaurée (${result.restored.cheques} chèques) par ${user.name}`, true);

      res.json({ success: true, ...result });
    } catch (err: any) {
      console.error('Erreur restauration:', err);
      res.status(500).json({ error: 'Erreur lors de la restauration: ' + err.message });
    }
  });

  // 7. Restore from uploaded file
  app.post('/api/backup/upload-restore', isAdmin as any, upload.single('backupFile') as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      if (!req.file) {
        return res.status(400).json({ error: 'Fichier requis' });
      }
      const raw = fs.readFileSync(req.file.path, 'utf8');
      const parsed = JSON.parse(raw);
      const mode = (req.body.mode === 'merge') ? 'merge' : 'replace';

      const result = await restoreFromBackupData(parsed, mode);
      await logAuditAction(
        'RESTAURATION_FICHIER',
        `Sauvegarde importée depuis fichier (${mode}): ${result.restored.cheques} chèques restaurés`,
        user.id,
        user.username
      );
      await addNotificationToDb('info', `📂 Sauvegarde externe restaurée par ${user.name}`, false);

      // Clean up uploaded temp file
      try { fs.unlinkSync(req.file.path); } catch (e) {}

      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ error: 'Fichier de sauvegarde invalide ou corrompu: ' + err.message });
    }
  });

  // 8. Bulk import Cheques (CSV/JSON parsed on client or server)
  app.post('/api/import/cheques', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const { cheques } = req.body;
      if (!Array.isArray(cheques) || cheques.length === 0) {
        return res.status(400).json({ error: 'Aucun chèque fourni' });
      }

      const result = await bulkImportCheques(cheques, user);
      await logAuditAction('IMPORT_CHÈQUES', `Import de ${result.imported} chèque(s) sur ${cheques.length}`, user.id, user.username);
      await addNotificationToDb('info', `📥 ${result.imported} chèque(s) importé(s) par ${user.name}`, false);

      res.json(result);
    } catch (err: any) {
      console.error('Erreur import chèques:', err);
      res.status(500).json({ error: 'Erreur import chèques: ' + err.message });
    }
  });

  // 9. Bulk import Fournisseurs
  app.post('/api/import/fournisseurs', isAuthenticated as any, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const user = req.user!;
      const { fournisseurs } = req.body;
      if (!Array.isArray(fournisseurs) || fournisseurs.length === 0) {
        return res.status(400).json({ error: 'Aucun fournisseur fourni' });
      }

      const result = await bulkImportFournisseurs(fournisseurs);
      await logAuditAction('IMPORT_FOURNISSEURS', `Import de ${result.imported} fournisseur(s) sur ${fournisseurs.length}`, user.id, user.username);

      res.json(result);
    } catch (err: any) {
      console.error('Erreur import fournisseurs:', err);
      res.status(500).json({ error: 'Erreur import fournisseurs: ' + err.message });
    }
  });

  // Photos de chèques et de bons de livraison : plus de dossier statique
  // public. Elles contiennent des numéros de chèque et des montants, et sont
  // donc servies uniquement à un utilisateur connecté.
  app.get('/api/uploads/:filename', isAuthenticated as any, (req: AuthenticatedRequest, res: Response) => {
    const filename = path.basename(req.params.filename);
    const filePath = path.join(uploadsDir, filename);
    if (!filename || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Fichier introuvable' });
    }
    res.sendFile(filePath);
  });

  // Ancienne URL publique : renvoyée vers la route protégée (les liens déjà
  // enregistrés dans les rapports PDF continuent de fonctionner).
  app.use('/uploads', (req: Request, res: Response) => {
    res.status(404).json({ error: 'Fichier introuvable' });
  });

  // Mobile view (page de connexion autonome, publique par nature).
  const mobilDir = path.join(process.cwd(), 'mobil');
  app.use('/mobil', express.static(mobilDir));
  app.use('/mobile', express.static(mobilDir));

  // Mobile routes
  app.get('/mobil', (req: Request, res: Response) => {
    res.sendFile(path.join(mobilDir, 'index.html'));
  });
  app.get('/mobile', (req: Request, res: Response) => {
    res.sendFile(path.join(mobilDir, 'index.html'));
  });

  // Vite development middleware or production static serving
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Serveur Chez Sahraoui actif sur http://0.0.0.0:${PORT}`);
    console.log(`🔥 Base de données Firestore: buoyant-tangent-g7dgj`);
  });
}

startServer().catch(err => {
  console.error('Erreur fatale au lancement du serveur:', err);
  process.exit(1);
});
