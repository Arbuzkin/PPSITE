const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pool, DATA_DIR } = require('./db');
const { getPermissionsForRole, hasPermission } = require('./ops');

const SECRETS_FILE = path.join(DATA_DIR, 'vault_secrets.txt');
const SESSION_COOKIE_NAME = 'jg_admin_session';
const SESSION_TTL_HOURS = 24 * 7; // 7 days
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

const SECRETS = {
  setupKey: '',
  sessionSecret: ''
};

function writeSecretsFile(setupKey) {
  const secretsText = [
    '# JACKPOT GRID — КЛЮЧИ АДМИНИСТРАТОРА (НЕ ПУБЛИКОВАТЬ!)',
    `# Сформировано: ${new Date().toISOString()}`,
    'ADMIN_LOGIN_URL=/admin/login',
    'ADMIN_REGISTER_URL=/admin/register',
    `ADMIN_SETUP_KEY=${setupKey}`,
    ''
  ].join('\n');

  try {
    fs.writeFileSync(SECRETS_FILE, secretsText, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Ignore file mode warning on Windows
  }
}

async function getOrCreateSetting(key, envValue, generatorFn) {
  if (envValue && envValue.trim()) {
    return envValue.trim();
  }
  const [rows] = await pool.query(
    'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
    [key]
  );
  if (rows.length > 0 && rows[0].setting_value) {
    return rows[0].setting_value;
  }
  const generated = generatorFn();
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    [key, generated]
  );
  return generated;
}

async function initSecrets() {
  const setupKey = await getOrCreateSetting(
    'admin_setup_key',
    process.env.ADMIN_SETUP_KEY,
    () => `JG-KEY-${crypto.randomBytes(12).toString('hex').toUpperCase()}`
  );

  const sessionSecret = await getOrCreateSetting(
    'session_secret',
    process.env.SESSION_SECRET,
    () => crypto.randomBytes(32).toString('hex')
  );

  const [lockRows] = await pool.query(
    'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
    ['lock_master_registration']
  );
  if (lockRows.length === 0) {
    await pool.query(
      'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)',
      ['lock_master_registration', '0']
    );
  }

  SECRETS.setupKey = setupKey;
  SECRETS.sessionSecret = sessionSecret;
  writeSecretsFile(setupKey);

  return SECRETS;
}

async function rotateMasterSetupKey() {
  const newKey = `JG-KEY-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    ['admin_setup_key', newKey]
  );
  SECRETS.setupKey = newKey;
  writeSecretsFile(newKey);
  return newKey;
}

async function rotateSessionSecret() {
  const newSecret = crypto.randomBytes(32).toString('hex');
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    ['session_secret', newSecret]
  );
  SECRETS.sessionSecret = newSecret;
  await pool.query('DELETE FROM sessions');
  return true;
}

async function cleanExpiredSessions() {
  const [rows] = await pool.query('SELECT token, expires_at FROM sessions');
  const now = Date.now();
  let removed = 0;
  for (const row of rows) {
    if (new Date(row.expires_at).getTime() < now) {
      await pool.query('DELETE FROM sessions WHERE token = ?', [row.token]);
      removed += 1;
    }
  }
  return removed;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function signToken(rawToken) {
  const sig = crypto
    .createHmac('sha256', SECRETS.sessionSecret)
    .update(rawToken)
    .digest('hex');
  return `${rawToken}.${sig}`;
}

function verifySignedToken(cookieValue) {
  if (!cookieValue || typeof cookieValue !== 'string' || !SECRETS.sessionSecret) return null;
  const dotIdx = cookieValue.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const rawToken = cookieValue.slice(0, dotIdx);
  const sig = cookieValue.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', SECRETS.sessionSecret)
    .update(rawToken)
    .digest('hex');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return rawToken;
}

async function createSession(adminId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();
  await pool.query(
    'INSERT INTO sessions (token, admin_id, expires_at) VALUES (?, ?, ?)',
    [rawToken, adminId, expiresAt]
  );
  return {
    signedCookie: signToken(rawToken),
    expiresAt
  };
}

async function getAdminFromRequest(req) {
  const cookieVal = req.cookies?.[SESSION_COOKIE_NAME];
  const rawToken = verifySignedToken(cookieVal);
  if (!rawToken) return null;

  const [rows] = await pool.query(
    `
      SELECT s.token, s.expires_at, a.id, a.username, a.display_name, a.role, a.is_active
      FROM sessions s
      JOIN admins a ON a.id = s.admin_id
      WHERE s.token = ?
      LIMIT 1
    `,
    [rawToken]
  );

  if (rows.length === 0) return null;
  const row = rows[0];
  if (!row.is_active || new Date(row.expires_at).getTime() < Date.now()) {
    await pool.query('DELETE FROM sessions WHERE token = ?', [rawToken]);
    return null;
  }
  const role = row.role || 'editor';
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role,
    permissions: getPermissionsForRole(role),
    token: row.token
  };
}

async function deleteSessionFromRequest(req) {
  const cookieVal = req.cookies?.[SESSION_COOKIE_NAME];
  const rawToken = verifySignedToken(cookieVal);
  if (rawToken) {
    await pool.query('DELETE FROM sessions WHERE token = ?', [rawToken]);
  }
}

function safeCompareStrings(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Simple in-memory rate limiter for auth endpoints
const attemptsMap = new Map();
function checkRateLimit(ip, bucket = 'default', maxAttempts = 12, windowMs = 15 * 60 * 1000) {
  const key = `${bucket}:${ip || 'unknown'}`;
  const now = Date.now();
  const entry = attemptsMap.get(key);
  if (!entry || now > entry.resetAt) {
    attemptsMap.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: maxAttempts - 1 };
  }
  if (entry.count >= maxAttempts) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  entry.count += 1;
  return { allowed: true, remaining: maxAttempts - entry.count };
}

async function requireAdmin(req, res, next) {
  const admin = await getAdminFromRequest(req);
  if (!admin) {
    return res.status(401).json({ error: 'Требуется авторизация администратора' });
  }
  req.admin = admin;
  next();
}

function requirePermission(permission) {
  return async (req, res, next) => {
    const admin = await getAdminFromRequest(req);
    if (!admin) {
      return res.status(401).json({ error: 'Требуется авторизация' });
    }
    if (!hasPermission(admin.role, permission)) {
      return res.status(403).json({
        error: `Недостаточно прав для раздела «${permission}» (ваша роль: ${admin.role})`
      });
    }
    req.admin = admin;
    next();
  };
}

module.exports = {
  SECRETS,
  SESSION_COOKIE_NAME,
  SESSION_TTL_HOURS,
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MINUTES,
  initSecrets,
  rotateMasterSetupKey,
  rotateSessionSecret,
  cleanExpiredSessions,
  hashPassword,
  verifyPassword,
  createSession,
  getAdminFromRequest,
  deleteSessionFromRequest,
  safeCompareStrings,
  checkRateLimit,
  requireAdmin,
  requirePermission
};
