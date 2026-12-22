import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { SYSCOHADA_ACCOUNTS } from './syscohada.js';
import { getRow, query, withTransaction } from './postgres-db.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PASSWORD_BYTES = 64;
const DUMMY_PASSWORD_HASH = hashPassword('dummy-password-value', 'nafa-login-salt');

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${scryptSync(password, salt, PASSWORD_BYTES).toString('hex')}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string') return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = scryptSync(password, salt, PASSWORD_BYTES);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function getSessionToken(req) {
  const cookie = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith('nafa_session='));
  if (!cookie) return null;
  try { return decodeURIComponent(cookie.slice('nafa_session='.length)); } catch { return null; }
}

export function sessionCookie(token, maxAgeSeconds = SESSION_TTL_MS / 1000) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `nafa_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

export async function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await query(db, 'DELETE FROM auth_sessions WHERE expires_at <= ?', [new Date().toISOString()]);
  await query(db, 'INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
    [tokenHash(token), userId, expiresAt]);
  return { token, expiresAt };
}

export async function findSession(db, token) {
  if (!token) return null;
  return await getRow(db, `
    SELECT u.id AS user_id, u.email, u.name, u.role, u.company_id AS primary_company_id,
           c.id AS company_id,
           (c.id = u.company_id) AS is_primary_company,
           c.name AS company_name, s.expires_at, cs.status AS subscription_status,
           cs.trial_ends_at, cs.current_period_end
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    JOIN companies c ON c.id = CASE
      WHEN s.selected_company_id IS NULL OR s.selected_company_id = u.company_id THEN u.company_id
      WHEN EXISTS (
        SELECT 1 FROM accountant_company_access aca
        WHERE aca.company_id = s.selected_company_id AND aca.accountant_user_id = u.id AND aca.status = 'active'
      ) AND COALESCE(
        (SELECT fug.enabled FROM platform_user_feature_grants fug WHERE fug.user_id=u.id AND fug.feature_key='multi_company'),
        (SELECT cfg.enabled FROM platform_feature_grants cfg WHERE cfg.company_id=u.company_id AND cfg.feature_key='multi_company'), FALSE
      ) AND COALESCE(
        (SELECT fug.enabled FROM platform_user_feature_grants fug WHERE fug.user_id=u.id AND fug.feature_key='cabinet_access'),
        (SELECT cfg.enabled FROM platform_feature_grants cfg WHERE cfg.company_id=s.selected_company_id AND cfg.feature_key='cabinet_access'), FALSE
      ) THEN s.selected_company_id
      ELSE u.company_id
    END
    LEFT JOIN company_subscriptions cs ON cs.company_id = c.id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.account_status = 'active'
  `, [tokenHash(token), new Date().toISOString()]);
}

export async function revokeSession(db, token) {
  if (token) await query(db, 'DELETE FROM auth_sessions WHERE token_hash = ?', [tokenHash(token)]);
}

export async function registerAccount(db, { email, password, name, companyName, acceptTerms }) {
  const normalizedEmail = normalizeEmail(email);
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanCompany = typeof companyName === 'string' ? companyName.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
    throw new Error('Adresse e-mail invalide.');
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('Le mot de passe doit contenir entre 12 et 128 caractères.');
  }
  if (!cleanName || cleanName.length > 120 || !cleanCompany || cleanCompany.length > 160) {
    throw new Error('Le nom du responsable et celui de l’entreprise sont obligatoires.');
  }
  if (acceptTerms !== true && acceptTerms !== 'true') throw new Error('Vous devez accepter les conditions et la politique de confidentialité.');

  const companyId = `company-${randomBytes(16).toString('hex')}`;
  const userId = `user-${randomBytes(16).toString('hex')}`;
  const passwordHash = hashPassword(password);
  try {
    await withTransaction(db, async tx => {
      await query(tx, 'INSERT INTO companies (id, name, country, regime_tva) VALUES (?, ?, ?, ?)',
        [companyId, cleanCompany, 'Sénégal', 'non-assujetti']);
      await query(tx, `INSERT INTO users
        (id, company_id, whatsapp_number, name, role, email, password_hash, email_verified, terms_accepted_at, terms_version)
        VALUES (?, ?, ?, ?, 'owner', ?, ?, FALSE, NOW(), '2026-12')`,
      [userId, companyId, '', cleanName, normalizedEmail, passwordHash]);
      await query(tx, `INSERT INTO company_subscriptions (company_id, plan_code, status)
        VALUES (?, 'essai', 'pending_verification')`, [companyId]);
      for (const account of SYSCOHADA_ACCOUNTS) {
        await query(tx, `INSERT INTO accounts (company_id, code, label, class, type)
          VALUES (?, ?, ?, ?, ?)`,
        [companyId, account.code, account.label, Number(account.code[0]), account.type]);
      }
    });
  } catch (error) {
    if (error.code === '23505') throw new Error('Impossible de créer le compte avec ces informations.');
    throw error;
  }
  return { userId, companyId, companyName: cleanCompany, email: normalizedEmail, name: cleanName };
}

export async function createVerificationToken(db, userId) {
  const token = randomBytes(32).toString('base64url');
  await query(db, `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at)
    VALUES (?, ?, ?)`, [tokenHash(token), userId, new Date(Date.now() + 86400000).toISOString()]);
  return token;
}

export async function verifyEmailToken(db, token) {
  if (typeof token !== 'string' || token.length < 30 || token.length > 200) return null;
  return withTransaction(db, async tx => {
    const record = await getRow(tx, `SELECT u.id, u.company_id, u.email FROM email_verification_tokens t
      JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.consumed_at IS NULL AND t.expires_at>NOW()
      FOR UPDATE OF t`, [tokenHash(token)]);
    if (!record) return null;
    await query(tx, 'UPDATE email_verification_tokens SET consumed_at=NOW() WHERE token_hash=?', [tokenHash(token)]);
    await query(tx, 'UPDATE users SET email_verified=TRUE WHERE id=?', [record.id]);
    await query(tx, `UPDATE company_subscriptions SET status='trialing', trial_started_at=NOW(),
      trial_ends_at=NOW()+INTERVAL '30 days', current_period_end=NOW()+INTERVAL '30 days', updated_at=NOW()
      WHERE company_id=? AND status='pending_verification'`, [record.company_id]);
    return record;
  });
}

export async function createPasswordResetRequest(db, email) {
  const normalizedEmail = normalizeEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) return null;
  const user = await getRow(db, 'SELECT id, email, name FROM users WHERE email = ? AND email_verified = TRUE', [normalizedEmail]);
  if (!user) return null;
  const token = randomBytes(32).toString('base64url');
  await withTransaction(db, async tx => {
    await query(tx, `UPDATE password_reset_tokens SET consumed_at = NOW()
      WHERE user_id = ? AND consumed_at IS NULL`, [user.id]);
    await query(tx, `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at)
      VALUES (?, ?, ?)`, [tokenHash(token), user.id, new Date(Date.now() + 60 * 60 * 1000).toISOString()]);
  });
  return { token, email: user.email, name: user.name };
}

export async function resetPasswordWithToken(db, token, password) {
  if (typeof token !== 'string' || token.length < 30 || token.length > 200) return false;
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('Le mot de passe doit contenir entre 12 et 128 caractères.');
  }
  return withTransaction(db, async tx => {
    const record = await getRow(tx, `SELECT user_id FROM password_reset_tokens
      WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > NOW()
      FOR UPDATE`, [tokenHash(token)]);
    if (!record) return false;
    await query(tx, 'UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(password), record.user_id]);
    await query(tx, `UPDATE password_reset_tokens SET consumed_at = NOW()
      WHERE user_id = ? AND consumed_at IS NULL`, [record.user_id]);
    await query(tx, 'DELETE FROM auth_sessions WHERE user_id = ?', [record.user_id]);
    return true;
  });
}

export async function authenticateAccount(db, { email, password }) {
  const normalizedEmail = normalizeEmail(email);
  if (typeof password !== 'string' || password.length > 128) return null;
  const user = await getRow(db, `
    SELECT u.id, u.email, u.name, u.role, u.company_id, u.password_hash, u.email_verified, u.account_status,
           c.name AS company_name
    FROM users u JOIN companies c ON c.id = u.company_id WHERE u.email = ?
  `, [normalizedEmail]);
  const valid = user ? verifyPassword(password, user.password_hash)
    : verifyPassword(password, DUMMY_PASSWORD_HASH);
  if (!user || user.account_status === 'suspended' || !valid) return null;
  if (!user.email_verified) return { unverified: true, email: user.email };
  return {
    userId: user.id, companyId: user.company_id, companyName: user.company_name,
    email: user.email, name: user.name, role: user.role
  };
}
