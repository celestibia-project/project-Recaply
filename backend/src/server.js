import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import archiver from 'archiver';
import { buildObjectKey, createStorageFromEnv, sanitizeSlug } from './storage.js';
import { createDb, serializeRecording } from './db.js';
import {
  hashPassword,
  verifyPassword,
  hashToken,
  generateSecureToken,
  signJwt,
  verifyJwt,
} from './auth.js';
import { createMailer } from './mailer.js';
import { createAiPipeline } from './ai-pipeline.js';
import { createGoogleCalendarService, isGenericRecordingTitle } from './calendar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DEFAULT_EXTENSION_DIR = path.resolve(__dirname, '../../extension');

function readExtensionVersion(extensionDir) {
  try {
    const manifestPath = path.join(extensionDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return manifest.version || '2.0.0';
  } catch {
    return '2.0.0';
  }
}

function createRateLimiter({ windowMs, max, keyFn }) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = keyFn ? keyFn(req) : req.ip || 'unknown';
    const now = Date.now();
    let arr = buckets.get(key);
    if (!arr) {
      arr = [];
      buckets.set(key, arr);
    }
    while (arr.length > 0 && arr[0] <= now - windowMs) arr.shift();
    if (arr.length >= max) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    arr.push(now);
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) {
        if (v.length === 0 || v[v.length - 1] <= now - windowMs) buckets.delete(k);
      }
    }
    return next();
  };
}

export function createApp({ storage, db, mailer, aiPipeline, calendarService, extensionDir, env = process.env } = {}) {
  const store = storage || createStorageFromEnv(env);
  const dataDir = env.DATA_DIR || path.resolve(process.cwd(), 'data');
  const database = db || createDb(path.join(dataDir, 'recaply.sqlite'));
  const extDir = extensionDir || env.EXTENSION_DIR || DEFAULT_EXTENSION_DIR;

  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';
  const rawSecret = String(env.JWT_SECRET || '').trim();
  if (isProd && rawSecret.length < 24) {
    throw new Error('JWT_SECRET must be set (at least 24 characters) in production');
  }
  const jwtSecret = rawSecret || crypto.randomBytes(32).toString('hex');
  const publicBaseUrl = (env.APP_BASE_URL || 'https://recaply.celestibia.com').replace(/\/+$/, '');
  const mail = mailer || createMailer({ db: database, env, encryptionSecret: jwtSecret });
  const ai = aiPipeline || createAiPipeline({ db: database, store, mail, env, publicBaseUrl, encryptionSecret: jwtSecret });
  const gcal =
    calendarService ||
    createGoogleCalendarService({ db: database, env, publicBaseUrl, encryptionSecret: jwtSecret });
  const inviteExpiryHours = Math.max(1, Number(env.INVITE_EXPIRY_HOURS || 48));
  const resetExpiryMinutes = Math.max(5, Number(env.RESET_EXPIRY_MINUTES || 60));

  // Bootstrap initial Admin account if database has no admin yet
  const bootstrapAdminEmail = (env.ADMIN_EMAIL || 'admin@celestibia.com').trim().toLowerCase();
  const bootstrapAdminPassword = env.ADMIN_PASSWORD || 'Recaply@2026!';
  const bootstrapAdminName = env.ADMIN_NAME || 'Recaply Admin';
  const existingAdmin = database
    .prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
    .get();
  if (!existingAdmin) {
    database
      .prepare(
        `INSERT OR IGNORE INTO users (id, email, name, role, status, password_hash, created_at)
         VALUES (?, ?, ?, 'admin', 'active', ?, ?)`
      )
      .run(
        `usr-${crypto.randomBytes(6).toString('hex')}`,
        bootstrapAdminEmail,
        bootstrapAdminName,
        hashPassword(bootstrapAdminPassword),
        new Date().toISOString()
      );
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers (prevents Referer token leakage, clickjacking, MIME sniffing, XSS)
  app.use((_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' https://*.amazonaws.com blob:; connect-src 'self' https://*.amazonaws.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    next();
  });

  // Strict CORS allowlist (only Recaply web origin + Chrome extension origins; localhost only outside prod)
  const allowedOrigins = new Set([publicBaseUrl]);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin)) return callback(null, true);
        if (/^chrome-extension:\/\/[a-z]{32}$/.test(origin)) return callback(null, true);
        if (!isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      exposedHeaders: ['ETag'],
    })
  );

  const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 });
  const forgotLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
  const tokenLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20 });
  const aiRegenLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: 15,
    keyFn: (req) => `ai:${req.user?.id || req.ip}`,
  });
  const emailReportLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: 20,
    keyFn: (req) => `mail:${req.user?.id || req.ip}`,
  });

  // Raw binary route for local-mode multipart PUT uploads
  app.put(
    '/v1/local-upload/:uploadId/:partNumber',
    express.raw({ type: () => true, limit: '100mb' }),
    async (req, res) => {
      if (store.mode !== 'local') {
        return res.status(400).json({ error: 'Local upload disabled in S3 mode' });
      }
      try {
        const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const etag = await store.saveLocalPart({
          uploadId: req.params.uploadId,
          partNumber: Number(req.params.partNumber),
          buffer,
        });
        res.setHeader('ETag', etag);
        return res.status(200).json({ etag, bytes: buffer.length });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
  );

  app.use(express.json({ limit: '5mb' }));

  function getBaseUrl(req) {
    if (env.APP_BASE_URL) return publicBaseUrl;
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    return `${proto}://${req.get('host')}`;
  }

  function getUserFromRequest(req) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return null;
    const payload = verifyJwt(token, jwtSecret);
    if (!payload?.sub) return null;
    const user = database
      .prepare(`SELECT id, email, name, role, status, token_version, created_at, last_login_at FROM users WHERE id = ?`)
      .get(payload.sub);
    if (!user || user.status !== 'active') return null;
    if (Number(payload.tv || 1) !== Number(user.token_version || 1)) return null;
    return user;
  }

  function assertUploadOwnership(userId, key, uploadId) {
    const expectedPrefix = `meetings/${sanitizeSlug(userId).slice(0, 24)}/`;
    if (!String(key || '').startsWith(expectedPrefix)) return false;
    const session = database
      .prepare(`SELECT user_id, object_key FROM upload_sessions WHERE upload_id = ?`)
      .get(String(uploadId || ''));
    return Boolean(session && session.user_id === userId && session.object_key === key);
  }

  function requireAuth(req, res, next) {
    const user = getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    req.user = user;
    return next();
  }

  function requireAdmin(req, res, next) {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    return next();
  }

  function getSharesForKey(key) {
    return database
      .prepare(`SELECT email, role, shared_by, created_at FROM recording_shares WHERE recording_key = ? ORDER BY id ASC`)
      .all(key);
  }

  function canAccessRecording(user, row) {
    if (!row) return false;
    if (user.role === 'admin' || row.owner_id === user.id) return true;
    const share = database
      .prepare(`SELECT id FROM recording_shares WHERE recording_key = ? AND lower(email) = lower(?)`)
      .get(row.object_key, user.email);
    return Boolean(share);
  }

  function canModifyRecording(user, row) {
    if (!row) return false;
    if (user.role === 'admin' || row.owner_id === user.id) return true;
    const share = database
      .prepare(`SELECT role FROM recording_shares WHERE recording_key = ? AND lower(email) = lower(?)`)
      .get(row.object_key, user.email);
    return share?.role === 'editor';
  }

  function createAuthTokenRecord(userId, type, ttlMs) {
    const raw = generateSecureToken();
    const now = new Date();
    const expires = new Date(now.getTime() + ttlMs);
    database
      .prepare(
        `INSERT INTO auth_tokens (token_hash, user_id, type, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(hashToken(raw), userId, type, expires.toISOString(), now.toISOString());
    return { raw, expiresAt: expires.toISOString() };
  }

  // ==================== HEALTH & EXTENSION DISTRIBUTION ====================
  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'recaply',
      mode: store.mode,
      retentionDays: store.retentionDays || 7,
      extensionVersion: readExtensionVersion(extDir),
      smtpConfigured: mail.configured,
      aiConfigured: ai.configured,
      googleCalendarConfigured: gcal.configured,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/v1/extension/latest', (req, res) => {
    const version = readExtensionVersion(extDir);
    const base = getBaseUrl(req);
    res.json({
      version,
      downloadUrl: `${base}/v1/extension/download/recaply-extension.zip`,
      releaseNotes: 'Recaply v2: Email login, automatic team sync, clean audio capture, and auto-update alerts.',
      updatedAt: new Date().toISOString(),
    });
  });

  app.get('/v1/extension/download/recaply-extension.zip', (req, res) => {
    if (!fs.existsSync(extDir)) {
      return res.status(404).json({ error: 'Extension package directory not available' });
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="recaply-extension.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', (err) => {
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
    archive.pipe(res);
    archive.glob(
      '**/*',
      {
        cwd: extDir,
        ignore: ['test/**', '**/.DS_Store'],
      },
      { prefix: 'recaply-extension' }
    );
    archive.finalize();
  });

  // ==================== AUTH ROUTES (EMAIL + PASSWORD, INVITE & RESET) ====================
  app.post('/v1/auth/login', loginLimiter, (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = database.prepare(`SELECT * FROM users WHERE lower(email) = ?`).get(email);
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });
    if (user.status === 'invited') {
      return res.status(403).json({
        error: 'Your invitation is still pending. Please open your invite link to set your password first.',
      });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Your account has been disabled by an administrator.' });
    }
    if (!verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const now = new Date().toISOString();
    database.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(now, user.id);

    const token = signJwt(
      { sub: user.id, email: user.email, role: user.role, tv: Number(user.token_version || 1) },
      jwtSecret
    );
    return res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, status: user.status },
    });
  });

  app.get('/v1/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  app.post('/v1/auth/extension-heartbeat', requireAuth, (req, res) => {
    const version = String(req.body?.version || '').slice(0, 32);
    const now = new Date().toISOString();
    database
      .prepare(`UPDATE users SET last_extension_seen_at = ?, extension_version = ? WHERE id = ?`)
      .run(now, version || '2.1.0', req.user.id);
    return res.json({ ok: true, user: req.user });
  });

  app.get('/v1/auth/token-info', tokenLimiter, (req, res) => {
    const raw = String(req.query.token || '');
    if (!raw) return res.status(400).json({ error: 'Token is required' });
    const row = database
      .prepare(
        `SELECT t.type, t.expires_at, t.used_at, u.email, u.name
         FROM auth_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ?`
      )
      .get(hashToken(raw));
    if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) {
      return res.status(400).json({ error: 'This link is invalid or has expired. Ask your admin for a new link.' });
    }
    return res.json({ valid: true, type: row.type, email: row.email, name: row.name, expiresAt: row.expires_at });
  });

  app.post('/v1/auth/complete-invite', tokenLimiter, (req, res) => {
    const raw = String(req.body?.token || '');
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();
    if (!raw || password.length < 8) {
      return res.status(400).json({ error: 'Valid token and password (minimum 8 characters) are required' });
    }

    const tokenRow = database
      .prepare(`SELECT * FROM auth_tokens WHERE token_hash = ? AND type IN ('invite', 'reset')`)
      .get(hashToken(raw));
    if (!tokenRow || tokenRow.used_at || Date.parse(tokenRow.expires_at) < Date.now()) {
      return res.status(400).json({ error: 'This link is invalid or has expired.' });
    }

    const now = new Date().toISOString();
    const user = database.prepare(`SELECT * FROM users WHERE id = ?`).get(tokenRow.user_id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const finalName = name || user.name || user.email.split('@')[0];
    const acceptedAt = tokenRow.type === 'invite' ? now : user.invite_accepted_at || now;
    const nextTokenVersion = Number(user.token_version || 1) + 1;
    database
      .prepare(
        `UPDATE users SET name = ?, password_hash = ?, status = 'active', token_version = ?, invite_accepted_at = ?, last_login_at = ? WHERE id = ?`
      )
      .run(finalName, hashPassword(password), nextTokenVersion, acceptedAt, now, user.id);

    database.prepare(`UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?`).run(now, tokenRow.token_hash);

    const jwt = signJwt(
      { sub: user.id, email: user.email, role: user.role, tv: nextTokenVersion },
      jwtSecret
    );
    return res.json({
      ok: true,
      token: jwt,
      user: { id: user.id, email: user.email, name: finalName, role: user.role, status: 'active' },
    });
  });

  app.post('/v1/auth/forgot-password', forgotLimiter, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const user = database.prepare(`SELECT * FROM users WHERE lower(email) = ?`).get(email);
    if (user && user.status !== 'disabled') {
      const { raw } = createAuthTokenRecord(user.id, 'reset', resetExpiryMinutes * 60 * 1000);
      const resetUrl = `${getBaseUrl(req)}/reset-password?token=${encodeURIComponent(raw)}`;
      await mail.sendPasswordReset({
        to: user.email,
        name: user.name,
        resetUrl,
        expiryMinutes: resetExpiryMinutes,
      });
    }
    return res.json({
      ok: true,
      message: `If an account exists for ${email}, a password reset link (valid for ${resetExpiryMinutes} minutes) has been emailed.`,
    });
  });

  // ==================== ADMIN ROUTES (INVITE USERS, MANAGE TEAM, ALL RECORDINGS, SMTP) ====================
  app.get('/v1/admin/overview', requireAuth, requireAdmin, (_req, res) => {
    const users = database
      .prepare(
        `SELECT u.id, u.email, u.name, u.role, u.status, u.created_at, u.invite_accepted_at,
                u.last_login_at, u.last_extension_seen_at, u.extension_version,
                (SELECT COUNT(*) FROM recordings r WHERE r.owner_id = u.id) AS recordings_count
         FROM users u ORDER BY u.created_at DESC`
      )
      .all();
    const stats = database
      .prepare(`SELECT COUNT(*) as totalRecordings, COALESCE(SUM(size_bytes), 0) as totalBytes FROM recordings`)
      .get();
    const emailLogs = database
      .prepare(`SELECT id, to_email, subject, kind, status, detail, created_at FROM email_logs ORDER BY id DESC LIMIT 30`)
      .all();

    res.json({
      users,
      stats: {
        totalUsers: users.length,
        activeUsers: users.filter((u) => u.status === 'active').length,
        invitedUsers: users.filter((u) => u.status === 'invited').length,
        extensionUsers: users.filter((u) => Boolean(u.last_extension_seen_at)).length,
        totalRecordings: stats.totalRecordings || 0,
        totalBytes: stats.totalBytes || 0,
        retentionDays: store.retentionDays || 7,
        extensionVersion: readExtensionVersion(extDir),
        smtpConfigured: mail.configured,
        aiConfigured: ai.configured,
      },
      smtp: mail.getPublicConfig(),
      ai: ai.getPublicConfig(),
      googleCalendar: gcal.getPublicConfig(getBaseUrl(_req)),
      emailLogs,
    });
  });

  app.get('/v1/admin/recordings', requireAuth, requireAdmin, (_req, res) => {
    const allRows = database
      .prepare(`SELECT * FROM recordings ORDER BY created_at DESC LIMIT 200`)
      .all();
    const recordings = allRows.map((r) => serializeRecording(r, getSharesForKey(r.object_key)));
    res.json({ recordings });
  });

  app.post('/v1/admin/users/:id/reset-password', requireAuth, requireAdmin, async (req, res) => {
    const target = database.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found' });

    const tempPassword = String(req.body?.tempPassword || '').trim();
    if (tempPassword) {
      if (tempPassword.length < 8) {
        return res.status(400).json({ error: 'Temporary password must be at least 8 characters' });
      }
      database
        .prepare(`UPDATE users SET password_hash = ?, status = 'active', token_version = COALESCE(token_version, 1) + 1 WHERE id = ?`)
        .run(hashPassword(tempPassword), target.id);
      return res.json({
        ok: true,
        mode: 'direct',
        message: `Password updated directly for ${target.email}.`,
      });
    }

    const { raw, expiresAt } = createAuthTokenRecord(target.id, 'reset', resetExpiryMinutes * 60 * 1000);
    const resetUrl = `${getBaseUrl(req)}/reset-password?token=${encodeURIComponent(raw)}`;
    const emailResult = await mail.sendPasswordReset({
      to: target.email,
      name: target.name,
      resetUrl,
      expiryMinutes: resetExpiryMinutes,
    });

    return res.json({
      ok: true,
      mode: 'link',
      resetUrl,
      expiresAt,
      emailSent: emailResult.sent,
      message: emailResult.sent
        ? `Password reset email sent to ${target.email} (valid for ${resetExpiryMinutes} min).`
        : `Reset link created for ${target.email} (valid for ${resetExpiryMinutes} min).`,
    });
  });

  app.get('/v1/admin/smtp', requireAuth, requireAdmin, (_req, res) => {
    res.json({ smtp: mail.getPublicConfig() });
  });

  app.put('/v1/admin/smtp', requireAuth, requireAdmin, (req, res) => {
    const smtp = mail.saveConfig(req.body || {});
    res.json({ ok: true, smtp });
  });

  app.post('/v1/admin/smtp/test', requireAuth, requireAdmin, async (req, res) => {
    const to = String(req.body?.to || req.user.email).trim();
    const result = await mail.sendTestEmail(to);
    if (!result.sent) {
      return res.status(400).json({ ok: false, error: result.reason || 'Test email failed' });
    }
    return res.json({ ok: true, message: `Test email sent to ${to}` });
  });

  app.get('/v1/admin/ai', requireAuth, requireAdmin, (_req, res) => {
    res.json({ ai: ai.getPublicConfig() });
  });

  app.put('/v1/admin/ai', requireAuth, requireAdmin, (req, res) => {
    const updated = ai.saveConfig(req.body || {});
    res.json({ ok: true, ai: updated });
  });

  app.post('/v1/admin/ai/test', requireAuth, requireAdmin, async (_req, res) => {
    const result = await ai.testConnection();
    if (!result.ok) return res.status(400).json(result);
    return res.json(result);
  });

  // ==================== GOOGLE CALENDAR SYNC (ADMIN CONFIG + USER OAUTH) ====================
  app.get('/v1/admin/google-calendar', requireAuth, requireAdmin, (req, res) => {
    res.json({ googleCalendar: gcal.getPublicConfig(getBaseUrl(req)) });
  });

  app.put('/v1/admin/google-calendar', requireAuth, requireAdmin, (req, res) => {
    const updated = gcal.saveConfig(req.body || {}, getBaseUrl(req));
    res.json({ ok: true, googleCalendar: updated });
  });

  app.get('/v1/integrations/google-calendar/status', requireAuth, (req, res) => {
    res.json(gcal.getUserStatus(req.user.id));
  });

  app.post('/v1/integrations/google-calendar/connect', requireAuth, (req, res) => {
    try {
      const authUrl = gcal.buildAuthUrl({ userId: req.user.id, baseUrl: getBaseUrl(req) });
      res.json({ ok: true, authUrl });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/v1/integrations/google-calendar/callback', async (req, res) => {
    const { code, state, error } = req.query || {};
    if (error) {
      return res.redirect(`/?calendar=error&reason=${encodeURIComponent(String(error))}`);
    }
    if (!code || !state) {
      return res.redirect('/?calendar=error&reason=missing_oauth_params');
    }
    try {
      await gcal.handleOAuthCallback({
        code: String(code),
        state: String(state),
        baseUrl: getBaseUrl(req),
      });
      return res.redirect('/?calendar=connected');
    } catch (err) {
      return res.redirect(`/?calendar=error&reason=${encodeURIComponent(err.message || 'oauth_failed')}`);
    }
  });

  app.patch('/v1/integrations/google-calendar/preferences', requireAuth, (req, res) => {
    try {
      const status = gcal.updateUserPreferences(req.user.id, req.body || {});
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/v1/integrations/google-calendar', requireAuth, (req, res) => {
    const status = gcal.disconnectUser(req.user.id);
    res.json({ ok: true, status });
  });

  app.get('/v1/integrations/google-calendar/upcoming', requireAuth, async (req, res) => {
    try {
      const result = await gcal.getUpcomingEvents(req.user.id, 8);
      res.json(result);
    } catch (err) {
      res.status(400).json({ connected: true, events: [], error: err.message });
    }
  });

  app.post('/v1/admin/invite', requireAuth, requireAdmin, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim() || email.split('@')[0];
    const role = req.body?.role === 'admin' ? 'admin' : 'member';
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid work email is required' });
    }

    let user = database.prepare(`SELECT * FROM users WHERE lower(email) = ?`).get(email);
    const now = new Date().toISOString();

    if (!user) {
      const id = `usr-${crypto.randomBytes(6).toString('hex')}`;
      database
        .prepare(
          `INSERT INTO users (id, email, name, role, status, created_at)
           VALUES (?, ?, ?, ?, 'invited', ?)`
        )
        .run(id, email, name, role, now);
      user = database.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
    } else if (user.status === 'disabled') {
      database.prepare(`UPDATE users SET status = 'invited', role = ? WHERE id = ?`).run(role, user.id);
    }

    const { raw, expiresAt } = createAuthTokenRecord(
      user.id,
      'invite',
      inviteExpiryHours * 60 * 60 * 1000
    );
    const inviteUrl = `${getBaseUrl(req)}/set-password?token=${encodeURIComponent(raw)}`;
    const emailResult = await mail.sendInvite({
      to: user.email,
      name: user.name,
      invitedBy: req.user.name || req.user.email,
      inviteUrl,
      expiryHours: inviteExpiryHours,
    });

    return res.json({
      ok: true,
      user: { id: user.id, email: user.email, name: user.name, role: user.role, status: user.status },
      inviteUrl,
      expiresAt,
      emailSent: emailResult.sent,
      emailNote: emailResult.reason || 'Invitation email sent',
    });
  });

  app.patch('/v1/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
    const targetId = req.params.id;
    const target = database.prepare(`SELECT * FROM users WHERE id = ?`).get(targetId);
    if (!target) return res.status(404).json({ error: 'User not found' });

    const isSelf = target.id === req.user.id;
    if (isSelf && req.body?.status === 'disabled') {
      return res.status(400).json({ error: 'You cannot disable your own admin account' });
    }
    if (isSelf && req.body?.role && req.body.role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove admin role from your own account' });
    }

    let nextName = target.name;
    if (req.body?.name !== undefined) {
      const cleanedName = String(req.body.name || '').trim().slice(0, 120);
      if (!cleanedName) {
        return res.status(400).json({ error: 'Full name cannot be empty' });
      }
      nextName = cleanedName;
    }

    let nextEmail = target.email;
    if (req.body?.email !== undefined) {
      const cleanedEmail = String(req.body.email || '').trim().toLowerCase();
      if (!cleanedEmail || !cleanedEmail.includes('@') || /\s/.test(cleanedEmail)) {
        return res.status(400).json({ error: 'Please enter a valid work email address' });
      }
      if (cleanedEmail !== target.email.toLowerCase()) {
        const conflict = database
          .prepare(`SELECT id FROM users WHERE lower(email) = ? AND id != ?`)
          .get(cleanedEmail, targetId);
        if (conflict) {
          return res.status(409).json({ error: 'Another workspace member already uses this email' });
        }
        nextEmail = cleanedEmail;
      }
    }

    const nextRole =
      req.body?.role === 'admin' || req.body?.role === 'member' ? req.body.role : target.role;

    let nextStatus = target.status;
    if (req.body?.status === 'active' || req.body?.status === 'disabled') {
      if (req.body.status === 'active' && !target.password_hash) {
        return res.status(400).json({
          error: 'This user has not set a password yet. Resend their invite or set a temporary password first.',
        });
      }
      nextStatus = req.body.status;
    }

    // Prevent leaving workspace without any active admin
    if (target.role === 'admin' && (nextRole !== 'admin' || nextStatus !== 'active')) {
      const otherAdmins = database
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?`)
        .get(targetId);
      if (!otherAdmins || otherAdmins.cnt < 1) {
        return res.status(400).json({ error: 'Workspace must have at least one active admin' });
      }
    }

    database
      .prepare(
        `UPDATE users
         SET name = ?, email = ?, role = ?, status = ?,
             token_version = CASE WHEN ? = 'disabled' THEN COALESCE(token_version, 1) + 1 ELSE COALESCE(token_version, 1) END
         WHERE id = ?`
      )
      .run(nextName, nextEmail, nextRole, nextStatus, nextStatus, targetId);

    // Keep owned recordings and shares in sync if name or email changed
    if (nextName !== target.name || nextEmail !== target.email) {
      database
        .prepare(`UPDATE recordings SET owner_name = ?, owner_email = ? WHERE owner_id = ?`)
        .run(nextName, nextEmail, targetId);
    }
    if (nextEmail !== target.email) {
      const shares = database
        .prepare(`SELECT id, recording_key FROM recording_shares WHERE lower(email) = lower(?)`)
        .all(target.email);
      for (const s of shares) {
        const dup = database
          .prepare(`SELECT id FROM recording_shares WHERE recording_key = ? AND lower(email) = lower(?)`)
          .get(s.recording_key, nextEmail);
        if (dup) {
          database.prepare(`DELETE FROM recording_shares WHERE id = ?`).run(s.id);
        } else {
          database.prepare(`UPDATE recording_shares SET email = ? WHERE id = ?`).run(nextEmail, s.id);
        }
      }
    }

    const updated = database
      .prepare(`SELECT id, email, name, role, status, created_at, last_login_at FROM users WHERE id = ?`)
      .get(targetId);
    return res.json({ ok: true, user: updated });
  });

  app.delete('/v1/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
    const targetId = req.params.id;
    const target = database.prepare(`SELECT * FROM users WHERE id = ?`).get(targetId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.id === req.user.id) {
      return res.status(400).json({ error: 'You cannot delete your own admin account' });
    }
    if (target.role === 'admin' && target.status === 'active') {
      const otherAdmins = database
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?`)
        .get(targetId);
      if (!otherAdmins || otherAdmins.cnt < 1) {
        return res.status(400).json({ error: 'Cannot delete the only active admin in the workspace' });
      }
    }

    // Delete any S3 / local storage media files owned by this user before cascading DB rows
    const ownedRecordings = database
      .prepare(`SELECT object_key FROM recordings WHERE owner_id = ?`)
      .all(targetId);
    for (const rec of ownedRecordings) {
      await store.deleteRecording({ key: rec.object_key }).catch(() => {});
    }

    database.prepare(`DELETE FROM upload_sessions WHERE user_id = ?`).run(targetId);
    database.prepare(`DELETE FROM recording_shares WHERE lower(email) = lower(?)`).run(target.email);
    database.prepare(`DELETE FROM users WHERE id = ?`).run(targetId);

    return res.json({
      ok: true,
      deletedUserId: targetId,
      deletedEmail: target.email,
      deletedRecordings: ownedRecordings.length,
    });
  });

  // ==================== S3 MULTIPART UPLOAD ROUTES ====================
  app.post('/v1/s3/multipart/init', requireAuth, async (req, res) => {
    try {
      const { platform, title, contentType } = req.body || {};
      const recordingId = `rec-${crypto.randomBytes(4).toString('hex')}`;
      const key = buildObjectKey({
        userId: req.user.id,
        platform,
        title,
        id: recordingId,
      });
      const result = await store.initMultipart({ key, contentType });
      database
        .prepare(
          `INSERT OR REPLACE INTO upload_sessions (upload_id, object_key, user_id, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(result.uploadId, key, req.user.id, new Date().toISOString());
      res.json({ recordingId, ...result, mode: store.mode });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/v1/s3/multipart/part-url', requireAuth, async (req, res) => {
    try {
      const { key, uploadId, partNumber } = req.body || {};
      if (!key || !uploadId || !partNumber) {
        return res.status(400).json({ error: 'key, uploadId, and partNumber are required' });
      }
      if (!assertUploadOwnership(req.user.id, key, uploadId)) {
        return res.status(403).json({ error: 'Forbidden: upload session does not belong to your account' });
      }
      const result = await store.getPartUploadUrl({
        key,
        uploadId,
        partNumber,
        baseUrl: getBaseUrl(req),
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/v1/s3/multipart/complete', requireAuth, async (req, res) => {
    try {
      const { key, uploadId, parts, metadata = {} } = req.body || {};
      if (!key || !uploadId || !Array.isArray(parts) || parts.length === 0) {
        return res.status(400).json({ error: 'key, uploadId, and non-empty parts[] are required' });
      }
      if (!assertUploadOwnership(req.user.id, key, uploadId)) {
        return res.status(403).json({ error: 'Forbidden: upload session does not belong to your account' });
      }

      const stored = await store.completeMultipart({ key, uploadId, parts, metadata });
      database.prepare(`DELETE FROM upload_sessions WHERE upload_id = ?`).run(uploadId);
      const recId = metadata.id || `rec-${crypto.randomBytes(4).toString('hex')}`;
      const shareToken = crypto.randomBytes(10).toString('hex');
      const now = stored.completedAt || new Date().toISOString();
      const expiresAt =
        stored.expiresAt ||
        new Date(Date.now() + (store.retentionDays || 7) * 24 * 60 * 60 * 1000).toISOString();

      const cleanParticipants = Array.isArray(metadata.participants)
        ? [...new Set(metadata.participants.map((p) => String(p || '').trim()).filter((p) => p.length >= 2 && p.length <= 80))].slice(0, 30)
        : [];
      const recTimeZone = String(metadata.timeZone || env.APP_TIMEZONE || 'Asia/Kolkata').slice(0, 64);
      const meetingUrl = String(metadata.url || metadata.meetingUrl || '').slice(0, 500);
      let finalTitle = String(metadata.title || 'Meeting Recording').trim();
      let calendarEventId = '';
      let calendarAttendees = [];
      let autoShareList = [];

      // Automatically enrich recording with matched Google Calendar event (title + attendees)
      try {
        const match = await gcal.matchRecordingToCalendarEvent({
          userId: req.user.id,
          meetingUrl,
          startedAt: metadata.startedAt || null,
          completedAt: now,
        });
        if (match?.event) {
          calendarEventId = String(match.event.id || '');
          calendarAttendees = Array.isArray(match.event.attendees) ? match.event.attendees : [];
          if (match.event.title && isGenericRecordingTitle(finalTitle)) {
            finalTitle = match.event.title;
          }
          for (const a of calendarAttendees) {
            if (a.name && !cleanParticipants.includes(a.name) && cleanParticipants.length < 30) {
              cleanParticipants.push(a.name);
            }
          }
          if (match.autoShareAttendees && match.internalDomain) {
            const suffix = `@${match.internalDomain.toLowerCase()}`;
            autoShareList = calendarAttendees
              .map((a) => String(a.email || '').trim().toLowerCase())
              .filter((e) => e && e.endsWith(suffix) && e !== req.user.email.toLowerCase());
          }
        }
      } catch (calErr) {
        console.warn(`[Recaply Calendar] Non-fatal match error for ${key}: ${calErr.message}`);
      }

      database
        .prepare(
          `INSERT INTO recordings (
            id, object_key, bucket, owner_id, owner_email, owner_name,
            title, platform, platform_label, duration_seconds, duration_formatted,
            size_bytes, parts_count, is_audio_only, markers_json, participants_json,
            meeting_url, calendar_event_id, calendar_attendees_json, time_zone,
            share_token, retention_days, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          recId,
          key,
          store.bucket,
          req.user.id,
          req.user.email,
          req.user.name,
          finalTitle,
          metadata.platform || 'meet',
          metadata.platformLabel || 'Google Meet',
          Number(metadata.durationSeconds) || 0,
          metadata.durationFormatted || '00:00:00',
          Number(stored.sizeBytes || metadata.sizeBytes) || 0,
          parts.length,
          metadata.isAudioOnly ? 1 : 0,
          JSON.stringify(Array.isArray(metadata.markers) ? metadata.markers : []),
          JSON.stringify(cleanParticipants),
          meetingUrl,
          calendarEventId,
          JSON.stringify(calendarAttendees),
          recTimeZone,
          shareToken,
          store.retentionDays || 7,
          now,
          expiresAt
        );

      if (autoShareList.length > 0) {
        const shareIns = database.prepare(
          `INSERT OR IGNORE INTO recording_shares (recording_key, email, role, shared_by, created_at)
           VALUES (?, ?, 'viewer', ?, ?)`
        );
        for (const email of [...new Set(autoShareList)]) {
          shareIns.run(key, email, 'Google Calendar Sync', now);
        }
      }

      const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);

      // Trigger non-blocking background AssemblyAI transcription + AI Meeting Report + auto-email
      if (ai.shouldAutoTranscribe()) {
        const reqBase = getBaseUrl(req);
        setImmediate(() => {
          ai.processRecordingByKey(key, reqBase).catch((err) => {
            console.warn(`[Recaply AI] Background report error for ${key}: ${err.message}`);
          });
        });
      }

      res.json({ ok: true, recording: serializeRecording(row, getSharesForKey(key)) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/v1/s3/multipart/abort', requireAuth, async (req, res) => {
    try {
      const { key, uploadId } = req.body || {};
      if (!uploadId) return res.status(400).json({ error: 'uploadId is required' });
      if (!assertUploadOwnership(req.user.id, key, uploadId)) {
        return res.status(403).json({ error: 'Forbidden: upload session does not belong to your account' });
      }
      await store.abortMultipart({ key, uploadId });
      database.prepare(`DELETE FROM upload_sessions WHERE upload_id = ?`).run(uploadId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ==================== RECORDINGS, SHARING, NOTES & PLAYBACK ====================
  app.get('/v1/recordings', requireAuth, (req, res) => {
    const mineRows = database
      .prepare(`SELECT * FROM recordings WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100`)
      .all(req.user.id);

    const sharedRows = database
      .prepare(
        `SELECT r.* FROM recordings r
         JOIN recording_shares s ON s.recording_key = r.object_key
         WHERE lower(s.email) = lower(?) AND r.owner_id != ?
         ORDER BY s.created_at DESC LIMIT 100`
      )
      .all(req.user.email, req.user.id);

    const recordings = mineRows.map((r) => serializeRecording(r, getSharesForKey(r.object_key)));
    const sharedWithMe = sharedRows.map((r) => serializeRecording(r, getSharesForKey(r.object_key)));
    const totalBytes = recordings.reduce((sum, r) => sum + (Number(r.sizeBytes) || 0), 0);

    res.json({ recordings, sharedWithMe, totalBytes });
  });

  app.get('/v1/recordings/shared/:shareToken', requireAuth, async (req, res) => {
    const row = database
      .prepare(`SELECT * FROM recordings WHERE share_token = ?`)
      .get(req.params.shareToken);
    if (!row) return res.status(404).json({ error: 'Recording not found or expired' });
    if (!canAccessRecording(req.user, row)) {
      return res.status(403).json({ error: 'You do not have access to this recording' });
    }
    return res.json({ recording: serializeRecording(row, getSharesForKey(row.object_key)) });
  });

  app.get('/v1/recordings/detail', requireAuth, (req, res) => {
    const key = String(req.query.key || '');
    if (!key) return res.status(400).json({ error: 'key is required' });
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!canAccessRecording(req.user, row)) return res.status(403).json({ error: 'Access denied' });
    return res.json({ recording: serializeRecording(row, getSharesForKey(row.object_key)) });
  });

  app.post('/v1/recordings/ai/regenerate', requireAuth, aiRegenLimiter, async (req, res) => {
    const { key, sendEmail = false, forceRetranscribe = false } = req.body || {};
    if (!key) return res.status(400).json({ error: 'key is required' });
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!canModifyRecording(req.user, row)) {
      return res.status(403).json({ error: 'Only the owner, editor, or admin can generate AI reports' });
    }
    if (!ai.configured) {
      return res.status(400).json({ error: 'AssemblyAI API key is not configured. Add it in Team & Admin → AI Settings.' });
    }
    database.prepare(`UPDATE recordings SET ai_status = 'transcribing', ai_error = '' WHERE object_key = ?`).run(key);
    const reqBase = getBaseUrl(req);
    setImmediate(() => {
      ai.processRecordingByKey(key, reqBase, {
        sendEmail: Boolean(sendEmail),
        forceRetranscribe: Boolean(forceRetranscribe),
      }).catch(() => {});
    });
    const fresh = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    return res.json({ ok: true, recording: serializeRecording(fresh, getSharesForKey(key)) });
  });

  app.patch('/v1/recordings/speakers', requireAuth, (req, res) => {
    const { key, speakerMap } = req.body || {};
    if (!key || !speakerMap || typeof speakerMap !== 'object') {
      return res.status(400).json({ error: 'key and speakerMap object are required' });
    }
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!canModifyRecording(req.user, row)) {
      return res.status(403).json({ error: 'Only the owner, editor, or admin can rename speakers' });
    }
    const clean = {};
    for (const [k, v] of Object.entries(speakerMap)) {
      const val = String(v || '').trim().slice(0, 80);
      if (val) clean[k] = val;
    }
    database
      .prepare(`UPDATE recordings SET speaker_map_json = ? WHERE object_key = ?`)
      .run(JSON.stringify(clean), key);
    const fresh = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    return res.json({ ok: true, recording: serializeRecording(fresh, getSharesForKey(key)) });
  });

  app.post('/v1/recordings/email-report', requireAuth, emailReportLimiter, async (req, res) => {
    const { key, emails } = req.body || {};
    if (!key) return res.status(400).json({ error: 'key is required' });
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!canAccessRecording(req.user, row)) return res.status(403).json({ error: 'Access denied' });
    const report = JSON.parse(row.ai_report_json || 'null');
    const utterances = JSON.parse(row.transcript_json || '[]');
    if (!report) {
      return res.status(400).json({ error: 'Generate the AI Meeting Report first before emailing it.' });
    }
    const requested = Array.isArray(emails) && emails.length > 0 ? emails : [req.user.email];
    // Read-only viewers can only email the report to themselves; owners/editors/admins capped at 10 recipients
    const recipients = canModifyRecording(req.user, row)
      ? requested.slice(0, 10)
      : [req.user.email];
    const results = await ai.sendReportEmailsForRow(row, report, utterances, recipients, getBaseUrl(req));
    const sentCount = results.filter((r) => r.sent).length;
    return res.json({
      ok: sentCount > 0,
      sentCount,
      results,
      message:
        sentCount > 0
          ? `Meeting report emailed to ${sentCount} recipient${sentCount === 1 ? '' : 's'}.`
          : results[0]?.reason || 'Email could not be sent (check SMTP settings).',
    });
  });

  app.patch('/v1/recordings/meta', requireAuth, (req, res) => {
    const { key, title, markers, comments, actionItems, transcript, sharedWith } = req.body || {};
    if (!key) return res.status(400).json({ error: 'key is required' });
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });

    // Any user with access can add comments; rename/notes/shares require owner/editor/admin
    if (Array.isArray(comments) && canAccessRecording(req.user, row)) {
      database
        .prepare(`UPDATE recordings SET comments_json = ? WHERE object_key = ?`)
        .run(JSON.stringify(comments), key);
    }

    if (canModifyRecording(req.user, row)) {
      if (typeof title === 'string' && title.trim()) {
        database.prepare(`UPDATE recordings SET title = ? WHERE object_key = ?`).run(title.trim(), key);
      }
      if (Array.isArray(markers)) {
        database
          .prepare(`UPDATE recordings SET markers_json = ? WHERE object_key = ?`)
          .run(JSON.stringify(markers), key);
      }
      if (Array.isArray(actionItems)) {
        database
          .prepare(`UPDATE recordings SET action_items_json = ? WHERE object_key = ?`)
          .run(JSON.stringify(actionItems), key);
      }
      if (typeof transcript === 'string') {
        database.prepare(`UPDATE recordings SET transcript = ? WHERE object_key = ?`).run(transcript, key);
      }
      if (Array.isArray(sharedWith)) {
        database.prepare(`DELETE FROM recording_shares WHERE recording_key = ?`).run(key);
        const ins = database.prepare(
          `INSERT OR IGNORE INTO recording_shares (recording_key, email, role, shared_by, created_at)
           VALUES (?, ?, ?, ?, ?)`
        );
        for (const s of sharedWith) {
          if (s?.email) {
            ins.run(key, String(s.email).trim().toLowerCase(), s.role || 'viewer', s.sharedBy || req.user.email, s.sharedAt || new Date().toISOString());
          }
        }
      }
    }

    const updated = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    return res.json({ ok: true, recording: serializeRecording(updated, getSharesForKey(key)) });
  });

  app.post('/v1/recordings/share', requireAuth, async (req, res) => {
    const { key, emails = [], role = 'viewer' } = req.body || {};
    if (!key) return res.status(400).json({ error: 'key is required' });
    const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!canModifyRecording(req.user, row)) {
      return res.status(403).json({ error: 'Only the owner or an editor can share this recording' });
    }

    const cleanEmails = (Array.isArray(emails) ? emails : [emails])
      .map((e) => String(e || '').trim().toLowerCase())
      .filter((e) => e.includes('@'));

    const ins = database.prepare(
      `INSERT INTO recording_shares (recording_key, email, role, shared_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(recording_key, email) DO UPDATE SET role = excluded.role`
    );
    const now = new Date().toISOString();
    const watchUrl = `${getBaseUrl(req)}/r/${row.share_token}`;
    const daysLeft = Math.max(1, Math.ceil((Date.parse(row.expires_at) - Date.now()) / (24 * 3600 * 1000)));

    for (const email of cleanEmails) {
      ins.run(key, email, role, req.user.name || req.user.email, now);
      await mail.sendRecordingShared({
        to: email,
        sharedBy: req.user.name || req.user.email,
        title: row.title,
        watchUrl,
        daysLeft,
      });
    }

    return res.json({
      ok: true,
      shareUrl: watchUrl,
      recording: serializeRecording(row, getSharesForKey(key)),
    });
  });

  app.delete('/v1/recordings', requireAuth, async (req, res) => {
    try {
      const key = String(req.query.key || req.body?.key || '');
      if (!key) return res.status(400).json({ error: 'key is required' });
      const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
      if (!row) return res.status(404).json({ error: 'Recording not found' });
      if (row.owner_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Only the owner or admin can delete this recording' });
      }
      await store.deleteRecording({ key });
      database.prepare(`DELETE FROM recordings WHERE object_key = ?`).run(key);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/v1/recordings/url', requireAuth, async (req, res) => {
    try {
      const key = String(req.query.key || '');
      const download = req.query.download === '1';
      if (!key) return res.status(400).json({ error: 'key query param is required' });
      const row = database.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
      if (!row) return res.status(404).json({ error: 'Recording not found' });
      if (!canAccessRecording(req.user, row)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      if (store.mode === 'local') {
        const mediaToken = signJwt({ sub: req.user.id, key, purpose: 'media' }, jwtSecret, 3600);
        const q = new URLSearchParams({
          key,
          t: mediaToken,
          ...(download ? { download: '1' } : {}),
        });
        return res.json({ url: `${getBaseUrl(req)}/v1/local-media?${q.toString()}`, expiresIn: 3600 });
      }

      const result = await store.getPlaybackUrl({ key, download, baseUrl: getBaseUrl(req) });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get('/v1/local-media', (req, res) => {
    if (store.mode !== 'local') return res.status(404).json({ error: 'Not available in S3 mode' });
    try {
      const key = String(req.query.key || '');
      const tokenPayload = verifyJwt(String(req.query.t || ''), jwtSecret);
      if (!tokenPayload || tokenPayload.purpose !== 'media' || tokenPayload.key !== key) {
        return res.status(401).json({ error: 'Invalid or expired media link' });
      }
      const filePath = store.resolveLocalFile(key);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Recording not found' });

      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const range = req.headers.range;
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath)}"`);
      }

      if (range) {
        const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
        const start = parseInt(startStr, 10);
        const end = endStr ? parseInt(endStr, 10) : fileSize - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': 'video/webm',
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': 'video/webm' });
        fs.createReadStream(filePath).pipe(res);
      }
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Retention sweep + 24h pre-expiry email notification job
  async function runMaintenance(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const soonIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();

    // 1. Send 24-hour expiry reminder notifications
    const expiringSoon = database
      .prepare(
        `SELECT * FROM recordings
         WHERE expiry_notified = 0 AND expires_at > ? AND expires_at <= ?`
      )
      .all(nowIso, soonIso);

    for (const rec of expiringSoon) {
      await mail.sendExpiryReminder({
        to: rec.owner_email,
        name: rec.owner_name,
        title: rec.title,
        watchUrl: `${publicBaseUrl}/r/${rec.share_token}`,
        hoursLeft: 24,
      });
      database.prepare(`UPDATE recordings SET expiry_notified = 1 WHERE id = ?`).run(rec.id);
    }

    // 2. Purge expired recordings (7-day retention)
    const expired = database
      .prepare(`SELECT object_key FROM recordings WHERE expires_at <= ?`)
      .all(nowIso);
    for (const row of expired) {
      await store.deleteRecording({ key: row.object_key }).catch(() => {});
      database.prepare(`DELETE FROM recordings WHERE object_key = ?`).run(row.object_key);
    }
    return { notified: expiringSoon.length, purged: expired.length };
  }

  app.locals.runMaintenance = runMaintenance;
  app.locals.db = database;
  app.locals.ai = ai;
  app.locals.gcal = gcal;

  // ==================== SERVE HOSTED OPTION 1 WEB APP ====================
  if (fs.existsSync(PUBLIC_DIR)) {
    app.use(express.static(PUBLIC_DIR));
    app.get(/^\/(?!v1\/|health).*/, (_req, res) => {
      res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    });
  }

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8787);
  const store = createStorageFromEnv(process.env);
  const app = createApp({ storage: store });

  store.ensureRetentionPolicy().then((res) => {
    if (res.configured) {
      console.log(`[Recaply] ${res.retentionDays}-day auto-delete S3 lifecycle policy active`);
    }
  });
  app.locals.runMaintenance().catch(() => {});
  setInterval(() => app.locals.runMaintenance().catch(() => {}), 60 * 60 * 1000).unref();

  app.listen(port, '0.0.0.0', () => {
    console.log(
      `[Recaply] Listening on http://0.0.0.0:${port} (mode=${store.mode}, retention=${store.retentionDays}d)`
    );
  });
}
