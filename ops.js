const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pool, DB_CONFIG, DATA_DIR } = require('./db');

const ROOT_DIR = __dirname;
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const INTEGRITY_MANIFEST_PATH = path.join(DATA_DIR, 'integrity_manifest.json');

if (!fs.existsSync(BACKUPS_DIR)) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

const VALID_ROLES = new Set(['admin', 'editor', 'support', 'viewer']);

const ROLE_LABELS = {
  admin: 'Администратор',
  editor: 'Редактор',
  support: 'Техподдержка',
  viewer: 'Наблюдатель'
};

const ROLE_PERMISSIONS = {
  admin: ['posts', 'demo', 'users', 'invites', 'backups', 'security', 'support', 'kb', 'monitoring'],
  editor: ['posts', 'kb', 'monitoring'],
  support: ['support', 'kb', 'monitoring'],
  viewer: ['monitoring', 'kb']
};

function getPermissionsForRole(role) {
  return ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.viewer;
}

function hasPermission(role, permission) {
  return getPermissionsForRole(role).includes(permission);
}

const SLA_HOURS_BY_PRIORITY = {
  critical: 1,
  high: 4,
  normal: 24,
  low: 48
};

function getSlaHours(priority) {
  return SLA_HOURS_BY_PRIORITY[priority] || 24;
}

async function logAuditEvent({
  eventType,
  severity = 'info',
  actorUsername = null,
  actorRole = null,
  ipAddress = null,
  target = null,
  details = null
}) {
  try {
    const safeSeverity = ['info', 'warning', 'critical'].includes(severity) ? severity : 'info';
    await pool.query(
      `
        INSERT INTO audit_logs (event_type, severity, actor_username, actor_role, ip_address, target, details)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      [
        String(eventType || 'system.event').slice(0, 64),
        safeSeverity,
        actorUsername ? String(actorUsername).slice(0, 64) : null,
        actorRole ? String(actorRole).slice(0, 24) : null,
        ipAddress ? String(ipAddress).slice(0, 64) : null,
        target ? String(target).slice(0, 160) : null,
        details ? String(details).slice(0, 2000) : null
      ]
    );
  } catch {
    // Do not break application flow if audit log write fails
  }
}

function sha256Hex(bufferOrString) {
  return crypto.createHash('sha256').update(bufferOrString).digest('hex');
}

const BACKUP_TABLES = ['admins', 'invite_codes', 'posts', 'settings', 'kb_articles', 'support_tickets', 'audit_logs'];
const RESTORE_TABLES = ['posts', 'kb_articles', 'support_tickets', 'settings'];

function formatStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function createBackup({ backupType = 'manual', createdBy = 'system' } = {}) {
  const safeType = ['manual', 'pre_restore', 'scheduled'].includes(backupType) ? backupType : 'manual';
  const tablesData = {};
  const summary = {};

  for (const tbl of BACKUP_TABLES) {
    const [rows] = await pool.query(`SELECT * FROM \`${tbl}\``);
    tablesData[tbl] = rows;
    summary[tbl] = rows.length;
  }

  const payload = {
    format: 'jackpot-grid-mysql-snapshot-v1',
    database: DB_CONFIG.database,
    backupType: safeType,
    createdBy,
    createdAt: new Date().toISOString(),
    tableSummary: summary,
    tables: tablesData
  };

  const json = JSON.stringify(payload, null, 2);
  const hash = sha256Hex(Buffer.from(json, 'utf8'));
  const filename = `jg-backup-${safeType}-${formatStamp()}-${hash.slice(0, 6)}.json`;
  const filePath = path.join(BACKUPS_DIR, filename);

  fs.writeFileSync(filePath, json, 'utf8');
  const sizeBytes = fs.statSync(filePath).size;

  const [info] = await pool.query(
    `
      INSERT INTO backups (filename, backup_type, sha256, size_bytes, table_summary, created_by, last_verified_at, verify_status)
      VALUES (?, ?, ?, ?, ?, ?, NOW(), 'ok')
    `,
    [filename, safeType, hash, sizeBytes, JSON.stringify(summary), createdBy]
  );

  const [created] = await pool.query('SELECT * FROM backups WHERE id = ? LIMIT 1', [Number(info.insertId)]);
  return created[0];
}

function resolveBackupPath(filename) {
  const base = path.basename(String(filename || ''));
  const full = path.resolve(BACKUPS_DIR, base);
  if (!full.startsWith(path.resolve(BACKUPS_DIR) + path.sep)) {
    throw new Error('Недопустимый путь файла резервной копии');
  }
  return full;
}

async function verifyBackup(backupId) {
  const [rows] = await pool.query('SELECT * FROM backups WHERE id = ? LIMIT 1', [Number(backupId)]);
  const rec = rows[0];
  if (!rec) {
    throw new Error('Резервная копия не найдена');
  }

  const filePath = resolveBackupPath(rec.filename);
  if (!fs.existsSync(filePath)) {
    await pool.query("UPDATE backups SET last_verified_at = NOW(), verify_status = 'corrupted' WHERE id = ?", [rec.id]);
    return { ok: false, reason: 'Файл отсутствует на диске', backup: rec };
  }

  const buf = fs.readFileSync(filePath);
  const actualHash = sha256Hex(buf);
  if (actualHash !== rec.sha256) {
    await pool.query("UPDATE backups SET last_verified_at = NOW(), verify_status = 'corrupted' WHERE id = ?", [rec.id]);
    return {
      ok: false,
      reason: 'Контрольная сумма SHA-256 не совпадает',
      expectedSha256: rec.sha256,
      actualSha256: actualHash
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    await pool.query("UPDATE backups SET last_verified_at = NOW(), verify_status = 'corrupted' WHERE id = ?", [rec.id]);
    return { ok: false, reason: 'Ошибка разбора JSON' };
  }

  const hasTables = parsed && parsed.tables && RESTORE_TABLES.every((t) => Array.isArray(parsed.tables[t]));
  if (!hasTables) {
    await pool.query("UPDATE backups SET last_verified_at = NOW(), verify_status = 'corrupted' WHERE id = ?", [rec.id]);
    return { ok: false, reason: 'Отсутствуют обязательные таблицы в снимке' };
  }

  await pool.query("UPDATE backups SET last_verified_at = NOW(), verify_status = 'ok' WHERE id = ?", [rec.id]);
  const [updated] = await pool.query('SELECT * FROM backups WHERE id = ? LIMIT 1', [rec.id]);
  return {
    ok: true,
    sha256: actualHash,
    tableSummary: parsed.tableSummary || {},
    backup: updated[0]
  };
}

function buildInsertSql(tableName, rows) {
  if (!rows || rows.length === 0) return null;
  const cols = Object.keys(rows[0]);
  const colList = cols.map((c) => `\`${c}\``).join(', ');
  const placeholders = `(${cols.map(() => '?').join(', ')})`;
  const sql = `INSERT INTO \`${tableName}\` (${colList}) VALUES ${rows.map(() => placeholders).join(', ')}`;
  const values = [];
  for (const row of rows) {
    for (const col of cols) {
      values.push(row[col]);
    }
  }
  return { sql, values };
}

async function restoreBackup(backupId, createdBy = 'admin') {
  const verify = await verifyBackup(backupId);
  if (!verify.ok) {
    throw new Error(`Восстановление отклонено: ${verify.reason}`);
  }

  // Create automatic safety snapshot before destructive restore
  const preBackup = await createBackup({ backupType: 'pre_restore', createdBy });

  const filePath = resolveBackupPath(verify.backup.filename);
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const tbl of RESTORE_TABLES) {
      const rows = parsed.tables[tbl] || [];
      await conn.query(`DELETE FROM \`${tbl}\``);
      const insertSpec = buildInsertSql(tbl, rows);
      if (insertSpec) {
        await conn.query(insertSpec.sql, insertSpec.values);
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  return {
    restoredFrom: verify.backup.filename,
    preRestoreBackup: preBackup.filename,
    restoredTables: RESTORE_TABLES,
    tableSummary: Object.fromEntries(RESTORE_TABLES.map((t) => [t, (parsed.tables[t] || []).length]))
  };
}

function listCriticalFiles() {
  const files = ['server.js', 'db.js', 'auth.js', 'ops.js', 'package.json'];
  const scanDirs = ['public', 'public/css', 'public/js', 'private_views'];
  for (const relDir of scanDirs) {
    const absDir = path.join(ROOT_DIR, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (/\.(html|css|js)$/i.test(entry.name)) {
        files.push(path.posix.join(relDir.replace(/\\/g, '/'), entry.name));
      }
    }
  }
  return [...new Set(files)].sort();
}

function buildIntegritySnapshot() {
  const entries = {};
  for (const rel of listCriticalFiles()) {
    const full = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(full)) continue;
    const buf = fs.readFileSync(full);
    entries[rel] = {
      sha256: sha256Hex(buf),
      size: buf.length
    };
  }
  return entries;
}

function createIntegrityBaseline(createdBy = 'system') {
  const files = buildIntegritySnapshot();
  const manifest = {
    createdAt: new Date().toISOString(),
    createdBy,
    fileCount: Object.keys(files).length,
    files
  };
  fs.writeFileSync(INTEGRITY_MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

function checkIntegrity() {
  if (!fs.existsSync(INTEGRITY_MANIFEST_PATH)) {
    const baseline = createIntegrityBaseline('system');
    return {
      status: 'initialized',
      baselineCreatedAt: baseline.createdAt,
      totalChecked: baseline.fileCount,
      modified: [],
      missing: [],
      added: []
    };
  }

  const manifest = JSON.parse(fs.readFileSync(INTEGRITY_MANIFEST_PATH, 'utf8'));
  const current = buildIntegritySnapshot();
  const modified = [];
  const missing = [];
  const added = [];

  for (const [rel, meta] of Object.entries(manifest.files || {})) {
    if (!current[rel]) {
      missing.push(rel);
    } else if (current[rel].sha256 !== meta.sha256) {
      modified.push(rel);
    }
  }
  for (const rel of Object.keys(current)) {
    if (!manifest.files?.[rel]) {
      added.push(rel);
    }
  }

  const status = modified.length === 0 && missing.length === 0 && added.length === 0 ? 'ok' : 'changed';
  return {
    status,
    baselineCreatedAt: manifest.createdAt,
    baselineCreatedBy: manifest.createdBy,
    totalChecked: Object.keys(manifest.files || {}).length,
    modified,
    missing,
    added
  };
}

const SUSPICIOUS_PATTERNS = [
  { name: 'path_traversal', severity: 'critical', re: /(\.\.[/\\]|%2e%2e[%2f%5c])/i },
  { name: 'xss_probe', severity: 'warning', re: /(<script|javascript:|onerror\s*=|onload\s*=)/i },
  { name: 'sqli_probe', severity: 'critical', re: /(\bunion\s+select\b|\bdrop\s+table\b|'\s*or\s+1\s*=\s*1|--\s*$)/i },
  { name: 'env_or_secret_probe', severity: 'warning', re: /(\/\.env\b|vault_secrets\.txt|\/\.git\/|wp-admin|wp-login\.php)/i }
];

function inspectRequestForProbes(rawUrl) {
  let decoded = String(rawUrl || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep rawUrl
  }
  for (const rule of SUSPICIOUS_PATTERNS) {
    if (rule.re.test(decoded) || rule.re.test(rawUrl)) {
      return { name: rule.name, severity: rule.severity };
    }
  }
  return null;
}

async function getInfrastructureSummary(demoStatus) {
  const [verRows] = await pool.query('SELECT VERSION() AS version');
  const [sizeRows] = await pool.query(
    `
      SELECT
        COALESCE(SUM(data_length + index_length), 0) AS total_bytes,
        COUNT(*) AS table_count
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
    `
  );
  const [tableRows] = await pool.query(
    `
      SELECT table_name AS name, table_rows AS approx_rows,
             (data_length + index_length) AS bytes
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY table_name ASC
    `
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const mem = process.memoryUsage();
  const [backupAgg] = await pool.query(
    'SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM backups'
  );

  return {
    nodeVersion: process.version,
    expressVersion: pkg.dependencies?.express || 'unknown',
    mysql2Version: pkg.dependencies?.mysql2 || 'unknown',
    mysqlVersion: verRows[0]?.version || 'unknown',
    databaseName: DB_CONFIG.database,
    dbHost: `${DB_CONFIG.host}:${DB_CONFIG.port}`,
    dbTableCount: Number(sizeRows[0]?.table_count || 0),
    dbSizeBytes: Number(sizeRows[0]?.total_bytes || 0),
    tables: tableRows.map((t) => ({
      name: t.name || t.TABLE_NAME,
      approxRows: Number(t.approx_rows ?? t.TABLE_ROWS ?? 0),
      bytes: Number(t.bytes || 0)
    })),
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    uptimeSeconds: Math.floor(process.uptime()),
    memoryRssBytes: mem.rss,
    memoryHeapUsedBytes: mem.heapUsed,
    demoStatus,
    backupCount: Number(backupAgg[0]?.cnt || 0),
    backupTotalBytes: Number(backupAgg[0]?.total_bytes || 0),
    securityHeaders: [
      'X-Content-Type-Options: nosniff',
      'X-Frame-Options: SAMEORIGIN',
      'Referrer-Policy: strict-origin-when-cross-origin',
      'Permissions-Policy: camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy: same-origin (/ , /play, /game/*)',
      'Cross-Origin-Embedder-Policy: credentialless (/, /play, /game/*)'
    ]
  };
}

module.exports = {
  BACKUPS_DIR,
  VALID_ROLES,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  getPermissionsForRole,
  hasPermission,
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
};
