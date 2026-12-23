require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const multer = require('multer');
const AdmZip = require('adm-zip');

const { pool, DB_CONFIG, initDatabase } = require('./db');
const {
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
} = require('./auth');
const {
  VALID_ROLES,
  ROLE_LABELS,
  getSlaHours,
  logAuditEvent,
  createBackup,
  resolveBackupPath,
  verifyBackup,
  restoreBackup,
  createIntegrityBaseline,
  checkIntegrity,
  inspectRequestForProbes,
  getInfrastructureSummary
} = require('./ops');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const PRIVATE_VIEWS_DIR = path.join(__dirname, 'private_views');
const GAME_DIR = path.join(PUBLIC_DIR, 'game');
const UPLOADS_DIR = path.join(PUBLIC_DIR, 'uploads');
const TEMP_DIR = path.join(__dirname, 'data', 'tmp');

for (const dir of [PUBLIC_DIR, PRIVATE_VIEWS_DIR, GAME_DIR, UPLOADS_DIR, TEMP_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// Global security headers (ПК 2.4)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Suspicious request probe monitoring (ПО 4 / ПК 2.4)
app.use((req, res, next) => {
  const probe = inspectRequestForProbes(req.originalUrl || req.url);
  if (probe) {
    logAuditEvent({
      eventType: `security.${probe.name}`,
      severity: probe.severity,
      ipAddress: getClientIp(req),
      target: String(req.originalUrl || req.url).slice(0, 160),
      details: `Обнаружен подозрительный шаблон запроса (${req.method})`
    });
    if (probe.name === 'path_traversal') {
      return res.status(400).json({ error: 'Запрос отклонён политикой безопасности' });
    }
  }
  next();
});

// Cross-origin isolation headers for Godot 4 HTML5 (SharedArrayBuffer support)
function applyGodotIsolationHeaders(_req, res, next) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  next();
}

app.use('/game', (_req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});

app.use((req, res, next) => {
  if (req.path === '/' || req.path === '/index.html' || req.path === '/play' || req.path === '/play.html') {
    return applyGodotIsolationHeaders(req, res, next);
  }
  next();
});

// Public static files (does NOT contain private admin views)
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    }
  }
}));

// ---------- Helpers ----------
function slugify(input) {
  const cyrillicMap = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z',
    и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
    с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
    ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
  };
  const transliterated = String(input || '')
    .toLowerCase()
    .split('')
    .map((ch) => (cyrillicMap[ch] !== undefined ? cyrillicMap[ch] : ch))
    .join('');

  const cleaned = transliterated
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);

  return cleaned || `devlog-${Date.now()}`;
}

function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
}

function setSessionCookie(res, signedCookie) {
  res.cookie(SESSION_COOKIE_NAME, signedCookie, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_TTL_HOURS * 3600 * 1000,
    path: '/'
  });
}

function formatMysqlDate(dt) {
  return dt.toISOString().slice(0, 19).replace('T', ' ');
}

function getDemoStatus() {
  const indexPath = path.join(GAME_DIR, 'index.html');
  const available = fs.existsSync(indexPath);
  let files = [];
  let totalSize = 0;
  let updatedAt = null;

  if (fs.existsSync(GAME_DIR)) {
    const entries = fs.readdirSync(GAME_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.gitkeep') continue;
      if (entry.isFile()) {
        const stat = fs.statSync(path.join(GAME_DIR, entry.name));
        files.push({ name: entry.name, size: stat.size });
        totalSize += stat.size;
        if (!updatedAt || stat.mtime > updatedAt) {
          updatedAt = stat.mtime;
        }
      }
    }
  }

  return {
    available,
    entryUrl: available ? '/game/index.html' : null,
    fileCount: files.length,
    totalSizeBytes: totalSize,
    files,
    updatedAt: updatedAt ? updatedAt.toISOString() : null
  };
}

// Multer setups
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const safeName = `cover-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
      cb(null, safeName);
    }
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedExt.has(ext)) {
      return cb(new Error('Разрешены только изображения PNG, JPG, WEBP или GIF'));
    }
    cb(null, true);
  }
});

const zipUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, TEMP_DIR),
    filename: (_req, _file, cb) => cb(null, `godot-build-${Date.now()}.zip`)
  }),
  limits: { fileSize: 150 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== '.zip') {
      return cb(new Error('Загрузите .zip архив с веб-экспортом Godot'));
    }
    cb(null, true);
  }
});

// ---------- Public Multi-Page Routes ----------
app.get('/', applyGodotIsolationHeaders, (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/play', applyGodotIsolationHeaders, (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'play.html'));
});

app.get('/news', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'news.html'));
});

app.get('/news/:slug', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'news.html'));
});

app.get('/about', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'about.html'));
});

app.get('/support', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'support.html'));
});

// ---------- Admin Panel Pages ----------
app.get(['/admin/login', '/admin/register'], async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Cache-Control', 'no-store');
  const admin = await getAdminFromRequest(req);
  if (admin) {
    return res.redirect('/admin');
  }
  res.sendFile(path.join(PRIVATE_VIEWS_DIR, 'admin-auth.html'));
});

app.get('/admin', async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Cache-Control', 'no-store');
  const admin = await getAdminFromRequest(req);
  if (!admin) {
    return res.redirect('/admin/login');
  }
  res.sendFile(path.join(PRIVATE_VIEWS_DIR, 'admin-studio.html'));
});

// ---------- Public API ----------
app.get('/api/demo/status', (_req, res) => {
  res.json(getDemoStatus());
});

app.get('/api/posts', async (req, res) => {
  const tag = String(req.query.tag || '').trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 100);
  const offset = Math.max(parseInt(req.query.offset || '0', 10) || 0, 0);

  let rows;
  let totalRows;
  if (tag && tag !== 'all') {
    [rows] = await pool.query(
      `
        SELECT id, slug, title_ru, title_en, summary_ru, summary_en, content_ru, content_en,
               tag, version, cover_image, author_name, created_at, updated_at
        FROM posts
        WHERE published = 1 AND tag = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      `,
      [tag]
    );
    [totalRows] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM posts WHERE published = 1 AND tag = ?',
      [tag]
    );
  } else {
    [rows] = await pool.query(
      `
        SELECT id, slug, title_ru, title_en, summary_ru, summary_en, content_ru, content_en,
               tag, version, cover_image, author_name, created_at, updated_at
        FROM posts
        WHERE published = 1
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      `
    );
    [totalRows] = await pool.query('SELECT COUNT(*) AS cnt FROM posts WHERE published = 1');
  }

  res.json({ posts: rows, total: Number(totalRows[0]?.cnt || 0) });
});

app.get('/api/posts/:slug', async (req, res) => {
  const admin = await getAdminFromRequest(req);
  const slug = String(req.params.slug || '');
  const [rows] = admin
    ? await pool.query('SELECT * FROM posts WHERE slug = ? LIMIT 1', [slug])
    : await pool.query('SELECT * FROM posts WHERE slug = ? AND published = 1 LIMIT 1', [slug]);

  if (rows.length === 0) {
    return res.status(404).json({ error: 'Запись не найдена' });
  }
  res.json({ post: rows[0] });
});

// ---------- Public Support API (ПО 6 / ПК 2.5) ----------
app.post('/api/support/tickets', async (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip, 'support_ticket', 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Слишком много обращений. Повторите через ${rl.retryAfterSec} сек.` });
  }

  const { requester_name, requester_contact, category, priority, subject, description } = req.body || {};
  const cleanName = String(requester_name || '').trim().slice(0, 128);
  const cleanContact = String(requester_contact || '').trim().slice(0, 160);
  const cleanSubject = String(subject || '').trim().slice(0, 255);
  const cleanDesc = String(description || '').trim().slice(0, 4000);

  if (!cleanName || !cleanContact || !cleanSubject || !cleanDesc) {
    return res.status(400).json({ error: 'Заполните имя, контакт, тему и описание проблемы' });
  }

  const allowedCats = new Set(['bug', 'launch', 'access', 'other']);
  const allowedPri = new Set(['low', 'normal', 'high', 'critical']);
  const finalCat = allowedCats.has(category) ? category : 'other';
  const finalPri = allowedPri.has(priority) ? priority : 'normal';
  const slaHours = getSlaHours(finalPri);
  const slaDueAt = formatMysqlDate(new Date(Date.now() + slaHours * 3600 * 1000));

  const [maxRows] = await pool.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM support_tickets');
  const nextSeq = 1001 + Number(maxRows[0]?.max_id || 0);
  const code = `JG-TKT-${nextSeq}`;

  const [info] = await pool.query(
    `
      INSERT INTO support_tickets (
        ticket_code, requester_name, requester_contact, category, priority,
        sla_hours, sla_due_at, status, subject, description
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
    `,
    [code, cleanName, cleanContact, finalCat, finalPri, slaHours, slaDueAt, cleanSubject, cleanDesc]
  );

  await logAuditEvent({
    eventType: 'support.ticket.create',
    severity: finalPri === 'critical' ? 'warning' : 'info',
    actorUsername: cleanName,
    ipAddress: ip,
    target: code,
    details: `${finalCat}/${finalPri}: ${cleanSubject}`
  });

  const [created] = await pool.query(
    'SELECT ticket_code, category, priority, sla_hours, sla_due_at, status, subject, created_at FROM support_tickets WHERE id = ? LIMIT 1',
    [Number(info.insertId)]
  );
  res.status(201).json({ ticket: created[0] });
});

app.get('/api/support/tickets/:code', async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const [rows] = await pool.query(
    `
      SELECT ticket_code, category, priority, sla_hours, sla_due_at, status, subject,
             description, public_reply, assigned_to, created_at, updated_at, resolved_at
      FROM support_tickets
      WHERE UPPER(ticket_code) = ?
      LIMIT 1
    `,
    [code]
  );
  if (rows.length === 0) {
    return res.status(404).json({ error: 'Обращение с таким номером не найдено' });
  }
  res.json({ ticket: rows[0] });
});

// ---------- Admin Auth API ----------
app.get(['/api/admin/status', '/api/vault/status'], async (req, res) => {
  const admin = await getAdminFromRequest(req);
  const [countRows] = await pool.query('SELECT COUNT(*) AS cnt FROM admins');
  const [lockRows] = await pool.query(
    'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
    ['lock_master_registration']
  );
  const adminCount = Number(countRows[0]?.cnt || 0);
  const masterKeyLocked = lockRows[0]?.setting_value === '1';

  res.json({
    authenticated: Boolean(admin),
    admin: admin
      ? {
          id: admin.id,
          username: admin.username,
          displayName: admin.displayName,
          role: admin.role,
          roleLabel: ROLE_LABELS[admin.role] || admin.role,
          permissions: admin.permissions
        }
      : null,
    adminCount,
    masterKeyLocked
  });
});

app.post(['/api/admin/register', '/api/vault/register'], async (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip, 'admin_register', 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    await logAuditEvent({
      eventType: 'auth.rate_limit',
      severity: 'warning',
      ipAddress: ip,
      target: '/api/admin/register',
      details: 'Превышен лимит попыток регистрации'
    });
    return res.status(429).json({ error: `Превышен лимит попыток. Повторите через ${rl.retryAfterSec} сек.` });
  }

  const { username, displayName, password, setupKey } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanDisplay = String(displayName || cleanUser).trim();
  const cleanPass = String(password || '');
  const cleanKey = String(setupKey || '').trim();

  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUser)) {
    return res.status(400).json({ error: 'Логин должен содержать 3–32 латинских символа, цифры или _ . -' });
  }
  if (cleanPass.length < 8) {
    return res.status(400).json({ error: 'Пароль должен быть не короче 8 символов' });
  }
  if (!cleanKey) {
    return res.status(400).json({ error: 'Необходим мастер-ключ или одноразовый инвайт-код' });
  }

  const [countRows] = await pool.query('SELECT COUNT(*) AS cnt FROM admins');
  const adminCount = Number(countRows[0]?.cnt || 0);
  const [lockRows] = await pool.query(
    'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
    ['lock_master_registration']
  );
  const masterKeyLocked = lockRows[0]?.setting_value === '1';

  let usedInviteCode = null;
  let assignedRole = adminCount === 0 ? 'admin' : 'editor';
  const matchesMasterKey = safeCompareStrings(cleanKey, SECRETS.setupKey);

  if (matchesMasterKey) {
    if (adminCount > 0 && masterKeyLocked) {
      await logAuditEvent({
        eventType: 'auth.register.blocked',
        severity: 'warning',
        actorUsername: cleanUser,
        ipAddress: ip,
        target: '/api/admin/register',
        details: 'Попытка регистрации по заблокированному мастер-ключу'
      });
      return res.status(403).json({
        error: 'Регистрация по мастер-ключу заблокирована. Используйте одноразовый инвайт-код от действующего администратора.'
      });
    }
    if (adminCount === 0) assignedRole = 'admin';
  } else {
    const [invRows] = await pool.query(
      'SELECT code, assigned_role, expires_at, used_at FROM invite_codes WHERE code = ? LIMIT 1',
      [cleanKey]
    );
    const invite = invRows[0];
    if (!invite || invite.used_at || new Date(invite.expires_at).getTime() < Date.now()) {
      await logAuditEvent({
        eventType: 'auth.register.invalid_key',
        severity: 'warning',
        actorUsername: cleanUser,
        ipAddress: ip,
        target: '/api/admin/register',
        details: 'Недействительный или просроченный ключ регистрации'
      });
      return res.status(403).json({ error: 'Недействительный или просроченный ключ регистрации' });
    }
    usedInviteCode = invite.code;
    assignedRole = VALID_ROLES.has(invite.assigned_role) ? invite.assigned_role : 'editor';
  }

  const [existingUsers] = await pool.query(
    'SELECT id FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1',
    [cleanUser]
  );
  if (existingUsers.length > 0) {
    return res.status(409).json({ error: 'Администратор с таким логином уже существует' });
  }

  const passwordHash = hashPassword(cleanPass);
  const [result] = await pool.query(
    'INSERT INTO admins (username, display_name, password_hash, role, is_active, last_login_at, last_login_ip) VALUES (?, ?, ?, ?, 1, NOW(), ?)',
    [cleanUser, cleanDisplay || cleanUser, passwordHash, assignedRole, ip]
  );

  const newAdminId = Number(result.insertId);
  if (usedInviteCode) {
    await pool.query(
      'UPDATE invite_codes SET used_by = ?, used_at = NOW() WHERE code = ?',
      [newAdminId, usedInviteCode]
    );
  }

  await logAuditEvent({
    eventType: 'auth.register.ok',
    severity: 'info',
    actorUsername: cleanUser,
    actorRole: assignedRole,
    ipAddress: ip,
    target: `user:${cleanUser}`,
    details: usedInviteCode ? `Регистрация по инвайту ${usedInviteCode}` : 'Регистрация по мастер-ключу'
  });

  const session = await createSession(newAdminId);
  setSessionCookie(res, session.signedCookie);

  res.status(201).json({
    ok: true,
    redirect: '/admin',
    admin: { id: newAdminId, username: cleanUser, displayName: cleanDisplay, role: assignedRole }
  });
});

app.post(['/api/admin/login', '/api/vault/login'], async (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip, 'admin_login', 12, 15 * 60 * 1000);
  if (!rl.allowed) {
    await logAuditEvent({
      eventType: 'auth.rate_limit',
      severity: 'warning',
      ipAddress: ip,
      target: '/api/admin/login',
      details: 'Превышен лимит попыток входа (rate-limit)'
    });
    return res.status(429).json({ error: `Слишком много попыток входа. Подождите ${rl.retryAfterSec} сек.` });
  }

  const { username, password } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');

  const [rows] = await pool.query(
    'SELECT id, username, display_name, password_hash, role, is_active, failed_login_attempts, locked_until FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1',
    [cleanUser]
  );
  const row = rows[0];

  if (!row) {
    await logAuditEvent({
      eventType: 'auth.login.fail',
      severity: 'warning',
      actorUsername: cleanUser || 'unknown',
      ipAddress: ip,
      target: '/api/admin/login',
      details: 'Неизвестный логин'
    });
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }

  if (!row.is_active) {
    await logAuditEvent({
      eventType: 'auth.login.disabled',
      severity: 'warning',
      actorUsername: row.username,
      actorRole: row.role,
      ipAddress: ip,
      target: `user:${row.username}`,
      details: 'Попытка входа в заблокированную администратором учётную запись'
    });
    return res.status(403).json({ error: 'Учётная запись отключена администратором' });
  }

  if (row.locked_until && new Date(row.locked_until.replace(' ', 'T') + 'Z').getTime() > Date.now()) {
    return res.status(423).json({
      error: `Учётная запись временно заблокирована после ${MAX_FAILED_ATTEMPTS} неудачных попыток. Повторите позже или обратитесь к администратору.`
    });
  }

  if (!verifyPassword(cleanPass, row.password_hash)) {
    const nextAttempts = Number(row.failed_login_attempts || 0) + 1;
    if (nextAttempts >= MAX_FAILED_ATTEMPTS) {
      const lockUntil = formatMysqlDate(new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000));
      await pool.query(
        'UPDATE admins SET failed_login_attempts = ?, locked_until = ? WHERE id = ?',
        [nextAttempts, lockUntil, row.id]
      );
      await logAuditEvent({
        eventType: 'auth.account.locked',
        severity: 'critical',
        actorUsername: row.username,
        actorRole: row.role,
        ipAddress: ip,
        target: `user:${row.username}`,
        details: `Автоблокировка на ${LOCKOUT_MINUTES} мин после ${nextAttempts} неудачных попыток входа`
      });
    } else {
      await pool.query('UPDATE admins SET failed_login_attempts = ? WHERE id = ?', [nextAttempts, row.id]);
      await logAuditEvent({
        eventType: 'auth.login.fail',
        severity: 'warning',
        actorUsername: row.username,
        actorRole: row.role,
        ipAddress: ip,
        target: `user:${row.username}`,
        details: `Неверный пароль (попытка ${nextAttempts} из ${MAX_FAILED_ATTEMPTS})`
      });
    }
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }

  await pool.query(
    'UPDATE admins SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW(), last_login_ip = ? WHERE id = ?',
    [ip, row.id]
  );

  await logAuditEvent({
    eventType: 'auth.login.ok',
    severity: 'info',
    actorUsername: row.username,
    actorRole: row.role,
    ipAddress: ip,
    target: `user:${row.username}`,
    details: 'Успешный вход в админ-панель'
  });

  const session = await createSession(row.id);
  setSessionCookie(res, session.signedCookie);

  res.json({
    ok: true,
    redirect: '/admin',
    admin: { id: row.id, username: row.username, displayName: row.display_name, role: row.role }
  });
});

app.post(['/api/admin/logout', '/api/vault/logout'], async (req, res) => {
  const admin = await getAdminFromRequest(req);
  await deleteSessionFromRequest(req);
  if (admin) {
    await logAuditEvent({
      eventType: 'auth.logout',
      severity: 'info',
      actorUsername: admin.username,
      actorRole: admin.role,
      ipAddress: getClientIp(req),
      target: `user:${admin.username}`,
      details: 'Выход из админ-панели'
    });
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

// ---------- Admin Studio API: Posts (role: admin, editor) ----------
app.get('/api/admin/posts', requirePermission('posts'), async (_req, res) => {
  const [rows] = await pool.query('SELECT * FROM posts ORDER BY created_at DESC, id DESC');
  res.json({ posts: rows });
});

app.post('/api/admin/posts', requirePermission('posts'), async (req, res) => {
  const {
    slug, title_ru, title_en = '', summary_ru = '', summary_en = '',
    content_ru, content_en = '', tag = 'announcement', version = '',
    cover_image = '', published = true
  } = req.body || {};

  if (!String(title_ru || '').trim() || !String(content_ru || '').trim()) {
    return res.status(400).json({ error: 'Заголовок и текст новости (RU) обязательны' });
  }

  let finalSlug = slugify(slug || title_ru);
  const [clashes] = await pool.query('SELECT id FROM posts WHERE slug = ? LIMIT 1', [finalSlug]);
  if (clashes.length > 0) {
    finalSlug = `${finalSlug}-${Date.now().toString(36).slice(-4)}`;
  }

  const allowedTags = new Set(['announcement', 'patch', 'mechanics', 'art']);
  const finalTag = allowedTags.has(tag) ? tag : 'announcement';

  const [info] = await pool.query(
    `
      INSERT INTO posts (
        slug, title_ru, title_en, summary_ru, summary_en,
        content_ru, content_en, tag, version, cover_image, published, author_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      finalSlug, String(title_ru).trim(), String(title_en || '').trim(),
      String(summary_ru || '').trim(), String(summary_en || '').trim(),
      String(content_ru).trim(), String(content_en || '').trim(),
      finalTag, String(version || '').trim(), String(cover_image || '').trim(),
      published ? 1 : 0, req.admin.displayName
    ]
  );

  await logAuditEvent({
    eventType: 'post.create',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `post:${finalSlug}`,
    details: String(title_ru).trim()
  });

  const [created] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [Number(info.insertId)]);
  res.status(201).json({ post: created[0] });
});

app.put('/api/admin/posts/:id', requirePermission('posts'), async (req, res) => {
  const id = Number(req.params.id);
  const [existingRows] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [id]);
  const existing = existingRows[0];
  if (!existing) {
    return res.status(404).json({ error: 'Запись не найдена' });
  }

  const {
    slug, title_ru, title_en, summary_ru, summary_en,
    content_ru, content_en, tag, version, cover_image, published
  } = req.body || {};

  const allowedTags = new Set(['announcement', 'patch', 'mechanics', 'art']);
  const finalTag = allowedTags.has(tag) ? tag : existing.tag;
  let finalSlug = slug ? slugify(slug) : existing.slug;
  if (finalSlug !== existing.slug) {
    const [clashes] = await pool.query('SELECT id FROM posts WHERE slug = ? AND id != ? LIMIT 1', [finalSlug, id]);
    if (clashes.length > 0) {
      finalSlug = `${finalSlug}-${Date.now().toString(36).slice(-4)}`;
    }
  }

  await pool.query(
    `
      UPDATE posts SET
        slug = ?, title_ru = ?, title_en = ?, summary_ru = ?, summary_en = ?,
        content_ru = ?, content_en = ?, tag = ?, version = ?, cover_image = ?,
        published = ?, updated_at = NOW()
      WHERE id = ?
    `,
    [
      finalSlug, String(title_ru ?? existing.title_ru).trim(), String(title_en ?? existing.title_en).trim(),
      String(summary_ru ?? existing.summary_ru).trim(), String(summary_en ?? existing.summary_en).trim(),
      String(content_ru ?? existing.content_ru).trim(), String(content_en ?? existing.content_en).trim(),
      finalTag, String(version ?? existing.version).trim(), String(cover_image ?? existing.cover_image).trim(),
      published !== undefined ? (published ? 1 : 0) : existing.published, id
    ]
  );

  await logAuditEvent({
    eventType: 'post.update',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `post:${finalSlug}`,
    details: `Обновлена запись #${id}`
  });

  const [updated] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [id]);
  res.json({ post: updated[0] });
});

app.delete('/api/admin/posts/:id', requirePermission('posts'), async (req, res) => {
  const id = Number(req.params.id);
  const [info] = await pool.query('DELETE FROM posts WHERE id = ?', [id]);
  if (info.affectedRows === 0) {
    return res.status(404).json({ error: 'Запись не найдена' });
  }
  await logAuditEvent({
    eventType: 'post.delete',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `post:#${id}`,
    details: 'Удалена новость'
  });
  res.json({ ok: true });
});

app.post('/api/admin/upload-image', requirePermission('posts'), (req, res) => {
  imageUpload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Файл не выбран' });
    res.json({ url: `/uploads/${req.file.filename}` });
  });
});

// ---------- Admin Studio API: Demo Upload (role: admin) ----------
app.post('/api/admin/upload-demo', requirePermission('demo'), (req, res) => {
  zipUpload.single('demoZip')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Выберите .zip архив с экспортом Godot' });

    const zipPath = req.file.path;
    try {
      const zip = new AdmZip(zipPath);
      const entries = zip.getEntries().filter((e) => !e.isDirectory);
      if (entries.length === 0) throw new Error('Архив пустой');

      const normalizedNames = entries.map((e) => e.entryName.replace(/\\/g, '/').replace(/^\/+/, ''));
      const firstSegments = new Set(normalizedNames.map((n) => (n.includes('/') ? n.split('/')[0] : '')));
      let stripPrefix = '';
      if (firstSegments.size === 1) {
        const onlySeg = [...firstSegments][0];
        if (onlySeg) stripPrefix = `${onlySeg}/`;
      }

      const relPaths = normalizedNames.map((n) =>
        stripPrefix && n.startsWith(stripPrefix) ? n.slice(stripPrefix.length) : n
      );

      if (!relPaths.some((p) => p.toLowerCase() === 'index.html')) {
        throw new Error('В архиве не найден файл index.html. При экспорте из Godot назовите главный HTML-файл index.html!');
      }

      for (const existing of fs.readdirSync(GAME_DIR)) {
        if (existing === '.gitkeep') continue;
        fs.rmSync(path.join(GAME_DIR, existing), { recursive: true, force: true });
      }

      let skippedUnsafe = 0;
      for (let i = 0; i < entries.length; i += 1) {
        const rel = relPaths[i];
        if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
          skippedUnsafe += 1;
          continue;
        }
        const cleanRel = rel.toLowerCase() === 'index.html' ? 'index.html' : rel;
        const targetPath = path.resolve(GAME_DIR, cleanRel);
        if (!targetPath.startsWith(path.resolve(GAME_DIR) + path.sep)) {
          skippedUnsafe += 1;
          continue;
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, entries[i].getData());
      }

      await logAuditEvent({
        eventType: 'demo.upload',
        severity: skippedUnsafe > 0 ? 'warning' : 'info',
        actorUsername: req.admin.username,
        actorRole: req.admin.role,
        ipAddress: getClientIp(req),
        target: 'public/game/',
        details: `Загружен архив ${req.file.originalname}, отфильтровано небезопасных путей: ${skippedUnsafe}`
      });

      res.json({ ok: true, status: getDemoStatus() });
    } catch (extractErr) {
      res.status(400).json({ error: extractErr.message });
    } finally {
      try {
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      } catch {
        // ignore cleanup error
      }
    }
  });
});

app.delete('/api/admin/demo', requirePermission('demo'), async (req, res) => {
  for (const existing of fs.readdirSync(GAME_DIR)) {
    if (existing === '.gitkeep') continue;
    fs.rmSync(path.join(GAME_DIR, existing), { recursive: true, force: true });
  }
  await logAuditEvent({
    eventType: 'demo.delete',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'public/game/',
    details: 'Удалена веб-сборка Godot'
  });
  res.json({ ok: true, status: getDemoStatus() });
});

// ---------- Admin Studio API: RBAC Users & Invites (ПО 3 / ПК 2.3) ----------
app.get('/api/admin/users', requirePermission('users'), async (_req, res) => {
  const [rows] = await pool.query(
    `
      SELECT id, username, display_name, role, is_active, failed_login_attempts,
             locked_until, last_login_at, last_login_ip, created_at
      FROM admins
      ORDER BY id ASC
    `
  );
  res.json({ users: rows, roles: ROLE_LABELS });
});

app.put('/api/admin/users/:id', requirePermission('users'), async (req, res) => {
  const targetId = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM admins WHERE id = ? LIMIT 1', [targetId]);
  const target = rows[0];
  if (!target) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }

  const { role, is_active, unlock } = req.body || {};
  const newRole = role && VALID_ROLES.has(role) ? role : target.role;
  const newActive = is_active !== undefined ? (is_active ? 1 : 0) : target.is_active;

  if (targetId === req.admin.id && (newRole !== 'admin' || !newActive)) {
    return res.status(400).json({ error: 'Нельзя понизить или отключить собственную учётную запись администратора' });
  }

  if (unlock) {
    await pool.query(
      'UPDATE admins SET role = ?, is_active = ?, failed_login_attempts = 0, locked_until = NULL WHERE id = ?',
      [newRole, newActive, targetId]
    );
  } else {
    await pool.query('UPDATE admins SET role = ?, is_active = ? WHERE id = ?', [newRole, newActive, targetId]);
  }

  if (!newActive) {
    await pool.query('DELETE FROM sessions WHERE admin_id = ?', [targetId]);
  }

  await logAuditEvent({
    eventType: 'auth.role.change',
    severity: newRole !== target.role || !newActive ? 'warning' : 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `user:${target.username}`,
    details: `role: ${target.role} -> ${newRole}, active: ${target.is_active} -> ${newActive}${unlock ? ', разблокирован' : ''}`
  });

  const [updated] = await pool.query(
    'SELECT id, username, display_name, role, is_active, failed_login_attempts, locked_until, last_login_at, last_login_ip, created_at FROM admins WHERE id = ? LIMIT 1',
    [targetId]
  );
  res.json({ user: updated[0] });
});

app.get('/api/admin/invites', requirePermission('invites'), async (_req, res) => {
  const [invites] = await pool.query(
    `
      SELECT i.code, i.assigned_role, i.expires_at, i.used_at, i.created_at, u.username AS used_by_username
      FROM invite_codes i
      LEFT JOIN admins u ON u.id = i.used_by
      ORDER BY i.created_at DESC
      LIMIT 25
    `
  );
  const [lockRows] = await pool.query(
    'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
    ['lock_master_registration']
  );
  res.json({
    invites,
    masterKeyLocked: lockRows[0]?.setting_value === '1'
  });
});

app.post('/api/admin/invites', requirePermission('invites'), async (req, res) => {
  const rawRole = String(req.body?.assignedRole || 'editor').trim();
  const assignedRole = VALID_ROLES.has(rawRole) ? rawRole : 'editor';
  const code = `JG-INV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  await pool.query(
    'INSERT INTO invite_codes (code, created_by, assigned_role, expires_at) VALUES (?, ?, ?, ?)',
    [code, req.admin.id, assignedRole, expiresAt]
  );
  await logAuditEvent({
    eventType: 'auth.invite.create',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: code,
    details: `Создан инвайт-код с ролью ${assignedRole}`
  });
  res.status(201).json({ code, assignedRole, expiresAt });
});

app.post('/api/admin/settings/lock-master', requirePermission('invites'), async (req, res) => {
  const locked = req.body?.locked ? '1' : '0';
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    ['lock_master_registration', locked]
  );
  await logAuditEvent({
    eventType: 'security.master_lock',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'lock_master_registration',
    details: locked === '1' ? 'Регистрация по мастер-ключу заблокирована' : 'Регистрация по мастер-ключу разрешена'
  });
  res.json({ ok: true, masterKeyLocked: locked === '1' });
});

app.post('/api/admin/password', requireAdmin, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) {
    return res.status(400).json({ error: 'Новый пароль должен быть не короче 8 символов' });
  }
  const [rows] = await pool.query('SELECT password_hash FROM admins WHERE id = ? LIMIT 1', [req.admin.id]);
  const row = rows[0];
  if (!row || !verifyPassword(String(currentPassword || ''), row.password_hash)) {
    return res.status(400).json({ error: 'Текущий пароль указан неверно' });
  }
  await pool.query('UPDATE admins SET password_hash = ? WHERE id = ?', [
    hashPassword(String(newPassword)),
    req.admin.id
  ]);
  await logAuditEvent({
    eventType: 'auth.password.change',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `user:${req.admin.username}`,
    details: 'Смена пароля администратора'
  });
  res.json({ ok: true });
});

// ---------- Admin Studio API: Backups & Restore (ПО 2 / ПК 2.2) ----------
app.get('/api/admin/backups', requirePermission('backups'), async (_req, res) => {
  const [rows] = await pool.query('SELECT * FROM backups ORDER BY created_at DESC, id DESC');
  res.json({ backups: rows });
});

app.post('/api/admin/backups', requirePermission('backups'), async (req, res) => {
  try {
    const backup = await createBackup({ backupType: 'manual', createdBy: req.admin.username });
    await logAuditEvent({
      eventType: 'backup.create',
      severity: 'info',
      actorUsername: req.admin.username,
      actorRole: req.admin.role,
      ipAddress: getClientIp(req),
      target: backup.filename,
      details: `Размер ${backup.size_bytes} байт, SHA-256: ${backup.sha256.slice(0, 16)}...`
    });
    res.status(201).json({ backup });
  } catch (err) {
    res.status(500).json({ error: `Ошибка создания резервной копии: ${err.message}` });
  }
});

app.post('/api/admin/backups/:id/verify', requirePermission('backups'), async (req, res) => {
  try {
    const result = await verifyBackup(Number(req.params.id));
    await logAuditEvent({
      eventType: 'backup.verify',
      severity: result.ok ? 'info' : 'critical',
      actorUsername: req.admin.username,
      actorRole: req.admin.role,
      ipAddress: getClientIp(req),
      target: `backup:#${req.params.id}`,
      details: result.ok ? `Контрольная сумма SHA-256 подтверждена (${result.sha256.slice(0, 16)}...)` : result.reason
    });
    res.json(result);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.post('/api/admin/backups/:id/restore', requirePermission('backups'), async (req, res) => {
  try {
    const result = await restoreBackup(Number(req.params.id), req.admin.username);
    await logAuditEvent({
      eventType: 'backup.restore',
      severity: 'warning',
      actorUsername: req.admin.username,
      actorRole: req.admin.role,
      ipAddress: getClientIp(req),
      target: result.restoredFrom,
      details: `Восстановлены таблицы: ${result.restoredTables.join(', ')}. Страховочный снимок: ${result.preRestoreBackup}`
    });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/backups/:id/download', requirePermission('backups'), async (req, res) => {
  const [rows] = await pool.query('SELECT filename FROM backups WHERE id = ? LIMIT 1', [Number(req.params.id)]);
  if (rows.length === 0) return res.status(404).json({ error: 'Резервная копия не найдена' });
  try {
    const filePath = resolveBackupPath(rows[0].filename);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Файл не найден на диске' });
    res.download(filePath, rows[0].filename);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/backups/:id', requirePermission('backups'), async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT filename FROM backups WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) return res.status(404).json({ error: 'Резервная копия не найдена' });
  try {
    const filePath = resolveBackupPath(rows[0].filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    await pool.query('DELETE FROM backups WHERE id = ?', [id]);
    await logAuditEvent({
      eventType: 'backup.delete',
      severity: 'warning',
      actorUsername: req.admin.username,
      actorRole: req.admin.role,
      ipAddress: getClientIp(req),
      target: rows[0].filename,
      details: 'Удалена резервная копия'
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Admin Studio API: Monitoring & Security (ПО 1, 4, 5 / ПК 2.1, 2.4) ----------
app.get('/api/admin/monitoring/overview', requirePermission('monitoring'), async (_req, res) => {
  const infra = await getInfrastructureSummary(getDemoStatus());
  const integrity = checkIntegrity();

  const [evTotal] = await pool.query('SELECT COUNT(*) AS cnt FROM audit_logs');
  const [evCritical] = await pool.query("SELECT COUNT(*) AS cnt FROM audit_logs WHERE severity = 'critical' AND resolved = 0");
  const [evFail24] = await pool.query(
    "SELECT COUNT(*) AS cnt FROM audit_logs WHERE event_type IN ('auth.login.fail','auth.account.locked','auth.rate_limit') AND created_at >= NOW() - INTERVAL 1 DAY"
  );
  const [tktOpen] = await pool.query("SELECT COUNT(*) AS cnt FROM support_tickets WHERE status IN ('new','in_progress','waiting_user')");

  res.json({
    infra,
    integrity,
    metrics: {
      totalEvents: Number(evTotal[0]?.cnt || 0),
      openCriticalAlerts: Number(evCritical[0]?.cnt || 0),
      failedAuth24h: Number(evFail24[0]?.cnt || 0),
      openTickets: Number(tktOpen[0]?.cnt || 0)
    }
  });
});

app.get('/api/admin/monitoring/logs', requirePermission('monitoring'), async (req, res) => {
  const severity = String(req.query.severity || '').trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 200);
  let rows;
  if (severity && ['info', 'warning', 'critical'].includes(severity)) {
    [rows] = await pool.query(
      `SELECT * FROM audit_logs WHERE severity = ? ORDER BY id DESC LIMIT ${limit}`,
      [severity]
    );
  } else {
    [rows] = await pool.query(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ${limit}`);
  }
  res.json({ logs: rows });
});

app.get('/api/admin/monitoring/logs/export', requirePermission('monitoring'), async (_req, res) => {
  const [rows] = await pool.query('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 500');
  res.setHeader('Content-Disposition', 'attachment; filename="jackpot-grid-audit-logs.json"');
  res.json({ exportedAt: new Date().toISOString(), database: DB_CONFIG.database, count: rows.length, logs: rows });
});

app.post('/api/admin/monitoring/logs/:id/resolve', requirePermission('security'), async (req, res) => {
  const id = Number(req.params.id);
  await pool.query('UPDATE audit_logs SET resolved = 1 WHERE id = ?', [id]);
  res.json({ ok: true });
});

app.post('/api/admin/security/integrity/baseline', requirePermission('security'), async (req, res) => {
  const manifest = createIntegrityBaseline(req.admin.username);
  await logAuditEvent({
    eventType: 'security.integrity_baseline',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'data/integrity_manifest.json',
    details: `Обновлён эталон целостности (${manifest.fileCount} файлов)`
  });
  res.json({ ok: true, manifest: { createdAt: manifest.createdAt, fileCount: manifest.fileCount } });
});

app.post('/api/admin/security/integrity/check', requirePermission('monitoring'), async (req, res) => {
  const result = checkIntegrity();
  await logAuditEvent({
    eventType: 'security.integrity_check',
    severity: result.status === 'ok' || result.status === 'initialized' ? 'info' : 'critical',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'integrity_manifest',
    details: `Статус: ${result.status}, проверено: ${result.totalChecked}, изменено: ${result.modified.length}, удалено: ${result.missing.length}, добавлено: ${result.added.length}`
  });
  res.json(result);
});

app.post('/api/admin/security/rotate-master-key', requirePermission('security'), async (req, res) => {
  const newKey = await rotateMasterSetupKey();
  await logAuditEvent({
    eventType: 'security.secret_rotated',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'admin_setup_key',
    details: 'Выполнена ротация мастер-ключа регистрации (записан в data/vault_secrets.txt)'
  });
  res.json({ ok: true, keyPreview: `${newKey.slice(0, 11)}...` });
});

app.post('/api/admin/security/rotate-session-secret', requirePermission('security'), async (req, res) => {
  await rotateSessionSecret();
  await logAuditEvent({
    eventType: 'security.secret_rotated',
    severity: 'critical',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'session_secret',
    details: 'Выполнена ротация session_secret, все старые сессии сброшены'
  });
  // Issue fresh session cookie for the admin performing rotation
  const session = await createSession(req.admin.id);
  setSessionCookie(res, session.signedCookie);
  res.json({ ok: true });
});

app.post('/api/admin/security/clean-sessions', requirePermission('security'), async (req, res) => {
  const removed = await cleanExpiredSessions();
  await logAuditEvent({
    eventType: 'security.clean_sessions',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: 'sessions',
    details: `Удалено истёкших сессий: ${removed}`
  });
  res.json({ ok: true, removed });
});

// ---------- Admin Studio API: Support Tickets & KB (ПО 6 / ПК 2.5) ----------
app.get('/api/admin/support/tickets', requirePermission('support'), async (req, res) => {
  const status = String(req.query.status || '').trim();
  const [rows] = status && status !== 'all'
    ? await pool.query('SELECT * FROM support_tickets WHERE status = ? ORDER BY FIELD(priority, "critical","high","normal","low"), created_at DESC', [status])
    : await pool.query('SELECT * FROM support_tickets ORDER BY FIELD(status, "new","in_progress","waiting_user","resolved","closed"), FIELD(priority, "critical","high","normal","low"), created_at DESC');
  res.json({ tickets: rows });
});

app.put('/api/admin/support/tickets/:id', requirePermission('support'), async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM support_tickets WHERE id = ? LIMIT 1', [id]);
  const existing = rows[0];
  if (!existing) return res.status(404).json({ error: 'Тикет не найден' });

  const allowedStatuses = new Set(['new', 'in_progress', 'waiting_user', 'resolved', 'closed']);
  const allowedPriorities = new Set(['low', 'normal', 'high', 'critical']);
  const { status, priority, public_reply, internal_note, assigned_to } = req.body || {};

  const finalStatus = status && allowedStatuses.has(status) ? status : existing.status;
  const finalPriority = priority && allowedPriorities.has(priority) ? priority : existing.priority;
  const finalAssigned = assigned_to !== undefined ? (String(assigned_to).trim() || null) : (existing.assigned_to || req.admin.username);
  const markResolved = (finalStatus === 'resolved' || finalStatus === 'closed') && !existing.resolved_at;

  await pool.query(
    `
      UPDATE support_tickets SET
        status = ?, priority = ?, assigned_to = ?,
        public_reply = ?, internal_note = ?,
        resolved_at = ${markResolved ? 'NOW()' : 'resolved_at'},
        updated_at = NOW()
      WHERE id = ?
    `,
    [
      finalStatus,
      finalPriority,
      finalAssigned,
      public_reply !== undefined ? String(public_reply).trim() : existing.public_reply,
      internal_note !== undefined ? String(internal_note).trim() : existing.internal_note,
      id
    ]
  );

  await logAuditEvent({
    eventType: 'support.ticket.update',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: existing.ticket_code,
    details: `Статус: ${existing.status} -> ${finalStatus}, приоритет: ${finalPriority}`
  });

  const [updated] = await pool.query('SELECT * FROM support_tickets WHERE id = ? LIMIT 1', [id]);
  res.json({ ticket: updated[0] });
});

app.post('/api/admin/support/tickets/:id/to-kb', requirePermission('kb'), async (req, res) => {
  if (req.admin.role === 'viewer') {
    return res.status(403).json({ error: 'Роль viewer имеет доступ к Базе знаний только для чтения' });
  }
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM support_tickets WHERE id = ? LIMIT 1', [id]);
  const t = rows[0];
  if (!t) return res.status(404).json({ error: 'Тикет не найден' });
  if (!String(t.public_reply || '').trim()) {
    return res.status(400).json({ error: 'Сначала заполните публичный ответ для переноса в Базу знаний' });
  }

  const catMap = { launch: 'launch', access: 'account', bug: 'technical', other: 'technical' };
  const kbCat = catMap[t.category] || 'technical';
  let slug = `kb-${slugify(t.subject)}`;
  const [clashes] = await pool.query('SELECT id FROM kb_articles WHERE slug = ? LIMIT 1', [slug]);
  if (clashes.length > 0) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;

  const content = `## Вопрос / инцидент (${t.ticket_code})\n\n${t.description}\n\n## Решение службы техподдержки\n\n${t.public_reply}`;
  const [info] = await pool.query(
    'INSERT INTO kb_articles (slug, category, title, content_ru, published, source_ticket_code) VALUES (?, ?, ?, ?, 1, ?)',
    [slug, kbCat, t.subject, content, t.ticket_code]
  );

  await logAuditEvent({
    eventType: 'kb.from_ticket',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: slug,
    details: `Создана статья БЗ из обращения ${t.ticket_code}`
  });

  const [created] = await pool.query('SELECT * FROM kb_articles WHERE id = ? LIMIT 1', [Number(info.insertId)]);
  res.status(201).json({ article: created[0] });
});

app.get('/api/admin/kb', requirePermission('kb'), async (req, res) => {
  const category = String(req.query.category || '').trim();
  const q = String(req.query.q || '').trim();
  const clauses = [];
  const params = [];
  if (category && category !== 'all') {
    clauses.push('category = ?');
    params.push(category);
  }
  if (q) {
    clauses.push('(title LIKE ? OR content_ru LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [rows] = await pool.query(
    `SELECT * FROM kb_articles ${whereSql} ORDER BY updated_at DESC, id DESC`,
    params
  );
  res.json({ articles: rows });
});

app.get('/api/admin/kb/:id', requirePermission('kb'), async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM kb_articles WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) {
    return res.status(404).json({ error: 'Статья не найдена' });
  }
  await pool.query('UPDATE kb_articles SET views_count = views_count + 1 WHERE id = ?', [id]);
  rows[0].views_count = Number(rows[0].views_count || 0) + 1;
  res.json({ article: rows[0] });
});

app.post('/api/admin/kb', requirePermission('kb'), async (req, res) => {
  if (req.admin.role === 'viewer') {
    return res.status(403).json({ error: 'Роль viewer имеет доступ к Базе знаний только для чтения' });
  }
  const { title, category, content_ru, published = true } = req.body || {};
  if (!String(title || '').trim() || !String(content_ru || '').trim()) {
    return res.status(400).json({ error: 'Заголовок и текст статьи обязательны' });
  }
  const allowedCats = new Set(['launch', 'account', 'technical', 'admin']);
  const finalCat = allowedCats.has(category) ? category : 'technical';
  let slug = `kb-${slugify(title)}`;
  const [clashes] = await pool.query('SELECT id FROM kb_articles WHERE slug = ? LIMIT 1', [slug]);
  if (clashes.length > 0) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;

  const [info] = await pool.query(
    'INSERT INTO kb_articles (slug, category, title, content_ru, published) VALUES (?, ?, ?, ?, ?)',
    [slug, finalCat, String(title).trim(), String(content_ru).trim(), published ? 1 : 0]
  );

  await logAuditEvent({
    eventType: 'kb.save',
    severity: 'info',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: slug,
    details: `Создана статья БЗ: ${String(title).trim()}`
  });

  const [created] = await pool.query('SELECT * FROM kb_articles WHERE id = ? LIMIT 1', [Number(info.insertId)]);
  res.status(201).json({ article: created[0] });
});

app.delete('/api/admin/kb/:id', requirePermission('kb'), async (req, res) => {
  if (req.admin.role === 'viewer') {
    return res.status(403).json({ error: 'Роль viewer имеет доступ к Базе знаний только для чтения' });
  }
  const id = Number(req.params.id);
  const [info] = await pool.query('DELETE FROM kb_articles WHERE id = ?', [id]);
  if (info.affectedRows === 0) return res.status(404).json({ error: 'Статья не найдена' });
  await logAuditEvent({
    eventType: 'kb.delete',
    severity: 'warning',
    actorUsername: req.admin.username,
    actorRole: req.admin.role,
    ipAddress: getClientIp(req),
    target: `kb:#${id}`,
    details: 'Удалена статья Базы знаний'
  });
  res.json({ ok: true });
});

// Fallback 404 for unknown routes
app.use((_req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

async function startServer() {
  await initDatabase();
  await initSecrets();
  checkIntegrity();

  app.listen(PORT, async () => {
    const [rows] = await pool.query('SELECT COUNT(*) AS cnt FROM admins');
    const adminCount = Number(rows[0]?.cnt || 0);
    await logAuditEvent({
      eventType: 'system.startup',
      severity: 'info',
      actorUsername: 'system',
      target: `localhost:${PORT}`,
      details: `Сервер запущен, БД ${DB_CONFIG.database}`
    });
    console.log('==========================================================');
    console.log(`  JACKPOT GRID — Сервер запущен: http://localhost:${PORT}`);
    console.log(`  Техподдержка: http://localhost:${PORT}/support`);
    console.log(`  База данных MySQL: ${DB_CONFIG.host}:${DB_CONFIG.port}/${DB_CONFIG.database}`);
    console.log(`  Админ-панель: http://localhost:${PORT}/admin/login`);
    if (adminCount === 0) {
      console.log(`  Ключ регистрации (data/vault_secrets.txt): ${SECRETS.setupKey}`);
    } else {
      console.log(`  Зарегистрировано администраторов: ${adminCount}`);
    }
    console.log('==========================================================');
  });
}

startServer().catch((err) => {
  console.error('Ошибка запуска сервера:', err);
  process.exit(1);
});
