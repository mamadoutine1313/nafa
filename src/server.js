import 'express-async-errors';
import express from 'express';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { 
  getDb, 
  initSchema, 
  getCompanyDetails, 
  updateCompanyDetails
} from './postgres-db.js';
import { AccountingEngine } from './accounting-engine.js';
import { processWithAiFallback } from './ai-fallback.js';
import {
  authenticateAccount,
  createPasswordResetRequest,
  createVerificationToken,
  createSession,
  findSession,
  getSessionToken,
  registerAccount,
  revokeSession,
  resetPasswordWithToken,
  sessionCookie,
  tokenHash,
  verifyEmailToken
} from './auth.js';
import { getRows, getRow, query, withTransaction } from './postgres-db.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function reportPeriod(query = {}) {
  const startDate = query.start || null;
  const endDate = query.end || null;
  const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if ((startDate && !validDate(startDate)) || (endDate && !validDate(endDate))) {
    return { startDate, endDate, error: 'Dates invalides. Utilisez le format AAAA-MM-JJ.' };
  }
  if (startDate && endDate && startDate > endDate) {
    return { startDate, endDate, error: 'La date de début doit précéder la date de fin.' };
  }
  return { startDate, endDate, error: null };
}

/**
 * Crée l'application Express avec injection possible d'une base de test
 * @param {import('pg').Pool} [customDb]
 * @returns {express.Express}
 */
export function createApp(customDb) {
  const app = express();
  const db = customDb || getDb();
  const engine = new AccountingEngine();

  // S'assurer que le schéma et l'entreprise démo existent
  const databaseReady = initSchema(db);

  // Parsing JSON pour les requêtes POST
  // Keep API payloads small; transaction descriptions are short by design.
  app.use(express.json({ limit: '16kb' }));
  app.use(async (req, res, next) => {
    try { await databaseReady; next(); }
    catch (error) {
      console.error('PostgreSQL indisponible :', error.message);
      res.status(503).json({ error: 'Base de données indisponible.' });
    }
  });

  // Rate-limiter en mémoire (sans dépendance externe)
  // 30 requêtes max par minute par IP sur POST /api/messages
  const rateLimitMap = new Map();
  function rateLimiter(req, res, next) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const windowMs = 60 * 1000; // 1 minute
    const maxRequests = 30;

    if (!rateLimitMap.has(ip)) {
      rateLimitMap.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    const entry = rateLimitMap.get(ip);
    if (now > entry.resetAt) {
      entry.count = 1;
      entry.resetAt = now + windowMs;
      return next();
    }

    if (entry.count >= maxRequests) {
      return res.status(429).json({
        error: 'Trop de requêtes. Limite : 30 par minute. Réessayez dans quelques instants.'
      });
    }

    entry.count++;
    next();
  }

  function passwordResetRequestRateLimiter(req, res, next) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `password-reset-request:${ip}`;
    const now = Date.now();
    const entry = rateLimitMap.get(key);
    if (!entry || now > entry.resetAt) {
      rateLimitMap.set(key, { count: 1, resetAt: now + 60 * 1000 });
      return next();
    }
    if (entry.count >= 5) {
      return res.status(429).json({ error: 'Trop de demandes de réinitialisation. Réessayez dans une minute.' });
    }
    entry.count++;
    return next();
  }

  // Nettoyage toutes les 5 minutes des entrées expirées
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of rateLimitMap.entries()) {
      if (now > entry.resetAt) {
        rateLimitMap.delete(ip);
      }
    }
  }, 5 * 60 * 1000).unref();

  // SÉCURITÉ : Ne servir QUE public/index.html sur la racine '/'
  // et les assets statiques stricts dans public/assets/
  // Jamais express.static('.') pour éviter d'exposer .env ou xidmatech.db
  app.use('/assets', express.static(path.resolve(__dirname, '../public/assets')));

  app.get('/', (req, res) => {
    const indexPath = path.resolve(__dirname, '../public/index.html');
    res.sendFile(indexPath, { dotfiles: 'allow' });
  });
  app.get('/conditions-utilisation.html', (req, res) => res.sendFile(path.resolve(__dirname, '../public/conditions-utilisation.html')));
  app.get('/politique-confidentialite.html', (req, res) => res.sendFile(path.resolve(__dirname, '../public/politique-confidentialite.html')));
  app.get('/confirmation-compte.html', (req, res) => res.sendFile(path.resolve(__dirname, '../public/confirmation-compte.html')));
  app.get('/reset-password.html', (req, res) => res.sendFile(path.resolve(__dirname, '../public/reset-password.html')));
  // URL réservée à l’équipe plateforme; les données restent protégées par l’API.
  app.get('/diwaane', (req, res) => res.sendFile(path.resolve(__dirname, '../public/diwaane.html')));

  // GET /api/health
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      version: '1.0.0',
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/auth/verify-email', async (req, res) => {
    const verified = await verifyEmailToken(db, req.query.token);
    if (!verified) return res.redirect(303, '/confirmation-compte.html?status=invalid');
    return res.redirect(303, '/confirmation-compte.html?status=success');
  });

  async function sendVerificationEmail(email, verificationUrl) {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return { ok: false, status: 0, reason: 'configuration_missing' };
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [email], subject: 'Confirmez votre adresse e-mail NAFA',
          html: `<p>Bonjour,</p><p>Confirmez votre adresse pour activer votre essai gratuit NAFA de 30 jours.</p><p><a href="${verificationUrl}">Confirmer mon adresse e-mail</a></p><p>Ce lien expire dans 24 heures.</p>` })
      });
      if (response.ok) return { ok: true, status: response.status };
      const body = await response.json().catch(() => ({}));
      const providerError = body?.name || body?.error?.name || 'ResendError';
      console.error('Resend rejected verification email:', { status: response.status, error: providerError });
      return { ok: false, status: response.status, reason: providerError };
    } catch (error) {
      console.error('Resend verification request failed:', error.message);
      return { ok: false, status: 0, reason: 'network_error' };
    }
  }

  async function sendPasswordResetEmail(email, resetUrl) {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return { ok: false, status: 0, reason: 'configuration_missing' };
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [email], subject: 'Réinitialisez votre mot de passe NAFA',
          html: `<p>Bonjour,</p><p>Une demande de réinitialisation du mot de passe de votre compte NAFA a été reçue.</p><p><a href="${resetUrl}">Choisir un nouveau mot de passe</a></p><p>Ce lien expire dans une heure et ne peut être utilisé qu’une seule fois. Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.</p>` })
      });
      if (response.ok) return { ok: true, status: response.status };
      const body = await response.json().catch(() => ({}));
      const providerError = body?.name || body?.error?.name || 'ResendError';
      console.error('Resend rejected password reset email:', { status: response.status, error: providerError });
      return { ok: false, status: response.status, reason: providerError };
    } catch (error) {
      console.error('Resend password reset request failed:', error.message);
      return { ok: false, status: 0, reason: 'network_error' };
    }
  }

  app.post('/api/auth/forgot-password', passwordResetRequestRateLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Adresse e-mail invalide.' });
    }
    const reset = await createPasswordResetRequest(db, email);
    let developmentResetUrl;
    if (reset) {
      const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      const resetUrl = `${baseUrl}/reset-password.html?token=${encodeURIComponent(reset.token)}`;
      const result = await sendPasswordResetEmail(reset.email, resetUrl);
      if (!result.ok && process.env.NODE_ENV === 'production') {
        console.error('Password reset email unavailable for a valid request:', result.reason);
      }
      if (process.env.NODE_ENV !== 'production') developmentResetUrl = resetUrl;
    }
    return res.status(202).json({
      message: 'Si un compte confirmé correspond à cette adresse, un lien de réinitialisation vient de lui être envoyé.',
      ...(developmentResetUrl ? { developmentResetUrl } : {})
    });
  });

  app.post('/api/auth/reset-password', rateLimiter, async (req, res) => {
    try {
      const reset = await resetPasswordWithToken(db, req.body?.token, req.body?.password);
      if (!reset) return res.status(400).json({ error: 'Ce lien est invalide, expiré ou déjà utilisé. Demandez un nouveau lien.' });
      return res.json({ message: 'Mot de passe modifié. Toutes les sessions ouvertes ont été déconnectées.' });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  });

  app.post('/api/auth/register', rateLimiter, async (req, res) => {
    try {
      if (process.env.NODE_ENV === 'production' && (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM)) {
        return res.status(503).json({ error: 'La validation e-mail n’est pas configurée. Contactez l’administrateur.' });
      }
      const account = await registerAccount(db, req.body || {});
      const token = await createVerificationToken(db, account.userId);
      const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      const verificationUrl = `${baseUrl}/api/auth/verify-email?token=${encodeURIComponent(token)}`;
      const emailResult = await sendVerificationEmail(account.email, verificationUrl);
      const localFallback = process.env.NODE_ENV !== 'production' && !emailResult.ok;
      if (!emailResult.ok && !localFallback) {
        return res.status(emailResult.status === 0 ? 503 : 502).json({
          error: 'Le compte a été créé, mais Resend n’a pas accepté l’e-mail de validation. Vérifiez le domaine expéditeur dans Resend, puis utilisez « Renvoyer le lien ».'
        });
      }
      return res.status(201).json({
        message: localFallback
          ? 'Compte créé. Resend a refusé l’e-mail; utilisez le lien local ci-dessous pour valider votre adresse.'
          : 'Compte créé. Consultez votre boîte e-mail pour activer l’essai gratuit de 30 jours.',
        user: { id: account.userId, email: account.email, name: account.name },
        company: { id: account.companyId, name: account.companyName },
        ...(localFallback ? { developmentVerificationUrl: verificationUrl } : {})
      });
    } catch (err) {
      if (err.message?.startsWith('Adresse e-mail') || err.message?.startsWith('Le mot de passe') ||
          err.message?.startsWith('Le nom du responsable') || err.message?.startsWith('Vous devez accepter') || err.message?.startsWith('Impossible de créer')) {
        return res.status(400).json({ error: err.message });
      }
      console.error('Erreur création compte :', err);
      return res.status(500).json({ error: 'Impossible de créer le compte.' });
    }
  });

  app.post('/api/auth/resend-verification', rateLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const genericResponse = { message: 'Si ce compte existe et attend une validation, un nouveau lien sera envoyé.' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(202).json(genericResponse);
    const user = await getRow(db, 'SELECT id, email FROM users WHERE email=? AND email_verified=FALSE', [email]);
    if (!user) return res.status(202).json(genericResponse);
    await query(db, 'UPDATE email_verification_tokens SET consumed_at=NOW() WHERE user_id=? AND consumed_at IS NULL', [user.id]);
    const token = await createVerificationToken(db, user.id);
    const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const verificationUrl = `${baseUrl}/api/auth/verify-email?token=${encodeURIComponent(token)}`;
    const emailResult = await sendVerificationEmail(user.email, verificationUrl);
    if (!emailResult.ok && process.env.NODE_ENV === 'production') return res.status(202).json(genericResponse);
    return res.status(202).json({ ...genericResponse,
      ...(process.env.NODE_ENV !== 'production' ? { developmentVerificationUrl: verificationUrl } : {}) });
  });

  app.post('/api/auth/login', rateLimiter, async (req, res) => {
    const account = await authenticateAccount(db, req.body || {});
    if (!account) return res.status(401).json({ error: 'E-mail ou mot de passe incorrect.' });
    if (account.unverified) return res.status(403).json({ error: 'Confirmez votre adresse e-mail avant de vous connecter.' });
    const session = await createSession(db, account.userId);
    res.setHeader('Set-Cookie', sessionCookie(session.token));
    return res.json({
      user: { id: account.userId, email: account.email, name: account.name, role: account.role, companyName: account.companyName }
    });
  });

  app.post('/api/auth/logout', async (req, res) => {
    await revokeSession(db, getSessionToken(req));
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    return res.status(204).end();
  });

  app.use('/api', async (req, res, next) => {
    if (req.path === '/health' || req.path === '/auth/login' || req.path === '/auth/register' ||
        req.path === '/auth/resend-verification' || req.path === '/auth/verify-email' ||
        req.path === '/auth/forgot-password' || req.path === '/auth/reset-password') return next();
    const session = await findSession(db, getSessionToken(req));
    if (!session) return res.status(401).json({ error: 'Authentification requise.' });
    req.auth = session;
    const periodEnd = session.current_period_end || session.trial_ends_at;
    const expired = ['pending_verification', 'canceled', 'expired', 'suspended'].includes(session.subscription_status) ||
      (['trialing', 'cancel_at_period_end'].includes(session.subscription_status) && periodEnd && new Date(periodEnd) <= new Date());
    if (req.path.startsWith('/commercial/') && !session.is_primary_company) {
      return res.status(403).json({ error: 'La gestion de l’abonnement est réservée au dirigeant de l’entreprise.' });
    }
    if (expired && !req.path.startsWith('/commercial/') && !req.path.startsWith('/platform/') &&
        !req.path.startsWith('/accounting/') && !['/auth/me', '/auth/logout'].includes(req.path)) {
      return res.status(402).json({ error: 'Votre période d’essai ou d’abonnement est terminée.', code: 'SUBSCRIPTION_REQUIRED' });
    }
    return next();
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({
      user: { id: req.auth.user_id, email: req.auth.email, name: req.auth.name, role: req.auth.role },
      company: { id: req.auth.company_id, name: req.auth.company_name },
      primaryCompanyId: req.auth.primary_company_id,
      isPrimaryCompany: req.auth.is_primary_company
    });
  });

  app.get('/api/accounting/companies', async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.primary_company_id, 'multi_company')) {
      const primary = await getRow(db, 'SELECT id, name, country, TRUE AS is_primary FROM companies WHERE id=?', [req.auth.primary_company_id]);
      return res.json({ companies: primary ? [primary] : [], activeCompanyId: req.auth.company_id });
    }
    const companies = await getRows(db, `
      SELECT c.id, c.name, c.country, (c.id = ?) AS is_primary
      FROM companies c
      WHERE c.id = ? OR EXISTS (
        SELECT 1 FROM accountant_company_access aca
        WHERE aca.company_id = c.id AND aca.accountant_user_id = ? AND aca.status = 'active'
      ) AND COALESCE((SELECT fug.enabled FROM platform_user_feature_grants fug
        WHERE fug.user_id=? AND fug.feature_key='cabinet_access'),
        (SELECT cfg.enabled FROM platform_feature_grants cfg WHERE cfg.company_id=c.id AND cfg.feature_key='cabinet_access'), FALSE)
      ORDER BY is_primary DESC, c.name ASC
    `, [req.auth.primary_company_id, req.auth.primary_company_id, req.auth.user_id, req.auth.user_id]);
    return res.json({ companies, activeCompanyId: req.auth.company_id });
  });

  app.post('/api/accounting/active-company', async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.primary_company_id, 'multi_company')) {
      return res.status(403).json({ error: 'Le changement de dossier doit être autorisé par l’équipe plateforme.' });
    }
    const companyId = typeof req.body?.companyId === 'string' ? req.body.companyId.trim() : '';
    if (!companyId || companyId.length > 160) return res.status(400).json({ error: 'Entreprise invalide.' });
    const allowed = await getRow(db, `
      SELECT c.id, c.name FROM companies c
      WHERE c.id = ? AND (c.id = ? OR EXISTS (
        SELECT 1 FROM accountant_company_access aca
        WHERE aca.company_id = c.id AND aca.accountant_user_id = ? AND aca.status = 'active'
      ) AND COALESCE((SELECT fug.enabled FROM platform_user_feature_grants fug
        WHERE fug.user_id=? AND fug.feature_key='cabinet_access'),
        (SELECT cfg.enabled FROM platform_feature_grants cfg WHERE cfg.company_id=c.id AND cfg.feature_key='cabinet_access'), FALSE))
    `, [companyId, req.auth.primary_company_id, req.auth.user_id, req.auth.user_id]);
    if (!allowed) return res.status(403).json({ error: 'Cette entreprise ne vous a pas donné accès à son dossier.' });
    await query(db, 'UPDATE auth_sessions SET selected_company_id = ? WHERE token_hash = ?',
      [companyId === req.auth.primary_company_id ? null : companyId, tokenHash(getSessionToken(req))]);
    return res.json({ company: allowed });
  });

  app.get('/api/company/accountants', async (req, res) => {
    if (req.auth.role !== 'owner') {
      return res.status(403).json({ error: 'Seul le dirigeant peut gérer les accès du cabinet.' });
    }
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.primary_company_id, 'cabinet_access')) {
      return res.status(403).json({ error: 'La gestion des accès du cabinet doit être autorisée par l’équipe plateforme.' });
    }
    const accountants = await getRows(db, `
      SELECT u.id, u.name, u.email, aca.status, aca.created_at, aca.revoked_at
      FROM accountant_company_access aca JOIN users u ON u.id = aca.accountant_user_id
      WHERE aca.company_id = ? ORDER BY aca.created_at DESC
    `, [req.auth.primary_company_id]);
    return res.json({ accountants });
  });

  app.post('/api/company/accountants', async (req, res) => {
    if (req.auth.role !== 'owner') {
      return res.status(403).json({ error: 'Seul le dirigeant peut autoriser un expert-comptable.' });
    }
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.primary_company_id, 'cabinet_access')) {
      return res.status(403).json({ error: 'La gestion des accès du cabinet doit être autorisée par l’équipe plateforme.' });
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Adresse e-mail invalide.' });
    }
    const accountant = await getRow(db, 'SELECT id, company_id, email_verified FROM users WHERE email = ?', [email]);
    if (!accountant) return res.status(404).json({ error: 'Aucun compte NAFA ne correspond à cet e-mail. Demandez à l’expert de créer son compte avant l’invitation.' });
    if (!accountant.email_verified) return res.status(409).json({ error: 'L’adresse e-mail de ce compte NAFA doit d’abord être confirmée.' });
    if (accountant.company_id === req.auth.primary_company_id) {
      return res.status(400).json({ error: 'Cette personne appartient déjà à votre entreprise.' });
    }
    await query(db, `INSERT INTO accountant_company_access
      (company_id, accountant_user_id, granted_by_user_id, status, revoked_at)
      VALUES (?, ?, ?, 'active', NULL)
      ON CONFLICT (company_id, accountant_user_id) DO UPDATE
      SET granted_by_user_id = EXCLUDED.granted_by_user_id, status = 'active', revoked_at = NULL, created_at = NOW()`,
    [req.auth.primary_company_id, accountant.id, req.auth.user_id]);
    for (const featureKey of ['cabinet_access', 'multi_company']) await query(db, `INSERT INTO platform_user_feature_grants
      (user_id, feature_key, enabled, granted_by_email) VALUES (?, ?, TRUE, ?)
      ON CONFLICT (user_id, feature_key) DO UPDATE SET enabled=TRUE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`,
    [accountant.id, featureKey, req.auth.email]);
    return res.status(201).json({ message: `Accès accordé à ${email}.`, accountant: { id: accountant.id, email } });
  });

  app.delete('/api/company/accountants/:userId', async (req, res) => {
    if (!req.auth.is_primary_company || req.auth.role !== 'owner') {
      return res.status(403).json({ error: 'Seul le dirigeant peut retirer un accès.' });
    }
    const result = await query(db, `UPDATE accountant_company_access
      SET status = 'revoked', revoked_at = NOW()
      WHERE company_id = ? AND accountant_user_id = ? AND status = 'active'`,
    [req.auth.primary_company_id, req.params.userId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Accès actif introuvable.' });
    await query(db, `UPDATE auth_sessions SET selected_company_id = NULL
      WHERE user_id = ? AND selected_company_id = ?`, [req.params.userId, req.auth.primary_company_id]);
    return res.json({ message: 'Accès révoqué.' });
  });

  app.get('/api/commercial/subscription', async (req, res) => {
    const subscription = await getRow(db, `SELECT plan_code, status, trial_started_at, trial_ends_at,
      current_period_end, canceled_at FROM company_subscriptions WHERE company_id=?`, [req.auth.company_id]);
    return res.json({ subscription });
  });

  app.get('/api/commercial/plans', async (req, res) => {
    const plans = await getRows(db, 'SELECT plan_code, label, amount_fcfa, duration_days FROM platform_plans WHERE enabled=TRUE ORDER BY amount_fcfa, plan_code');
    return res.json({ plans });
  });

  app.get('/api/commercial/features', async (req, res) => {
    const grants = await getRows(db, `SELECT fg.feature_key FROM platform_feature_grants fg
      WHERE fg.company_id=? AND fg.enabled=TRUE AND NOT EXISTS (
        SELECT 1 FROM platform_user_feature_grants ug WHERE ug.user_id=? AND ug.feature_key=fg.feature_key)
      UNION SELECT feature_key FROM platform_user_feature_grants WHERE user_id=? AND enabled=TRUE`,
    [req.auth.company_id, req.auth.user_id, req.auth.user_id]);
    return res.json({ features: grants.map(item => item.feature_key) });
  });

  app.post('/api/commercial/plan-requests', rateLimiter, async (req, res) => {
    if (!req.auth.is_primary_company || req.auth.role !== 'owner') return res.status(403).json({ error: 'Seul le dirigeant peut demander un changement d’offre.' });
    const planCode = typeof req.body?.planCode === 'string' ? req.body.planCode : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 500) : '';
    const plan = await getRow(db, 'SELECT plan_code FROM platform_plans WHERE plan_code=? AND enabled=TRUE', [planCode]);
    if (!plan) return res.status(400).json({ error: 'Offre indisponible.' });
    const pending = await getRow(db, `SELECT id FROM platform_plan_change_requests WHERE company_id=? AND status='pending'`, [req.auth.primary_company_id]);
    if (pending) return res.status(409).json({ error: 'Une demande est déjà en attente pour votre entreprise.' });
    const requestId = randomUUID();
    await query(db, `INSERT INTO platform_plan_change_requests (id, company_id, requested_by_user_id, requested_plan_code, message)
      VALUES (?, ?, ?, ?, ?)`, [requestId, req.auth.primary_company_id, req.auth.user_id, planCode, message]);
    await auditPlatformAction(req.auth.email, req.auth.primary_company_id, 'plan_request.created', { requestId, planCode });
    return res.status(201).json({ message: 'Votre demande a été transmise à l’équipe NAFA.' });
  });

  app.post('/api/commercial/checkout', rateLimiter, async (req, res) => {
    const plan = await getRow(db, 'SELECT plan_code AS code, label, amount_fcfa AS amount, duration_days AS days FROM platform_plans WHERE plan_code=? AND enabled=TRUE', [req.body?.plan]);
    if (!plan || plan.amount <= 0) return res.status(400).json({ error: 'Formule payante indisponible.' });
    const waveKey = process.env.WAVE_API_KEY;
    if (!waveKey) return res.status(503).json({ error: 'Le paiement Wave Business n’est pas encore configuré. Contactez NAFA.' });
    const baseUrl = (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    if (!baseUrl.startsWith('https://')) return res.status(503).json({ error: 'APP_BASE_URL doit être une adresse HTTPS publique pour Wave Checkout.' });
    const localOrderId = randomUUID();
    try {
      const response = await fetch('https://api.wave.com/v1/checkout/sessions', {
        method: 'POST', headers: { Authorization: `Bearer ${waveKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: String(plan.amount), currency: 'XOF', client_reference: localOrderId,
          success_url: `${baseUrl}/?payment=wave-return&order_id=${encodeURIComponent(localOrderId)}`,
          error_url: `${baseUrl}/?payment=wave-error&order_id=${encodeURIComponent(localOrderId)}` })
      });
      const data = await response.json();
      const checkoutUrl = typeof data.wave_launch_url === 'string' ? new URL(data.wave_launch_url) : null;
      if (!response.ok || !data.id || checkoutUrl?.hostname !== 'pay.wave.com' || checkoutUrl.protocol !== 'https:') {
        console.error('Wave Checkout rejected:', response.status, data);
        return res.status(502).json({ error: 'Wave Business n’a pas pu créer le paiement. Réessayez dans quelques instants.' });
      }
      await query(db, `INSERT INTO commercial_payment_orders (id, company_id, plan_code, amount_fcfa, provider, provider_token)
        VALUES (?, ?, ?, ?, 'wave', ?)`, [localOrderId, req.auth.company_id, req.body.plan, plan.amount, data.id]);
      return res.json({ checkoutUrl: checkoutUrl.toString(), plan: req.body.plan, amount: plan.amount, orderId: localOrderId });
    } catch (error) {
      console.error('Wave Checkout error:', error.message);
      return res.status(502).json({ error: 'Service de paiement temporairement indisponible.' });
    }
  });

  app.post('/api/commercial/confirm-payment', async (req, res) => {
    const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : '';
    if (!orderId || orderId.length > 80) return res.status(400).json({ error: 'Référence de paiement invalide.' });
    const order = await getRow(db, `SELECT po.id, po.plan_code, po.amount_fcfa, po.status, p.duration_days FROM commercial_payment_orders po
      JOIN platform_plans p ON p.plan_code=po.plan_code WHERE po.id=? AND po.company_id=? AND po.provider='wave'`, [orderId, req.auth.company_id]);
    if (!order) return res.status(404).json({ error: 'Paiement introuvable pour cette entreprise.' });
    if (order.status === 'completed') return res.json({ status: 'completed', message: 'Abonnement déjà activé.' });
    try {
      const response = await fetch(`https://api.wave.com/v1/checkout/sessions/${encodeURIComponent(order.provider_token)}`, {
        headers: { Authorization: `Bearer ${process.env.WAVE_API_KEY}` }
      });
      const data = await response.json();
      if (!response.ok) return res.status(502).json({ error: 'Impossible de vérifier ce paiement auprès de Wave Business.' });
      if (data.client_reference !== order.id) return res.status(409).json({ error: 'La référence confirmée ne correspond pas à la commande.' });
      if (data.payment_status !== 'succeeded' || data.checkout_status !== 'complete') {
        const canceled = data.payment_status === 'cancelled' || data.checkout_status === 'expired';
        if (canceled) await query(db, `UPDATE commercial_payment_orders SET status='canceled' WHERE id=? AND company_id=?`, [order.id, req.auth.company_id]);
        return res.json({ status: canceled ? 'canceled' : 'pending', message: canceled ? 'Paiement annulé ou expiré.' : 'Paiement en attente de confirmation.' });
      }
      if (Number(data.amount) !== Number(order.amount_fcfa) || data.currency !== 'XOF') return res.status(409).json({ error: 'Le montant confirmé ne correspond pas à la formule.' });
      await withTransaction(db, async tx => {
        const locked = await getRow(tx, `SELECT status FROM commercial_payment_orders WHERE id=? AND company_id=? FOR UPDATE`, [order.id, req.auth.company_id]);
        if (!locked || locked.status === 'completed') return;
        await query(tx, `UPDATE commercial_payment_orders SET status='completed', completed_at=NOW() WHERE id=?`, [order.id]);
        const days = Number(order.duration_days);
        await query(tx, `INSERT INTO company_subscriptions (company_id, plan_code, status, current_period_end, canceled_at)
          VALUES (?, ?, 'active', NOW()+(? * INTERVAL '1 day'), NULL)
          ON CONFLICT (company_id) DO UPDATE SET plan_code=EXCLUDED.plan_code, status='active',
          trial_started_at=COALESCE(company_subscriptions.trial_started_at, NOW()),
          current_period_end=NOW()+(? * INTERVAL '1 day'), canceled_at=NULL, updated_at=NOW()`,
        [req.auth.company_id, order.plan_code, days, days]);
      });
      return res.json({ status: 'completed', message: 'Paiement confirmé. Votre abonnement est actif.' });
    } catch (error) {
      console.error('Wave payment verification error:', error.message);
      return res.status(502).json({ error: 'Service de paiement temporairement indisponible.' });
    }
  });

  app.get('/api/commercial/pending-payment', async (req, res) => {
    const order = await getRow(db, `SELECT id FROM commercial_payment_orders WHERE company_id=? AND provider='wave'
      AND status='pending' ORDER BY created_at DESC LIMIT 1`, [req.auth.company_id]);
    return res.json({ orderId: order?.id || null });
  });

  app.post('/api/commercial/cancel', async (req, res) => {
    const subscription = await getRow(db, 'SELECT status, current_period_end, trial_ends_at FROM company_subscriptions WHERE company_id=?', [req.auth.company_id]);
    if (!subscription || !['trialing', 'active'].includes(subscription.status)) {
      return res.status(409).json({ error: 'Aucun abonnement actif ne peut être résilié.' });
    }
    const end = subscription.current_period_end || subscription.trial_ends_at;
    await query(db, `UPDATE company_subscriptions SET status='cancel_at_period_end',
      current_period_end=COALESCE(current_period_end, trial_ends_at), canceled_at=NOW(), updated_at=NOW()
      WHERE company_id=?`, [req.auth.company_id]);
    return res.json({ message: 'Résiliation programmée à la fin de la période en cours.', endsAt: end });
  });

  const platformAdminEmails = () => [...new Set([
    process.env.PLATFORM_OWNER_EMAIL || '',
    ...(process.env.PLATFORM_ADMIN_EMAILS || '').split(',')
  ].map(email => email.trim().toLowerCase()).filter(Boolean))];
  async function isPlatformAdmin(req) {
    const email = req.auth?.email?.trim().toLowerCase();
    if (!email) return false;
    if (platformAdminEmails().includes(email)) return true;
    return Boolean(await getRow(db, 'SELECT 1 FROM platform_admins WHERE email=?', [email]));
  }
  async function hasPlatformFeature(userId, companyId, featureKey) {
    const userOverride = await getRow(db, 'SELECT enabled FROM platform_user_feature_grants WHERE user_id=? AND feature_key=?', [userId, featureKey]);
    if (userOverride) return userOverride.enabled === true;
    return Boolean(await getRow(db, 'SELECT 1 FROM platform_feature_grants WHERE company_id=? AND feature_key=? AND enabled=TRUE', [companyId, featureKey]));
  }
  const auditPlatformAction = (actorEmail, companyId, action, details = {}) => query(db,
    `INSERT INTO platform_audit_log (id, actor_email, company_id, action, details_json) VALUES (?, ?, ?, ?, ?::jsonb)`,
    [randomUUID(), actorEmail, companyId, action, JSON.stringify(details)]);

  app.get('/api/platform/overview', async (req, res) => {
    if (!await isPlatformAdmin(req)) {
      return res.status(403).json({ error: 'Accès réservé à l’équipe d’administration.' });
    }
    const metrics = await getRow(db, `SELECT
      (SELECT COUNT(*)::int FROM companies) AS companies,
      (SELECT COUNT(*)::int FROM users) AS users,
      (SELECT COUNT(*)::int FROM company_subscriptions WHERE status='trialing' AND trial_ends_at>NOW()) AS trials,
      (SELECT COUNT(*)::int FROM company_subscriptions WHERE status='active') AS active,
      (SELECT COUNT(*)::int FROM company_subscriptions WHERE status='cancel_at_period_end') AS canceling,
      (SELECT COUNT(*)::int FROM company_subscriptions WHERE status='pending_verification') AS pending_verification,
      (SELECT COUNT(*)::int FROM company_subscriptions WHERE status='suspended') AS suspended,
      (SELECT COUNT(*)::int FROM commercial_payment_orders WHERE status='completed') AS paid_orders,
      (SELECT COALESCE(SUM(amount_fcfa),0)::bigint FROM commercial_payment_orders WHERE status IN ('completed','refunded')) AS gross_revenue,
      (SELECT COUNT(*)::int FROM commercial_payment_orders WHERE status='refunded') AS refunded_orders,
      (SELECT COALESCE(SUM(amount_fcfa),0)::bigint FROM commercial_payment_orders WHERE status='refunded') AS refunded_amount`);
    const companies = await getRows(db, `SELECT c.id, c.name, c.created_at, u.email, cs.plan_code, cs.status,
      cs.trial_ends_at, cs.current_period_end FROM companies c
      LEFT JOIN users u ON u.company_id=c.id AND u.role='owner'
      LEFT JOIN company_subscriptions cs ON cs.company_id=c.id ORDER BY c.created_at DESC LIMIT 200`);
    const payments = await getRows(db, `SELECT po.id, po.company_id, c.name AS company_name, u.email,
      po.plan_code, po.amount_fcfa, po.provider, po.status, po.created_at, po.completed_at, po.refunded_at
      FROM commercial_payment_orders po JOIN companies c ON c.id=po.company_id
      LEFT JOIN users u ON u.company_id=c.id AND u.role='owner'
      ORDER BY po.created_at DESC LIMIT 200`);
    const users = await getRows(db, `SELECT u.id, u.name, u.email, u.email_verified, u.role, u.account_status, u.created_at,
      c.id AS company_id, c.name AS company_name FROM users u JOIN companies c ON c.id=u.company_id
      ORDER BY u.created_at DESC LIMIT 500`);
    const plans = await getRows(db, 'SELECT plan_code, label, amount_fcfa, duration_days, enabled, updated_at FROM platform_plans ORDER BY amount_fcfa, plan_code');
    const changeRequests = await getRows(db, `SELECT r.id, r.requested_plan_code, r.message, r.status, r.created_at,
      r.reviewed_at, r.review_note, c.id AS company_id, c.name AS company_name, u.email, u.name AS requested_by_name,
      p.label AS requested_plan_label, p.amount_fcfa FROM platform_plan_change_requests r
      JOIN companies c ON c.id=r.company_id JOIN users u ON u.id=r.requested_by_user_id
      JOIN platform_plans p ON p.plan_code=r.requested_plan_code ORDER BY r.created_at DESC LIMIT 300`);
    const featureGrants = await getRows(db, `SELECT fg.company_id, fg.feature_key, fg.enabled, fg.updated_at, c.name AS company_name
      FROM platform_feature_grants fg JOIN companies c ON c.id=fg.company_id ORDER BY c.name, fg.feature_key`);
    const userFeatureGrants = await getRows(db, `SELECT g.user_id, g.feature_key, g.enabled, g.updated_at, u.email, u.name
      FROM platform_user_feature_grants g JOIN users u ON u.id=g.user_id ORDER BY u.email, g.feature_key`);
    const companyAccess = await getRows(db, `SELECT a.company_id, a.accountant_user_id AS user_id, a.status, c.name AS company_name,
      u.email, u.name FROM accountant_company_access a JOIN companies c ON c.id=a.company_id
      JOIN users u ON u.id=a.accountant_user_id ORDER BY a.created_at DESC LIMIT 500`);
    const auditLog = await getRows(db, `SELECT a.id, a.actor_email, a.action, a.details_json, a.created_at, c.name AS company_name
      FROM platform_audit_log a LEFT JOIN companies c ON c.id=a.company_id ORDER BY a.created_at DESC LIMIT 100`);
    const envAdmins = platformAdminEmails();
    const dbAdmins = await getRows(db, `SELECT pa.email, pa.added_by_email, pa.created_at,
      u.id AS user_id, u.name, u.email_verified, u.account_status
      FROM platform_admins pa LEFT JOIN users u ON LOWER(u.email)=pa.email
      ORDER BY pa.created_at DESC`);
    const envUsers = envAdmins.length ? await getRows(db,
      'SELECT LOWER(email) AS email, id AS user_id, name, email_verified, account_status FROM users WHERE LOWER(email) = ANY(?::text[])',
      [envAdmins]) : [];
    const envUserMap = new Map(envUsers.map(u => [u.email, u]));
    const admins = [
      ...envAdmins.map(email => {
        const u = envUserMap.get(email);
        return { email, source: 'env', removable: false, added_by_email: 'Configuration (.env)', created_at: null,
          name: u?.name || null, email_verified: u?.email_verified ?? null, account_status: u?.account_status || null, has_account: Boolean(u?.user_id) };
      }),
      ...dbAdmins.filter(a => !envAdmins.includes(a.email)).map(a => ({
        email: a.email, source: 'database', removable: true, added_by_email: a.added_by_email, created_at: a.created_at,
        name: a.name || null, email_verified: a.email_verified ?? null, account_status: a.account_status || null, has_account: Boolean(a.user_id)
      }))
    ];
    return res.json({ actorEmail: req.auth.email?.trim().toLowerCase() || '', metrics, companies, payments, users, plans, changeRequests, featureGrants, userFeatureGrants, companyAccess, admins, auditLog });
  });

  app.post('/api/platform/admins', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Adresse e-mail invalide.' });
    }
    if (platformAdminEmails().includes(email)) {
      return res.status(409).json({ error: 'Cette adresse est déjà administratrice via la configuration (.env).' });
    }
    const inserted = await query(db, `INSERT INTO platform_admins (email, added_by_email)
      VALUES (?, ?) ON CONFLICT (email) DO NOTHING`, [email, req.auth.email.trim().toLowerCase()]);
    if (!inserted.rowCount) {
      return res.status(409).json({ error: 'Cette adresse fait déjà partie de l’équipe d’administration.' });
    }
    await auditPlatformAction(req.auth.email, null, 'platform_admin.add', { email });
    const existingUser = await getRow(db, 'SELECT id, email_verified FROM users WHERE LOWER(email)=?', [email]);
    const message = !existingUser
      ? `${email} ajouté à l’équipe. Cette personne devra créer et confirmer son compte NAFA avec cette adresse pour ouvrir Diwaane.`
      : (!existingUser.email_verified
        ? `${email} ajouté à l’équipe. Elle devra confirmer son adresse e-mail avant de pouvoir ouvrir Diwaane.`
        : `${email} ajouté à l’équipe d’administration.`);
    return res.status(201).json({ email, message });
  });

  app.delete('/api/platform/admins/:email', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const email = typeof req.params.email === 'string' ? req.params.email.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Adresse e-mail invalide.' });
    }
    if (platformAdminEmails().includes(email)) {
      return res.status(409).json({ error: 'Les administrateurs configurés dans l’environnement (.env) ne peuvent pas être retirés depuis Diwaane.' });
    }
    if (email === req.auth.email?.trim().toLowerCase()) {
      return res.status(409).json({ error: 'Vous ne pouvez pas retirer votre propre accès administrateur.' });
    }
    const deleted = await query(db, 'DELETE FROM platform_admins WHERE email=?', [email]);
    if (!deleted.rowCount) return res.status(404).json({ error: 'Administrateur introuvable.' });
    await auditPlatformAction(req.auth.email, null, 'platform_admin.remove', { email });
    return res.json({ message: `${email} retiré de l’équipe d’administration.` });
  });

  app.post('/api/platform/companies/:companyId/subscription', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const { companyId } = req.params;
    const action = req.body?.action;
    if (!['suspend', 'reactivate'].includes(action)) return res.status(400).json({ error: 'Action inconnue.' });
    const subscription = await getRow(db, `SELECT status, status_before_suspension, trial_ends_at, current_period_end
      FROM company_subscriptions WHERE company_id=?`, [companyId]);
    if (!subscription) return res.status(404).json({ error: 'Abonnement introuvable.' });
    if (action === 'suspend') {
      if (subscription.status === 'suspended') return res.json({ status: 'suspended', message: 'Entreprise déjà suspendue.' });
      await query(db, `UPDATE company_subscriptions SET status_before_suspension=status, status='suspended', suspended_at=NOW(), updated_at=NOW() WHERE company_id=?`, [companyId]);
    } else {
      if (subscription.status !== 'suspended') return res.status(409).json({ error: 'Cette entreprise n’est pas suspendue.' });
      const end = subscription.current_period_end || subscription.trial_ends_at;
      const restored = end && new Date(end) <= new Date() ? 'expired' : (subscription.status_before_suspension || 'expired');
      await query(db, `UPDATE company_subscriptions SET status=?, status_before_suspension=NULL, suspended_at=NULL, updated_at=NOW() WHERE company_id=?`, [restored, companyId]);
    }
    await auditPlatformAction(req.auth.email, companyId, `subscription.${action}`);
    return res.json({ message: action === 'suspend' ? 'Accès de l’entreprise suspendu.' : 'Accès de l’entreprise rétabli.' });
  });

  app.post('/api/platform/payments/:paymentId/refund', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const order = await getRow(db, `SELECT id, company_id, provider, provider_token, status, amount_fcfa FROM commercial_payment_orders WHERE id=?`, [req.params.paymentId]);
    if (!order) return res.status(404).json({ error: 'Paiement introuvable.' });
    if (order.provider !== 'wave') return res.status(409).json({ error: 'Remboursement API disponible uniquement pour Wave.' });
    if (order.status === 'refunded') return res.json({ status: 'refunded', message: 'Paiement déjà remboursé.' });
    if (order.status !== 'completed') return res.status(409).json({ error: 'Seul un paiement confirmé peut être remboursé.' });
    if (!process.env.WAVE_API_KEY || !order.provider_token) return res.status(503).json({ error: 'La configuration Wave Business est incomplète.' });
    try {
      const response = await fetch(`https://api.wave.com/v1/checkout/sessions/${encodeURIComponent(order.provider_token)}/refund`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.WAVE_API_KEY}` } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('Wave refund rejected:', response.status, data);
        return res.status(502).json({ error: 'Wave n’a pas confirmé le remboursement. Vérifiez le portail marchand avant de réessayer.' });
      }
      await withTransaction(db, async tx => {
        const locked = await getRow(tx, `SELECT status FROM commercial_payment_orders WHERE id=? FOR UPDATE`, [order.id]);
        if (locked?.status === 'completed') await query(tx, `UPDATE commercial_payment_orders SET status='refunded', refunded_at=NOW() WHERE id=?`, [order.id]);
      });
      await auditPlatformAction(req.auth.email, order.company_id, 'payment.refund', { paymentId: order.id, amountFcfa: order.amount_fcfa, provider: 'wave' });
      return res.json({ status: 'refunded', message: 'Remboursement demandé et confirmé par Wave. Vérifiez l’accès de l’entreprise séparément.' });
    } catch (error) {
      console.error('Wave refund error:', error.message);
      return res.status(502).json({ error: 'Service Wave temporairement indisponible.' });
    }
  });

  app.put('/api/platform/plans/:planCode', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const { label, amountFcfa, durationDays, enabled } = req.body || {};
    const amount = Number(amountFcfa), days = Number(durationDays);
    if (!['essai', 'mensuel', 'annuel'].includes(req.params.planCode) || typeof label !== 'string' || !label.trim() ||
        !Number.isInteger(amount) || amount < 0 || amount > 100000000 || !Number.isInteger(days) || days < 1 || days > 3660 || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Paramètres de formule invalides.' });
    }
    await query(db, 'UPDATE platform_plans SET label=?, amount_fcfa=?, duration_days=?, enabled=?, updated_at=NOW() WHERE plan_code=?',
      [label.trim().slice(0, 80), amount, days, enabled, req.params.planCode]);
    await auditPlatformAction(req.auth.email, null, 'plan.update', { planCode: req.params.planCode, label: label.trim(), amountFcfa: amount, durationDays: days, enabled });
    return res.json({ message: 'Formule mise à jour.' });
  });

  app.post('/api/platform/plan-requests/:requestId/review', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const decision = req.body?.decision;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Décision invalide.' });
    const result = await withTransaction(db, async tx => {
      const request = await getRow(tx, `SELECT id, company_id, requested_plan_code, status FROM platform_plan_change_requests
        WHERE id=? FOR UPDATE`, [req.params.requestId]);
      if (!request) return { status: 404, error: 'Demande introuvable.' };
      if (request.status !== 'pending') return { status: 409, error: 'Cette demande a déjà été traitée.' };
      if (decision === 'approve') {
        const plan = await getRow(tx, 'SELECT duration_days FROM platform_plans WHERE plan_code=? AND enabled=TRUE', [request.requested_plan_code]);
        if (!plan) return { status: 409, error: 'Cette formule est désactivée.' };
        await query(tx, `INSERT INTO company_subscriptions (company_id, plan_code, status, current_period_end, canceled_at)
          VALUES (?, ?, 'active', NOW() + (? * INTERVAL '1 day'), NULL)
          ON CONFLICT (company_id) DO UPDATE SET plan_code=EXCLUDED.plan_code, status='active',
          current_period_end=EXCLUDED.current_period_end, canceled_at=NULL, suspended_at=NULL,
          status_before_suspension=NULL, updated_at=NOW()`, [request.company_id, request.requested_plan_code, plan.duration_days]);
      }
      await query(tx, `UPDATE platform_plan_change_requests SET status=?, reviewed_by_email=?, review_note=?, reviewed_at=NOW() WHERE id=?`,
        [decision === 'approve' ? 'approved' : 'rejected', req.auth.email, note, request.id]);
      return { companyId: request.company_id };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    await auditPlatformAction(req.auth.email, result.companyId, `plan_request.${decision}`, { requestId: req.params.requestId, note });
    return res.json({ message: decision === 'approve' ? 'Demande approuvée et offre activée.' : 'Demande refusée.' });
  });

  app.post('/api/platform/users/:userId/companies', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const companyIds = Array.isArray(req.body?.companyIds) ? [...new Set(req.body.companyIds.filter(id => typeof id === 'string' && id.length <= 160))].slice(0, 100) : [];
    const user = await getRow(db, 'SELECT id, company_id FROM users WHERE id=?', [req.params.userId]);
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    const selected = companyIds.filter(id => id !== user.company_id);
    if (!selected.length) return res.status(400).json({ error: 'Sélectionnez au moins une entreprise cliente.' });
    const companies = await getRows(db, 'SELECT id FROM companies WHERE id = ANY(?::text[])', [selected]);
    if (companies.length !== selected.length) return res.status(400).json({ error: 'Une entreprise sélectionnée est introuvable.' });
    await withTransaction(db, async tx => {
      for (const companyId of selected) await query(tx, `INSERT INTO accountant_company_access
        (company_id, accountant_user_id, granted_by_user_id, status, revoked_at) VALUES (?, ?, ?, 'active', NULL)
        ON CONFLICT (company_id, accountant_user_id) DO UPDATE SET granted_by_user_id=EXCLUDED.granted_by_user_id,
        status='active', revoked_at=NULL, created_at=NOW()`, [companyId, user.id, req.auth.user_id]);
      for (const featureKey of ['cabinet_access', 'multi_company']) await query(tx, `INSERT INTO platform_user_feature_grants
        (user_id, feature_key, enabled, granted_by_email) VALUES (?, ?, TRUE, ?)
        ON CONFLICT (user_id, feature_key) DO UPDATE SET enabled=TRUE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`,
      [user.id, featureKey, req.auth.email]);
    });
    await auditPlatformAction(req.auth.email, null, 'user.company_access.grant', { userId: user.id, companyIds: selected });
    return res.json({ message: `Accès accordé à ${selected.length} entreprise(s).` });
  });

  app.delete('/api/platform/users/:userId/companies/:companyId', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const result = await query(db, `UPDATE accountant_company_access SET status='revoked', revoked_at=NOW()
      WHERE accountant_user_id=? AND company_id=? AND status='active'`, [req.params.userId, req.params.companyId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Accès actif introuvable.' });
    await query(db, `UPDATE auth_sessions SET selected_company_id=NULL WHERE user_id=? AND selected_company_id=?`,
      [req.params.userId, req.params.companyId]);
    await auditPlatformAction(req.auth.email, req.params.companyId, 'user.company_access.revoke', { userId: req.params.userId });
    return res.json({ message: 'Accès entreprise révoqué.' });
  });

  app.put('/api/platform/users/:userId/status', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const status = req.body?.status;
    if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'État de compte invalide.' });
    const user = await getRow(db, 'SELECT id FROM users WHERE id=?', [req.params.userId]);
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    await query(db, 'UPDATE users SET account_status=? WHERE id=?', [status, user.id]);
    if (status === 'suspended') await query(db, 'DELETE FROM auth_sessions WHERE user_id=?', [user.id]);
    await auditPlatformAction(req.auth.email, null, 'user.status.update', { userId: user.id, status });
    return res.json({ message: status === 'suspended' ? 'Compte suspendu et sessions révoquées.' : 'Compte réactivé.' });
  });

  app.delete('/api/platform/companies/:companyId', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const { companyId } = req.params;
    const company = await getRow(db, 'SELECT id, name FROM companies WHERE id=?', [companyId]);
    if (!company) return res.status(404).json({ error: 'Entreprise introuvable.' });
    if (req.auth.primary_company_id === companyId) {
      return res.status(409).json({ error: 'Vous ne pouvez pas supprimer votre propre entreprise.' });
    }
    const confirmName = typeof req.body?.confirmName === 'string' ? req.body.confirmName.trim() : '';
    if (!confirmName || confirmName !== company.name.trim()) {
      return res.status(400).json({ error: 'Confirmation invalide : saisissez le nom exact de l’entreprise.' });
    }
    const companyUsers = await getRows(db, 'SELECT id, email FROM users WHERE company_id=?', [companyId]);
    const envAdmins = new Set(platformAdminEmails());
    const userEmails = companyUsers.map(u => u.email?.trim().toLowerCase()).filter(Boolean);
    if (userEmails.some(email => envAdmins.has(email))) {
      return res.status(409).json({ error: 'Impossible de supprimer une entreprise qui héberge un administrateur configuré dans l’environnement (.env).' });
    }
    if (userEmails.length) {
      const dbAdmin = await getRow(db, 'SELECT email FROM platform_admins WHERE email = ANY(?::text[]) LIMIT 1', [userEmails]);
      if (dbAdmin) {
        return res.status(409).json({ error: `Impossible de supprimer cette entreprise : ${dbAdmin.email} fait partie de l’équipe d’administration. Retirez d’abord son rôle administrateur.` });
      }
    }
    await withTransaction(db, async tx => {
      const locked = await getRow(tx, 'SELECT id FROM companies WHERE id=? FOR UPDATE', [companyId]);
      if (!locked) return;
      await query(tx, 'UPDATE auth_sessions SET selected_company_id=NULL WHERE selected_company_id=?', [companyId]);
      await query(tx, 'DELETE FROM pending_journal_entries WHERE company_id=?', [companyId]);
      await query(tx, 'DELETE FROM journal_entries WHERE company_id=?', [companyId]);
      await query(tx, 'DELETE FROM conversations WHERE company_id=?', [companyId]);
      await query(tx, 'DELETE FROM accounts WHERE company_id=?', [companyId]);
      await query(tx, 'DELETE FROM users WHERE company_id=?', [companyId]);
      await query(tx, 'DELETE FROM companies WHERE id=?', [companyId]);
    });
    await auditPlatformAction(req.auth.email, null, 'company.delete', {
      companyId: company.id,
      companyName: company.name,
      deletedUsers: companyUsers.length
    });
    return res.json({ message: `Entreprise « ${company.name} » supprimée définitivement (${companyUsers.length} utilisateur(s) supprimé(s)).` });
  });

  app.delete('/api/platform/users/:userId', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const { userId } = req.params;
    const user = await getRow(db, 'SELECT id, email, name, company_id FROM users WHERE id=?', [userId]);
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    if (user.id === req.auth.user_id) {
      return res.status(409).json({ error: 'Vous ne pouvez pas supprimer votre propre compte.' });
    }
    const normalizedEmail = user.email?.trim().toLowerCase() || '';
    if (normalizedEmail && platformAdminEmails().includes(normalizedEmail)) {
      return res.status(409).json({ error: 'Impossible de supprimer un administrateur configuré dans l’environnement (.env).' });
    }
    if (normalizedEmail) {
      const dbAdmin = await getRow(db, 'SELECT 1 FROM platform_admins WHERE email=?', [normalizedEmail]);
      if (dbAdmin) {
        return res.status(409).json({ error: 'Retirez d’abord cet utilisateur de l’équipe d’administration avant de supprimer son compte.' });
      }
    }
    const expectedConfirm = normalizedEmail || user.id;
    const confirmEmail = typeof req.body?.confirmEmail === 'string' ? req.body.confirmEmail.trim().toLowerCase() : '';
    if (!confirmEmail || confirmEmail !== expectedConfirm.toLowerCase()) {
      return res.status(400).json({ error: 'Confirmation invalide : saisissez l’adresse e-mail exacte de l’utilisateur.' });
    }
    const deleted = await query(db, 'DELETE FROM users WHERE id=?', [user.id]);
    if (!deleted.rowCount) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    await auditPlatformAction(req.auth.email, user.company_id, 'user.delete', {
      userId: user.id,
      email: user.email,
      name: user.name
    });
    return res.json({ message: `Utilisateur « ${user.email || user.name} » supprimé définitivement.` });
  });

  app.put('/api/platform/companies/:companyId/features/:featureKey', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const featureKey = req.params.featureKey;
    const allowedFeatures = new Set(['advanced_reports', 'sage_export', 'ai_assistant', 'multi_company', 'cabinet_access', 'annual_statements']);
    if (!allowedFeatures.has(featureKey) || typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Autorisation fonctionnelle invalide.' });
    const company = await getRow(db, 'SELECT id FROM companies WHERE id=?', [req.params.companyId]);
    if (!company) return res.status(404).json({ error: 'Entreprise introuvable.' });
    if (req.body.enabled) {
      await query(db, `INSERT INTO platform_feature_grants (company_id, feature_key, enabled, granted_by_email)
        VALUES (?, ?, TRUE, ?) ON CONFLICT (company_id, feature_key) DO UPDATE
        SET enabled=TRUE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`, [company.id, featureKey, req.auth.email]);
    } else {
      await query(db, `INSERT INTO platform_feature_grants (company_id, feature_key, enabled, granted_by_email)
        VALUES (?, ?, FALSE, ?) ON CONFLICT (company_id, feature_key) DO UPDATE
        SET enabled=FALSE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`, [company.id, featureKey, req.auth.email]);
    }
    await auditPlatformAction(req.auth.email, company.id, 'feature.visibility.update', { featureKey, enabled: req.body.enabled });
    return res.json({ message: req.body.enabled ? 'Fonctionnalité accordée.' : 'Autorisation retirée.' });
  });

  app.put('/api/platform/users/:userId/features/:featureKey', async (req, res) => {
    if (!await isPlatformAdmin(req)) return res.status(403).json({ error: 'Accès réservé à l’équipe plateforme.' });
    const featureKey = req.params.featureKey;
    const allowedFeatures = new Set(['advanced_reports', 'sage_export', 'ai_assistant', 'multi_company', 'cabinet_access', 'annual_statements']);
    if (!allowedFeatures.has(featureKey) || typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Autorisation fonctionnelle invalide.' });
    const user = await getRow(db, 'SELECT id FROM users WHERE id=?', [req.params.userId]);
    if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    if (req.body.enabled) {
      await query(db, `INSERT INTO platform_user_feature_grants (user_id, feature_key, enabled, granted_by_email)
        VALUES (?, ?, TRUE, ?) ON CONFLICT (user_id, feature_key) DO UPDATE
        SET enabled=TRUE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`, [user.id, featureKey, req.auth.email]);
    } else {
      await query(db, `INSERT INTO platform_user_feature_grants (user_id, feature_key, enabled, granted_by_email)
        VALUES (?, ?, FALSE, ?) ON CONFLICT (user_id, feature_key) DO UPDATE
        SET enabled=FALSE, granted_by_email=EXCLUDED.granted_by_email, updated_at=NOW()`, [user.id, featureKey, req.auth.email]);
    }
    await auditPlatformAction(req.auth.email, null, 'user.feature_visibility.update', { userId: user.id, featureKey, enabled: req.body.enabled });
    return res.json({ message: req.body.enabled ? 'Fonctionnalité accordée à l’utilisateur.' : 'Autorisation utilisateur retirée.' });
  });

  // GET /api/company - Informations de l'entreprise et gérant
  app.get('/api/company', async (req, res) => {
    try {
      const company = await getCompanyDetails(db, req.auth.company_id);
      if (!company) {
        return res.status(404).json({ error: 'Entreprise introuvable' });
      }
      res.json(company);
    } catch (err) {
      res.status(500).json({ error: `Erreur interne : ${err.message}` });
    }
  });

  // PUT / POST /api/company - Mise à jour des informations et du régime TVA
  const handleUpdateCompany = async (req, res) => {
    try {
      if (!req.auth.is_primary_company || req.auth.role !== 'owner') {
        return res.status(403).json({ error: 'Seul le dirigeant peut modifier les informations légales de cette entreprise.' });
      }
      const data = req.body || {};
      if (!data.name || !String(data.name).trim()) {
        return res.status(400).json({ error: "Le nom de l'entreprise est obligatoire" });
      }
      const updated = await updateCompanyDetails(db, req.auth.company_id, data);
      res.json({
        success: true,
        message: 'Informations de l\'entreprise enregistrées avec succès',
        company: updated
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };

  app.put('/api/company', handleUpdateCompany);
  app.post('/api/company', handleUpdateCompany);

  // GET /api/dashboard/stats - Statistiques complètes pour le tableau de bord
  app.get('/api/dashboard/stats', async (req, res) => {
    try {
      const company = await getCompanyDetails(db, req.auth.company_id);

      // Soldes de Trésorerie
      const cashRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS balance
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND jl.account_code LIKE '571%'
      `, [req.auth.company_id]);

      const bankRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS balance
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND jl.account_code LIKE '521%'
      `, [req.auth.company_id]);

      // Produits (classe 7) et Charges (classe 6)
      const revenuesRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.credit_amount - jl.debit_amount), 0) AS total
        FROM journal_lines jl
        JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND a.class = 7
      `, [req.auth.company_id, req.auth.company_id]);

      const expensesRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS total
        FROM journal_lines jl
        JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND a.class = 6
      `, [req.auth.company_id, req.auth.company_id]);

      // Immobilisations (classe 2)
      const assetsRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS total
        FROM journal_lines jl
        JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND a.class = 2
      `, [req.auth.company_id, req.auth.company_id]);

      // Créances clients (411) et Dettes fournisseurs (401)
      const clientsRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS balance
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND jl.account_code LIKE '411%'
      `, [req.auth.company_id]);

      const suppliersRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.credit_amount - jl.debit_amount), 0) AS balance
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND jl.account_code LIKE '401%'
      `, [req.auth.company_id]);

      // Nombre total d'écritures
      const entriesCount = await getRow(db, `
        SELECT COUNT(*) AS count FROM journal_entries WHERE company_id = ?
      `, [req.auth.company_id]);

      const revenues = Number(revenuesRow.total) || 0;
      const expenses = Number(expensesRow.total) || 0;
      const netProfit = revenues - expenses;

      res.json({
        company,
        caisse: Number(cashRow.balance) || 0,
        banque: Number(bankRow.balance) || 0,
        revenus: revenues,
        charges: expenses,
        resultat: netProfit,
        immobilisations: Number(assetsRow.total) || 0,
        creances_clients: Math.max(Number(clientsRow.balance) || 0, 0),
        dettes_fournisseurs: Math.max(Number(suppliersRow.balance) || 0, 0),
        total_entries: Number(entriesCount.count),
        currency: company?.currency || 'FCFA'
      });
    } catch (err) {
      res.status(500).json({ error: `Erreur stats dashboard : ${err.message}` });
    }
  });

  // GET /api/reports/vat - Rapport sur le régime TVA et calculs fiscaux
  app.get('/api/reports/vat', async (req, res) => {
    try {
      const company = await getCompanyDetails(db, req.auth.company_id);
      const isAssujetti = company?.regime_tva === 'assujetti';
      const tvaRate = company?.tva_rate !== undefined ? company.tva_rate : 18;

      const salesRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.credit_amount - jl.debit_amount), 0) AS total_sales
        FROM journal_lines jl
        JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND a.class = 7
      `, [req.auth.company_id, req.auth.company_id]);

      const purchasesRow = await getRow(db, `
        SELECT COALESCE(SUM(jl.debit_amount - jl.credit_amount), 0) AS total_purchases
        FROM journal_lines jl
        JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = ? AND a.class = 6 AND a.code NOT IN ('641', '646', '671')
      `, [req.auth.company_id, req.auth.company_id]);

      const totalSales = Math.max(Number(salesRow.total_sales) || 0, 0);
      const totalPurchases = Math.max(Number(purchasesRow.total_purchases) || 0, 0);

      let vatCollected = 0;
      let vatDeductible = 0;
      let netVat = 0;

      if (isAssujetti) {
        vatCollected = Math.round(totalSales * (tvaRate / 100));
        vatDeductible = Math.round(totalPurchases * (tvaRate / 100));
        netVat = vatCollected - vatDeductible;
      }

      res.json({
        company_name: company?.name || 'Entreprise',
        regime_tva: company?.regime_tva || 'non-assujetti',
        is_assujetti: isAssujetti,
        tva_rate: tvaRate,
        currency: company?.currency || 'FCFA',
        sales_basis: totalSales,
        vat_collected: vatCollected,
        purchases_basis: totalPurchases,
        vat_deductible: vatDeductible,
        net_vat: netVat,
        status: !isAssujetti 
          ? 'Franchise en base (Non-assujetti à la TVA)'
          : (netVat >= 0 ? 'TVA nette à reverser au Trésor public' : 'Crédit de TVA reportable')
      });
    } catch (err) {
      res.status(500).json({ error: `Erreur TVA : ${err.message}` });
    }
  });

  // POST /api/messages
  // Body: { message }
  app.post('/api/messages', rateLimiter, async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.company_id, 'ai_assistant')) {
      return res.status(403).json({ error: 'L’assistant IA doit être autorisé par l’équipe plateforme.' });
    }
    const { message } = req.body || {};

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({
        error: 'Message requis'
      });
    }

    const trimmedMessage = message.trim();

    if (trimmedMessage.length > 1000) {
      return res.status(413).json({ error: 'Message trop long (maximum : 1000 caractères).' });
    }

    // 1. Essai avec le moteur de règles déterministes
    let result = engine.processRules(trimmedMessage);

    // 2. Si non reconnu, repli sur l'IA (Claude)
    if (!result || !result.matched) {
      try {
        const aiResult = await processWithAiFallback(trimmedMessage);
        if (aiResult && aiResult.matched) {
          result = aiResult;
        }
      } catch (err) {
        console.error('Erreur fallback IA :', err);
      }
    }

    // 3. Si toujours non reconnu => 422 avec suggestion
    if (!result || !result.matched) {
      // Enregistrer dans la table conversations pour audit trail
      try {
        await query(db, `
          INSERT INTO conversations (company_id, message_raw, response_json)
          VALUES (?, ?, ?)
        `, [
          req.auth.company_id,
          trimmedMessage,
          JSON.stringify({ error: 'Message non reconnu' })
        ]);
      } catch (e) {
        console.error('Erreur audit conversation :', e);
      }

      return res.status(422).json({
        error: 'Message non reconnu',
        suggestion: 'Exemple : Vendu pagnes 45000 cash'
      });
    }

    // L'analyse produit un brouillon persistant ; aucune écriture n'est postée avant validation humaine.
    const draftId = randomUUID();
    const proposalDate = new Date().toISOString().slice(0, 10);
    try {
      await query(db, `INSERT INTO pending_journal_entries
        (id, company_id, message_raw, proposal_json) VALUES (?, ?, ?, ?)`,
      [draftId, req.auth.company_id, trimmedMessage, JSON.stringify({
        ...result, entry_date: proposalDate
      })]);
      return res.json({
        success: true,
        requires_approval: true,
        draft_id: draftId,
        proposal: { ...result, entry_date: proposalDate },
        entry_date: proposalDate
      });
    } catch (err) {
      console.error('Erreur création brouillon :', err);
      return res.status(500).json({
        error: 'Impossible de préparer la proposition comptable.'
      });
    }
  });

  // Plan de comptes de l'entreprise connectée, utilisé pour la revue humaine.
  app.get('/api/accounts', async (req, res) => {
    const accounts = await getRows(db, `SELECT code, label, type FROM accounts
      WHERE company_id = ? ORDER BY code`, [req.auth.company_id]);
    res.json({ accounts });
  });

  app.get('/api/drafts/pending', async (req, res) => {
    const drafts = await getRows(db, `SELECT id, message_raw, proposal_json, created_at
      FROM pending_journal_entries WHERE company_id = ? AND status = 'pending'
      ORDER BY created_at DESC`, [req.auth.company_id]);
    res.json({ drafts: drafts.map(draft => ({
      id: draft.id,
      message: draft.message_raw,
      proposal: JSON.parse(draft.proposal_json),
      created_at: draft.created_at
    })) });
  });

  app.post('/api/drafts/:draftId/approve', async (req, res) => {
    const body = req.body || {};
    const amount = Number(body.amount);
    const debitCode = String(body.debit_code || '').trim();
    const creditCode = String(body.credit_code || '').trim();
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    const entryDate = body.entry_date;
    const { error: dateError } = reportPeriod({ start: entryDate, end: entryDate });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000_000) {
      return res.status(400).json({ error: 'Le montant doit être positif et inférieur ou égal à 1 000 milliards.' });
    }
    if (!debitCode || !creditCode || debitCode === creditCode) {
      return res.status(400).json({ error: 'Choisissez deux comptes différents pour le débit et le crédit.' });
    }
    if (dateError) return res.status(400).json({ error: dateError });
    if (!description || description.length > 250) {
      return res.status(400).json({ error: 'Le libellé est obligatoire et limité à 250 caractères.' });
    }

    try {
      const committed = await withTransaction(db, async tx => {
        const draft = await getRow(tx, `SELECT id, message_raw, proposal_json FROM pending_journal_entries
          WHERE id = ? AND company_id = ? AND status = 'pending' FOR UPDATE`,
        [req.params.draftId, req.auth.company_id]);
        if (!draft) return null;
        const accounts = await getRows(tx, `SELECT code FROM accounts
          WHERE company_id = ? AND code IN (?, ?)`, [req.auth.company_id, debitCode, creditCode]);
        if (accounts.length !== 2) throw new Error('Un des comptes sélectionnés ne fait pas partie de votre plan comptable.');

        const proposal = JSON.parse(draft.proposal_json);
        const entryId = `entry-${randomUUID()}`;
        const lines = [
          { account_code: debitCode, debit_amount: amount, credit_amount: 0, label: description },
          { account_code: creditCode, debit_amount: 0, credit_amount: amount, label: description }
        ];
        await query(tx, `INSERT INTO journal_entries
          (id, company_id, entry_date, description, type, montant, source, confidence, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted')`,
        [entryId, req.auth.company_id, entryDate, description, proposal.type, amount, proposal.source, proposal.confiance]);
        for (const line of lines) {
          await query(tx, `INSERT INTO journal_lines
            (entry_id, account_code, debit_amount, credit_amount, label) VALUES (?, ?, ?, ?, ?)`,
          [entryId, line.account_code, line.debit_amount, line.credit_amount, line.label]);
        }
        await query(tx, `INSERT INTO conversations (company_id, message_raw, response_json)
          VALUES (?, ?, ?)`, [req.auth.company_id, draft.message_raw, JSON.stringify({
          ...proposal, montant: amount, compte_debit: debitCode, compte_credit: creditCode,
          libelle: description, entry_date: entryDate, human_approved: true, entry_id: entryId
        })]);
        await query(tx, `UPDATE pending_journal_entries
          SET status = 'approved', journal_entry_id = ?, resolved_at = NOW()
          WHERE id = ? AND company_id = ?`, [entryId, draft.id, req.auth.company_id]);
        return { entryId, proposal };
      });
      if (!committed) return res.status(404).json({ error: 'Proposition introuvable ou déjà traitée.' });
      return res.json({ success: true, entry_id: committed.entryId, message: 'Écriture validée et enregistrée.' });
    } catch (error) {
      console.error('Erreur validation brouillon :', error);
      return res.status(400).json({ error: error.message || 'Impossible de valider cette proposition.' });
    }
  });

  app.post('/api/drafts/:draftId/reject', async (req, res) => {
    const result = await query(db, `UPDATE pending_journal_entries
      SET status = 'rejected', resolved_at = NOW()
      WHERE id = ? AND company_id = ? AND status = 'pending'`, [req.params.draftId, req.auth.company_id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Proposition introuvable ou déjà traitée.' });
    return res.json({ success: true, message: 'Proposition rejetée.' });
  });

  // GET /api/entries?limit=&offset=
  app.get('/api/entries', async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const totalCountRow = await getRow(db, `
      SELECT COUNT(*) as count 
      FROM journal_entries 
      WHERE company_id = ?
    `, [req.auth.company_id]);
    const totalCount = Number(totalCountRow.count);

    const entries = await getRows(db, `
      SELECT 
        je.id,
        je.entry_date,
        je.description,
        je.type,
        je.montant,
        je.source,
        je.confidence,
        je.status,
        je.created_at
      FROM journal_entries je
      WHERE je.company_id = ?
      ORDER BY je.created_at DESC, je.id DESC
      LIMIT ? OFFSET ?
    `, [req.auth.company_id, limit, offset]);

    // Récupérer les lignes pour chaque écriture
    const enrichedEntries = await Promise.all(entries.map(async entry => {
      const lines = await getRows(db, `SELECT jl.account_code, a.label AS account_label,
        jl.debit_amount, jl.credit_amount, jl.label FROM journal_lines jl
        LEFT JOIN accounts a ON a.code = jl.account_code AND a.company_id = ?
        WHERE jl.entry_id = ? ORDER BY jl.debit_amount DESC`, [req.auth.company_id, entry.id]);
      const numericLines = lines.map(line => ({
        ...line,
        debit_amount: Number(line.debit_amount),
        credit_amount: Number(line.credit_amount)
      }));
      const debitLine = numericLines.find(l => l.debit_amount > 0);
      const creditLine = numericLines.find(l => l.credit_amount > 0);
      return {
        ...entry,
        montant: Number(entry.montant),
        confidence: Number(entry.confidence),
        compte_debit: debitLine?.account_code || '',
        compte_debit_label: debitLine?.account_label || '',
        compte_credit: creditLine?.account_code || '',
        compte_credit_label: creditLine?.account_label || '',
        lines: numericLines
      };
    }));

    const totals = await getRow(db, `
      SELECT 
        COALESCE(SUM(jl.debit_amount), 0) AS total_debit,
        COALESCE(SUM(jl.credit_amount), 0) AS total_credit
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = ?
    `, [req.auth.company_id]);

    res.json({
      entries: enrichedEntries,
      total_count: totalCount,
      limit,
      offset,
      totals: {
        total_debit: Number(totals.total_debit),
        total_credit: Number(totals.total_credit)
      }
    });
  });

  // GET /api/balance?account=571
  app.get('/api/balance', async (req, res) => {
    const accountCode = req.query.account;
    if (!accountCode) {
      return res.status(400).json({ error: 'Paramètre account requis' });
    }

    const account = await getRow(db, `
      SELECT code, label, class, type 
      FROM accounts 
      WHERE company_id = ? AND code = ?
    `, [req.auth.company_id, String(accountCode)]);

    if (!account) {
      return res.status(404).json({ error: `Compte ${accountCode} non trouvé` });
    }

    // Règle d'or : SUM directe par code de compte
    const totals = await getRow(db, `
      SELECT 
        COALESCE(SUM(jl.debit_amount), 0) AS total_debit,
        COALESCE(SUM(jl.credit_amount), 0) AS total_credit
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = ? AND jl.account_code = ?
    `, [req.auth.company_id, String(accountCode)]);

    const totalDebit = Number(totals.total_debit);
    const totalCredit = Number(totals.total_credit);

    // Calcul du solde selon la nature du compte
    let balance = 0;
    if (account.type === 'actif' || account.type === 'charge') {
      balance = totalDebit - totalCredit;
    } else {
      balance = totalCredit - totalDebit;
    }

    res.json({
      account_code: account.code,
      account_label: account.label,
      class: account.class,
      type: account.type,
      total_debit: totalDebit,
      total_credit: totalCredit,
      balance
    });
  });

  // GET /api/reports/trial-balance
  // Règle d'or : SUM directe par code de compte. Ne jamais comparer un code de compte à l'identifiant de l'entreprise.
  app.get('/api/reports/trial-balance', async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.company_id, 'advanced_reports')) return res.status(403).json({ error: 'Les rapports avancés doivent être autorisés par l’équipe plateforme.' });
    const { startDate, endDate, error } = reportPeriod(req.query);
    if (error) return res.status(400).json({ error });
    const rows = await getRows(db, `
      SELECT 
        a.code AS account_code,
        a.label AS account_label,
        a.class AS class,
        a.type AS type,
        COALESCE(SUM(jl.debit_amount), 0) AS total_debit,
        COALESCE(SUM(jl.credit_amount), 0) AS total_credit
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_code = a.code 
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE company_id = ?
          AND (CAST(? AS DATE) IS NULL OR entry_date >= CAST(? AS DATE))
          AND (CAST(? AS DATE) IS NULL OR entry_date <= CAST(? AS DATE)))
      WHERE a.company_id = ?
      GROUP BY a.code, a.label, a.class, a.type
      ORDER BY a.code ASC
    `, [req.auth.company_id, startDate, startDate, endDate, endDate, req.auth.company_id]);

    let sumDebit = 0;
    let sumCredit = 0;
    let sumDebitBalance = 0;
    let sumCreditBalance = 0;

    const accounts = rows.map(r => {
      const debit = Number(r.total_debit);
      const credit = Number(r.total_credit);
      sumDebit += debit;
      sumCredit += credit;

      let debitBalance = 0;
      let creditBalance = 0;
      if (debit >= credit) {
        debitBalance = debit - credit;
        sumDebitBalance += debitBalance;
      } else {
        creditBalance = credit - debit;
        sumCreditBalance += creditBalance;
      }

      return {
        account_code: r.account_code,
        account_label: r.account_label,
        class: r.class,
        type: r.type,
        total_debit: debit,
        total_credit: credit,
        debit_balance: debitBalance,
        credit_balance: creditBalance
      };
    });

    const isBalanced = Math.abs(sumDebit - sumCredit) < 0.001;

    res.json({
      accounts,
      totals: {
        total_debit: sumDebit,
        total_credit: sumCredit,
        total_debit_balance: sumDebitBalance,
        total_credit_balance: sumCreditBalance
      },
      balanced: isBalanced
    });
  });

  // GET /api/reports/income-statement
  // Compte de résultat : Produits = classe 7 (credit - debit), Charges = classe 6 (debit - credit)
  app.get('/api/reports/income-statement', async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.company_id, 'advanced_reports')) return res.status(403).json({ error: 'Les rapports avancés doivent être autorisés par l’équipe plateforme.' });
    const { startDate, endDate, error } = reportPeriod(req.query);
    if (error) return res.status(400).json({ error });
    const rows = await getRows(db, `
      SELECT 
        a.code AS account_code,
        a.label AS account_label,
        a.class AS class,
        a.type AS type,
        COALESCE(SUM(jl.debit_amount), 0) AS total_debit,
        COALESCE(SUM(jl.credit_amount), 0) AS total_credit
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_code = a.code 
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE company_id = ?
          AND (CAST(? AS DATE) IS NULL OR entry_date >= CAST(? AS DATE))
          AND (CAST(? AS DATE) IS NULL OR entry_date <= CAST(? AS DATE)))
      WHERE a.company_id = ? AND a.class IN (6, 7)
      GROUP BY a.code, a.label, a.class, a.type
      ORDER BY a.code ASC
    `, [req.auth.company_id, startDate, startDate, endDate, endDate, req.auth.company_id]);

    const revenuesAccounts = [];
    let totalRevenues = 0;

    const expensesAccounts = [];
    let totalExpenses = 0;

    for (const r of rows) {
      const debit = Number(r.total_debit);
      const credit = Number(r.total_credit);

      if (r.class === 7) {
        // Produits : solde créditeur net
        const amount = credit - debit;
        revenuesAccounts.push({
          account_code: r.account_code,
          account_label: r.account_label,
          total_debit: debit,
          total_credit: credit,
          amount
        });
        totalRevenues += amount;
      } else if (r.class === 6) {
        // Charges : solde débiteur net
        const amount = debit - credit;
        expensesAccounts.push({
          account_code: r.account_code,
          account_label: r.account_label,
          total_debit: debit,
          total_credit: credit,
          amount
        });
        totalExpenses += amount;
      }
    }

    const netProfit = totalRevenues - totalExpenses;

    res.json({
      revenues: {
        accounts: revenuesAccounts,
        total: totalRevenues
      },
      expenses: {
        accounts: expensesAccounts,
        total: totalExpenses
      },
      net_profit: netProfit,
      currency: 'FCFA'
    });
  });

  // GET /api/reports/balance-sheet
  // Bilan Actif/Passif selon SYSCOHADA : classes 1-5
  // Actif = classes 2, 3, 4 (comptes de type actif), 5
  // Passif = classes 1, 4 (comptes de type passif)
  app.get('/api/reports/balance-sheet', async (req, res) => {
    if (!await hasPlatformFeature(req.auth.user_id, req.auth.company_id, 'annual_statements')) return res.status(403).json({ error: 'Le bilan annuel doit être autorisé par l’équipe plateforme.' });
    const { endDate, error } = reportPeriod({ end: req.query.as_of || req.query.end });
    if (error) return res.status(400).json({ error });
    const rows = await getRows(db, `
      SELECT 
        a.code AS account_code,
        a.label AS account_label,
        a.class AS class,
        a.type AS type,
        COALESCE(SUM(jl.debit_amount), 0) AS total_debit,
        COALESCE(SUM(jl.credit_amount), 0) AS total_credit
      FROM accounts a
      LEFT JOIN journal_lines jl ON jl.account_code = a.code 
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE company_id = ?
          AND (CAST(? AS DATE) IS NULL OR entry_date <= CAST(? AS DATE)))
      WHERE a.company_id = ? AND a.class IN (1, 2, 3, 4, 5)
      GROUP BY a.code, a.label, a.class, a.type
      ORDER BY a.code ASC
    `, [req.auth.company_id, endDate, endDate, req.auth.company_id]);

    const assets = [];      // ACTIF : type actif
    const liabilities = []; // PASSIF : type passif
    let totalAssets = 0;
    let totalLiabilities = 0;

    for (const r of rows) {
      const debit = Number(r.total_debit);
      const credit = Number(r.total_credit);

      if (r.type === 'actif') {
        // Actif : solde débiteur (debit - credit)
        const balance = debit - credit;
        assets.push({
          account_code: r.account_code,
          account_label: r.account_label,
          class: r.class,
          total_debit: debit,
          total_credit: credit,
          balance
        });
        totalAssets += balance;
      } else if (r.type === 'passif') {
        // Passif : solde créditeur (credit - debit)
        const balance = credit - debit;
        liabilities.push({
          account_code: r.account_code,
          account_label: r.account_label,
          class: r.class,
          total_debit: debit,
          total_credit: credit,
          balance
        });
        totalLiabilities += balance;
      }
    }

    res.json({
      assets: {
        accounts: assets,
        total: totalAssets
      },
      liabilities: {
        accounts: liabilities,
        total: totalLiabilities
      },
      net_position: totalAssets - totalLiabilities,
      currency: 'FCFA'
    });
  });

  // Export CSV des écritures en colonnes de correspondance importables dans Sage.
  app.get('/api/exports/sage', async (req, res) => {
    const sageAccess = await getRow(db, `SELECT 1 FROM platform_feature_grants WHERE company_id=? AND feature_key='sage_export' AND enabled=TRUE
      UNION SELECT 1 FROM platform_user_feature_grants WHERE user_id=? AND feature_key='sage_export' AND enabled=TRUE LIMIT 1`,
    [req.auth.company_id, req.auth.user_id]);
    if (!sageAccess) return res.status(403).json({ error: 'L’export Sage doit être autorisé par l’équipe plateforme.' });
    const { startDate, endDate, error } = reportPeriod(req.query);
    if (error) return res.status(400).json({ error });
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Une date de début et une date de fin sont nécessaires.' });
    }
    const rows = await getRows(db, `
      SELECT je.entry_date, je.id AS entry_id, je.description, je.type,
        jl.account_code, COALESCE(a.label, jl.account_code) AS account_label,
        jl.debit_amount, jl.credit_amount, jl.label AS line_label
      FROM journal_entries je
      JOIN journal_lines jl ON jl.entry_id = je.id
      LEFT JOIN accounts a ON a.company_id = je.company_id AND a.code = jl.account_code
      WHERE je.company_id = ? AND je.entry_date >= CAST(? AS DATE) AND je.entry_date <= CAST(? AS DATE)
      ORDER BY je.entry_date, je.created_at, je.id, jl.account_code
    `, [req.auth.company_id, startDate, endDate]);
    const csvCell = (value) => {
      let text = String(value ?? '');
      if (/^[=+@\-\t\r]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const columns = ['JournalCode', 'JournalLib', 'EcritureNum', 'EcritureDate', 'CompteNum', 'CompteLib', 'PieceRef', 'EcritureLib', 'Debit', 'Credit'];
    const lines = rows.map((row) => [
      'OD', row.type || 'Opérations diverses', row.entry_id, String(row.entry_date).slice(0, 10).replaceAll('-', ''),
      row.account_code, row.account_label, row.entry_id, row.line_label || row.description,
      Number(row.debit_amount || 0).toFixed(2).replace('.', ','), Number(row.credit_amount || 0).toFixed(2).replace('.', ',')
    ].map(csvCell).join(';'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="nafa-sage-${startDate}-${endDate}.csv"`);
    return res.send('\uFEFF' + [columns.map(csvCell).join(';'), ...lines].join('\r\n'));
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Requête trop volumineuse.' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Corps JSON invalide.' });
    }
    console.error('Erreur HTTP non gérée :', err);
    return res.status(500).json({ error: 'Erreur interne du serveur.' });
  });

  return app;
}

// Démarrage du serveur si exécuté directement
const isDirectExecution = process.argv[1] && (
  import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` ||
  process.argv[1].endsWith('server.js')
);

if (isDirectExecution) {
  const PORT = process.env.PORT || 5000;
  const app = createApp();

  app.listen(PORT, () => {
    console.log(`NAFA SaaS - Serveur de Comptabilité SYSCOHADA démarré sur http://localhost:${PORT}`);
  });
}
