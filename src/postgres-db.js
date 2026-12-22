import pg from 'pg';
import dotenv from 'dotenv';
import { SYSCOHADA_ACCOUNTS } from './syscohada.js';
export { SYSCOHADA_ACCOUNTS };

dotenv.config();
const { Pool } = pg;

export function getDb() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL doit être défini pour se connecter à PostgreSQL.');
  }
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'nafa-saas'
  });
}

function postgresPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export async function query(db, sql, params = []) {
  return db.query(postgresPlaceholders(sql), params);
}

export async function getRow(db, sql, params = []) {
  const result = await query(db, sql, params);
  return result.rows[0] || null;
}

export async function getRows(db, sql, params = []) {
  const result = await query(db, sql, params);
  return result.rows;
}

export async function withTransaction(db, operation) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function initSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL,
      regime_tva TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      currency TEXT NOT NULL DEFAULT 'FCFA', ninea TEXT NOT NULL DEFAULT '',
      tva_rate NUMERIC NOT NULL DEFAULT 18, phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '', legal_form TEXT NOT NULL DEFAULT 'SARL',
      activity TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id),
      whatsapp_number TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      role TEXT NOT NULL, email TEXT, password_hash TEXT
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_account_status_check;
    ALTER TABLE users ADD CONSTRAINT users_account_status_check CHECK (account_status IN ('active','suspended'));
    ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS company_subscriptions (
      company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      plan_code TEXT NOT NULL DEFAULT 'essai',
      status TEXT NOT NULL CHECK (status IN ('pending_verification','trialing','active','cancel_at_period_end','canceled','expired','suspended')),
      trial_started_at TIMESTAMPTZ, trial_ends_at TIMESTAMPTZ,
      current_period_end TIMESTAMPTZ, canceled_at TIMESTAMPTZ,
      suspended_at TIMESTAMPTZ, status_before_suspension TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE company_subscriptions ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
    ALTER TABLE company_subscriptions ADD COLUMN IF NOT EXISTS status_before_suspension TEXT;
    ALTER TABLE company_subscriptions DROP CONSTRAINT IF EXISTS company_subscriptions_status_check;
    ALTER TABLE company_subscriptions ADD CONSTRAINT company_subscriptions_status_check
      CHECK (status IN ('pending_verification','trialing','active','cancel_at_period_end','canceled','expired','suspended'));
    CREATE TABLE IF NOT EXISTS commercial_payment_orders (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      plan_code TEXT NOT NULL CHECK (plan_code IN ('mensuel','annuel')),
      amount_fcfa INTEGER NOT NULL CHECK (amount_fcfa IN (5000,50000)),
      provider TEXT NOT NULL DEFAULT 'wave', provider_token TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','canceled','failed','refunded')),
      refunded_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), completed_at TIMESTAMPTZ
    );
    ALTER TABLE commercial_payment_orders ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
    ALTER TABLE commercial_payment_orders DROP CONSTRAINT IF EXISTS commercial_payment_orders_status_check;
    ALTER TABLE commercial_payment_orders ADD CONSTRAINT commercial_payment_orders_status_check
      CHECK (status IN ('pending','completed','canceled','failed','refunded'));
    ALTER TABLE commercial_payment_orders DROP CONSTRAINT IF EXISTS commercial_payment_orders_plan_code_check;
    ALTER TABLE commercial_payment_orders DROP CONSTRAINT IF EXISTS commercial_payment_orders_amount_fcfa_check;
    ALTER TABLE commercial_payment_orders ADD CONSTRAINT commercial_payment_orders_amount_fcfa_check CHECK (amount_fcfa >= 0);
    CREATE TABLE IF NOT EXISTS platform_audit_log (
      id TEXT PRIMARY KEY, actor_email TEXT NOT NULL, company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
      action TEXT NOT NULL, details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS platform_admins (
      email TEXT PRIMARY KEY,
      added_by_email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS platform_plans (
      plan_code TEXT PRIMARY KEY, label TEXT NOT NULL, amount_fcfa INTEGER NOT NULL DEFAULT 0 CHECK (amount_fcfa >= 0),
      duration_days INTEGER NOT NULL CHECK (duration_days BETWEEN 1 AND 3660),
      enabled BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO platform_plans (plan_code, label, amount_fcfa, duration_days) VALUES
      ('essai', 'Essai gratuit', 0, 30), ('mensuel', 'Offre mensuelle', 5000, 30), ('annuel', 'Offre annuelle', 50000, 365)
    ON CONFLICT (plan_code) DO NOTHING;
    CREATE TABLE IF NOT EXISTS platform_plan_change_requests (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      requested_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      requested_plan_code TEXT NOT NULL REFERENCES platform_plans(plan_code),
      message TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      reviewed_by_email TEXT, review_note TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_platform_plan_requests_status ON platform_plan_change_requests(status, created_at DESC);
    CREATE TABLE IF NOT EXISTS platform_feature_grants (
      company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      feature_key TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
      granted_by_email TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_id, feature_key)
    );
    CREATE TABLE IF NOT EXISTS platform_user_feature_grants (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      feature_key TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
      granted_by_email TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, feature_key)
    );
    INSERT INTO platform_feature_grants (company_id, feature_key, enabled, granted_by_email)
    SELECT c.id, f.feature_key, TRUE, 'system:default'
    FROM companies c CROSS JOIN (VALUES ('advanced_reports'), ('sage_export'), ('ai_assistant'),
      ('multi_company'), ('cabinet_access'), ('annual_statements')) AS f(feature_key)
    ON CONFLICT (company_id, feature_key) DO NOTHING;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS selected_company_id TEXT;
    CREATE TABLE IF NOT EXISTS accountant_company_access (
      company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      accountant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      granted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ,
      PRIMARY KEY (company_id, accountant_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS accounts (
      id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id), code TEXT NOT NULL,
      label TEXT NOT NULL, class INTEGER NOT NULL, type TEXT NOT NULL,
      UNIQUE(company_id, code)
    );
    CREATE TABLE IF NOT EXISTS journal_entries (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id),
      entry_date DATE NOT NULL, description TEXT NOT NULL, type TEXT NOT NULL,
      montant NUMERIC NOT NULL, source TEXT NOT NULL, confidence NUMERIC NOT NULL,
      status TEXT NOT NULL DEFAULT 'posted', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_journal_entries_company_date
      ON journal_entries(company_id, entry_date DESC, created_at DESC);
    CREATE TABLE IF NOT EXISTS pending_journal_entries (
      id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      message_raw TEXT NOT NULL, proposal_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      journal_entry_id TEXT REFERENCES journal_entries(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), resolved_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_pending_entries_company_status
      ON pending_journal_entries(company_id, status, created_at DESC);
    CREATE TABLE IF NOT EXISTS journal_lines (
      id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
      account_code TEXT NOT NULL, debit_amount NUMERIC NOT NULL DEFAULT 0,
      credit_amount NUMERIC NOT NULL DEFAULT 0, label TEXT,
      CHECK (debit_amount >= 0 AND credit_amount >= 0)
    );
    CREATE INDEX IF NOT EXISTS idx_jl_account ON journal_lines(account_code);
    CREATE INDEX IF NOT EXISTS idx_jl_entry ON journal_lines(entry_id);
    CREATE TABLE IF NOT EXISTS conversations (
      id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id), message_raw TEXT NOT NULL,
      response_json TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function getCompanyDetails(db, companyId) {
  const company = await getRow(db, 'SELECT * FROM companies WHERE id = ?', [companyId]);
  if (!company) return null;
  const user = await getRow(db,
    'SELECT * FROM users WHERE company_id = ? ORDER BY id ASC LIMIT 1', [companyId]);
  return {
    id: company.id, name: company.name, country: company.country,
    regime_tva: company.regime_tva || 'non-assujetti',
    tva_rate: Number(company.tva_rate ?? 18), currency: company.currency || 'FCFA',
    ninea: company.ninea || '', phone: company.phone || user?.whatsapp_number || '',
    address: company.address || '', legal_form: company.legal_form || 'SARL',
    activity: company.activity || '', created_at: company.created_at,
    owner_name: user?.name || '', owner_whatsapp: user?.whatsapp_number || ''
  };
}

export async function updateCompanyDetails(db, companyId, data = {}) {
  const {
    name, country, regime_tva, tva_rate, currency = 'FCFA', ninea = '', phone = '',
    address = '', legal_form = 'SARL', activity = '', owner_name = '', owner_whatsapp = ''
  } = data;
  if (!name || !name.trim()) throw new Error("Le nom de l'entreprise est obligatoire.");
  const safeRegime = ['assujetti', 'non-assujetti'].includes(regime_tva) ? regime_tva : 'non-assujetti';
  const safeRate = Number.isFinite(Number(tva_rate)) && Number(tva_rate) >= 0 ? Number(tva_rate) : 18;
  await withTransaction(db, async tx => {
    await query(tx, `UPDATE companies SET name=?, country=?, regime_tva=?, tva_rate=?, currency=?,
      ninea=?, phone=?, address=?, legal_form=?, activity=? WHERE id=?`, [
      name.trim(), (country || 'Sénégal').trim(), safeRegime, safeRate, currency.trim(),
      ninea.trim(), phone.trim(), address.trim(), legal_form.trim(), activity.trim(), companyId
    ]);
    if (owner_name || owner_whatsapp) {
      const user = await getRow(tx, 'SELECT id FROM users WHERE company_id=? LIMIT 1', [companyId]);
      if (user) {
        await query(tx, `UPDATE users SET name=COALESCE(?, name),
          whatsapp_number=COALESCE(?, whatsapp_number) WHERE id=?`,
        [owner_name?.trim() || null, owner_whatsapp?.trim() || null, user.id]);
      } else {
        await query(tx, `INSERT INTO users (id, company_id, whatsapp_number, name, role)
          VALUES (?, ?, ?, ?, 'owner')`,
        [`user-${Date.now()}`, companyId, owner_whatsapp?.trim() || '+22100000000', owner_name?.trim() || 'Dirigeant']);
      }
    }
  });
  return getCompanyDetails(db, companyId);
}

export async function insertJournalEntry(db, data) {
  const {
    id, company_id, entry_date = new Date().toISOString().slice(0, 10),
    description, type, montant, source, confidence, status = 'posted', lines = [], message_raw = ''
  } = data;
  if (!Array.isArray(lines) || lines.length < 2) throw new Error('Une écriture comptable doit comporter au moins 2 lignes.');
  let totalDebit = 0;
  let totalCredit = 0;
  for (const line of lines) {
    const debit = Number(line.debit_amount) || 0;
    const credit = Number(line.credit_amount) || 0;
    if (debit < 0 || credit < 0) throw new Error('Les montants de débit et crédit doivent être positifs ou nuls.');
    totalDebit += debit;
    totalCredit += credit;
  }
  if (Math.abs(totalDebit - totalCredit) > 0.001) throw new Error('Écriture déséquilibrée.');
  if (Math.abs(totalDebit - Number(montant)) > 0.001) throw new Error('Le montant ne correspond pas au total des lignes.');
  await withTransaction(db, async tx => {
    await query(tx, `INSERT INTO journal_entries
      (id, company_id, entry_date, description, type, montant, source, confidence, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, company_id, entry_date, description, type, montant, source, confidence, status]);
    for (const line of lines) {
      await query(tx, `INSERT INTO journal_lines
        (entry_id, account_code, debit_amount, credit_amount, label) VALUES (?, ?, ?, ?, ?)`,
      [id, line.account_code, Number(line.debit_amount) || 0,
        Number(line.credit_amount) || 0, line.label || description]);
    }
    if (message_raw) {
      await query(tx, `INSERT INTO conversations (company_id, message_raw, response_json)
        VALUES (?, ?, ?)`, [company_id, message_raw, JSON.stringify({
        entry_id: id, type, montant, source, confidence, lines
      })]);
    }
  });
  return { id, totalDebit, totalCredit };
}
