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
  initSecrets,
  hashPassword,
  verifyPassword,
  createSession,
  getAdminFromRequest,
  deleteSessionFromRequest,
  safeCompareStrings,
  checkRateLimit,
  requireAdmin
} = require('./auth');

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
    admin: admin ? { id: admin.id, username: admin.username, displayName: admin.displayName } : null,
    adminCount,
    masterKeyLocked
  });
});

app.post(['/api/admin/register', '/api/vault/register'], async (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip, 'admin_register', 10, 15 * 60 * 1000);
  if (!rl.allowed) {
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
  const matchesMasterKey = safeCompareStrings(cleanKey, SECRETS.setupKey);

  if (matchesMasterKey) {
    if (adminCount > 0 && masterKeyLocked) {
      return res.status(403).json({
        error: 'Регистрация по мастер-ключу заблокирована. Используйте одноразовый инвайт-код от действующего администратора.'
      });
    }
  } else {
    const [invRows] = await pool.query(
      'SELECT code, expires_at, used_at FROM invite_codes WHERE code = ? LIMIT 1',
      [cleanKey]
    );
    const invite = invRows[0];
    if (!invite || invite.used_at || new Date(invite.expires_at).getTime() < Date.now()) {
      return res.status(403).json({ error: 'Недействительный или просроченный ключ регистрации' });
    }
    usedInviteCode = invite.code;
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
    'INSERT INTO admins (username, display_name, password_hash) VALUES (?, ?, ?)',
    [cleanUser, cleanDisplay || cleanUser, passwordHash]
  );

  const newAdminId = Number(result.insertId);
  if (usedInviteCode) {
    await pool.query(
      'UPDATE invite_codes SET used_by = ?, used_at = NOW() WHERE code = ?',
      [newAdminId, usedInviteCode]
    );
  }

  const session = await createSession(newAdminId);
  setSessionCookie(res, session.signedCookie);

  res.status(201).json({
    ok: true,
    redirect: '/admin',
    admin: { id: newAdminId, username: cleanUser, displayName: cleanDisplay }
  });
});

app.post(['/api/admin/login', '/api/vault/login'], async (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(ip, 'admin_login', 12, 15 * 60 * 1000);
  if (!rl.allowed) {
    return res.status(429).json({ error: `Слишком много попыток входа. Подождите ${rl.retryAfterSec} сек.` });
  }

  const { username, password } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');

  const [rows] = await pool.query(
    'SELECT id, username, display_name, password_hash FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1',
    [cleanUser]
  );
  const row = rows[0];
  if (!row || !verifyPassword(cleanPass, row.password_hash)) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }

  const session = await createSession(row.id);
  setSessionCookie(res, session.signedCookie);

  res.json({
    ok: true,
    redirect: '/admin',
    admin: { id: row.id, username: row.username, displayName: row.display_name }
  });
});

app.post(['/api/admin/logout', '/api/vault/logout'], async (req, res) => {
  await deleteSessionFromRequest(req);
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

// ---------- Admin Studio API (Protected) ----------
app.get('/api/admin/posts', requireAdmin, async (_req, res) => {
  const [rows] = await pool.query('SELECT * FROM posts ORDER BY created_at DESC, id DESC');
  res.json({ posts: rows });
});

app.post('/api/admin/posts', requireAdmin, async (req, res) => {
  const {
    slug,
    title_ru,
    title_en = '',
    summary_ru = '',
    summary_en = '',
    content_ru,
    content_en = '',
    tag = 'announcement',
    version = '',
    cover_image = '',
    published = true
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
      finalSlug,
      String(title_ru).trim(),
      String(title_en || '').trim(),
      String(summary_ru || '').trim(),
      String(summary_en || '').trim(),
      String(content_ru).trim(),
      String(content_en || '').trim(),
      finalTag,
      String(version || '').trim(),
      String(cover_image || '').trim(),
      published ? 1 : 0,
      req.admin.displayName
    ]
  );

  const [created] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [Number(info.insertId)]);
  res.status(201).json({ post: created[0] });
});

app.put('/api/admin/posts/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const [existingRows] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [id]);
  const existing = existingRows[0];
  if (!existing) {
    return res.status(404).json({ error: 'Запись не найдена' });
  }

  const {
    slug,
    title_ru,
    title_en,
    summary_ru,
    summary_en,
    content_ru,
    content_en,
    tag,
    version,
    cover_image,
    published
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
        slug = ?,
        title_ru = ?,
        title_en = ?,
        summary_ru = ?,
        summary_en = ?,
        content_ru = ?,
        content_en = ?,
        tag = ?,
        version = ?,
        cover_image = ?,
        published = ?,
        updated_at = NOW()
      WHERE id = ?
    `,
    [
      finalSlug,
      String(title_ru ?? existing.title_ru).trim(),
      String(title_en ?? existing.title_en).trim(),
      String(summary_ru ?? existing.summary_ru).trim(),
      String(summary_en ?? existing.summary_en).trim(),
      String(content_ru ?? existing.content_ru).trim(),
      String(content_en ?? existing.content_en).trim(),
      finalTag,
      String(version ?? existing.version).trim(),
      String(cover_image ?? existing.cover_image).trim(),
      published !== undefined ? (published ? 1 : 0) : existing.published,
      id
    ]
  );

  const [updated] = await pool.query('SELECT * FROM posts WHERE id = ? LIMIT 1', [id]);
  res.json({ post: updated[0] });
});

app.delete('/api/admin/posts/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const [info] = await pool.query('DELETE FROM posts WHERE id = ?', [id]);
  if (info.affectedRows === 0) {
    return res.status(404).json({ error: 'Запись не найдена' });
  }
  res.json({ ok: true });
});

app.post('/api/admin/upload-image', requireAdmin, (req, res) => {
  imageUpload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Файл не выбран' });
    }
    res.json({ url: `/uploads/${req.file.filename}` });
  });
});

app.post('/api/admin/upload-demo', requireAdmin, (req, res) => {
  zipUpload.single('demoZip')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Выберите .zip архив с экспортом Godot' });
    }

    const zipPath = req.file.path;
    try {
      const zip = new AdmZip(zipPath);
      const entries = zip.getEntries().filter((e) => !e.isDirectory);
      if (entries.length === 0) {
        throw new Error('Архив пустой');
      }

      // Normalize entry paths and detect single top-level wrapper directory
      const normalizedNames = entries.map((e) => e.entryName.replace(/\\/g, '/').replace(/^\/+/, ''));
      const firstSegments = new Set(
        normalizedNames.map((n) => (n.includes('/') ? n.split('/')[0] : ''))
      );

      let stripPrefix = '';
      if (firstSegments.size === 1) {
        const onlySeg = [...firstSegments][0];
        if (onlySeg) {
          stripPrefix = `${onlySeg}/`;
        }
      }

      const relPaths = normalizedNames.map((n) =>
        stripPrefix && n.startsWith(stripPrefix) ? n.slice(stripPrefix.length) : n
      );

      const hasIndexHtml = relPaths.some((p) => p.toLowerCase() === 'index.html');
      if (!hasIndexHtml) {
        throw new Error(
          'В архиве не найден файл index.html. При экспорте из Godot назовите главный HTML-файл index.html!'
        );
      }

      // Clear existing files in public/game (except .gitkeep)
      for (const existing of fs.readdirSync(GAME_DIR)) {
        if (existing === '.gitkeep') continue;
        fs.rmSync(path.join(GAME_DIR, existing), { recursive: true, force: true });
      }

      // Safe extraction (Zip-Slip protection)
      for (let i = 0; i < entries.length; i += 1) {
        const rel = relPaths[i];
        if (!rel || rel.includes('..') || path.isAbsolute(rel)) continue;
        const cleanRel = rel.toLowerCase() === 'index.html' ? 'index.html' : rel;
        const targetPath = path.resolve(GAME_DIR, cleanRel);
        if (!targetPath.startsWith(path.resolve(GAME_DIR) + path.sep)) {
          continue;
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, entries[i].getData());
      }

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

app.delete('/api/admin/demo', requireAdmin, (_req, res) => {
  for (const existing of fs.readdirSync(GAME_DIR)) {
    if (existing === '.gitkeep') continue;
    fs.rmSync(path.join(GAME_DIR, existing), { recursive: true, force: true });
  }
  res.json({ ok: true, status: getDemoStatus() });
});

app.get('/api/admin/invites', requireAdmin, async (_req, res) => {
  const [invites] = await pool.query(
    `
      SELECT i.code, i.expires_at, i.used_at, i.created_at, u.username AS used_by_username
      FROM invite_codes i
      LEFT JOIN admins u ON u.id = i.used_by
      ORDER BY i.created_at DESC
      LIMIT 20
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

app.post('/api/admin/invites', requireAdmin, async (req, res) => {
  const code = `JG-INV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  await pool.query(
    'INSERT INTO invite_codes (code, created_by, expires_at) VALUES (?, ?, ?)',
    [code, req.admin.id, expiresAt]
  );
  res.status(201).json({ code, expiresAt });
});

app.post('/api/admin/settings/lock-master', requireAdmin, async (req, res) => {
  const locked = req.body?.locked ? '1' : '0';
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    ['lock_master_registration', locked]
  );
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
  res.json({ ok: true });
});

// Fallback 404 for unknown routes
app.use((_req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

async function startServer() {
  await initDatabase();
  await initSecrets();

  app.listen(PORT, async () => {
    const [rows] = await pool.query('SELECT COUNT(*) AS cnt FROM admins');
    const adminCount = Number(rows[0]?.cnt || 0);
    console.log('==========================================================');
    console.log(`  JACKPOT GRID — Сервер запущен: http://localhost:${PORT}`);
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
