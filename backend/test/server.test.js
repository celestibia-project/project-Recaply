import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { LocalStorageAdapter, buildObjectKey } from '../src/storage.js';
import { createDb } from '../src/db.js';
import { createGoogleCalendarService } from '../src/calendar.js';
import { createAiPipeline } from '../src/ai-pipeline.js';

test('buildObjectKey isolates per-user S3 keys cleanly', () => {
  const key = buildObjectKey({
    userId: 'usr-abc123',
    platform: 'Google Meet',
    title: 'Q4 Product Architecture Review!',
    id: 'rec-abc123',
  });
  assert.match(
    key,
    /^meetings\/usr-abc123\/\d{4}\/\d{2}\/google-meet\/q4-product-architecture-review-rec-abc123\.webm$/
  );
});

test('Full multi-user auth, invite -> set password, upload, isolation, share, extension zip, and 7-day retention', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recaply-v2-test-'));
  const storage = new LocalStorageAdapter({
    baseDir: path.join(tmpDir, 's3'),
    bucket: 'recaply-test-bucket',
    retentionDays: 7,
  });

  const app = createApp({
    storage,
    env: {
      STORAGE_MODE: 'local',
      DATA_DIR: path.join(tmpDir, 'db'),
      APP_BASE_URL: 'https://recaply.celestibia.com',
      ADMIN_EMAIL: 'admin@celestibia.com',
      ADMIN_PASSWORD: 'AdminPassword123!',
      ADMIN_NAME: 'Super Admin',
      JWT_SECRET: 'test-secret-key-12345',
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & Latest Extension Endpoint + Zip Download
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.retentionDays, 7);

    const extLatest = await fetch(`${base}/v1/extension/latest`).then((r) => r.json());
    assert.equal(extLatest.version, '2.2.3');

    const zipRes = await fetch(`${base}/v1/extension/download/recaply-extension.zip`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.ok(zipBuf.length > 1000, 'Extension zip must be non-empty');

    // 2. Unauthenticated request blocked
    const unauth = await fetch(`${base}/v1/recordings`);
    assert.equal(unauth.status, 401);

    // 3. Admin Login
    const adminLogin = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@celestibia.com', password: 'AdminPassword123!' }),
    }).then((r) => r.json());
    assert.ok(adminLogin.token);
    assert.equal(adminLogin.user.role, 'admin');

    // 4. Admin Invites a Member
    const inviteRes = await fetch(`${base}/v1/admin/invite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminLogin.token}`,
      },
      body: JSON.stringify({ name: 'Priya', email: 'priya@celestibia.com', role: 'member' }),
    }).then((r) => r.json());
    assert.equal(inviteRes.ok, true);
    assert.ok(inviteRes.inviteUrl.includes('/set-password?token='));
    const inviteToken = new URL(inviteRes.inviteUrl).searchParams.get('token');

    // 5. Invited Member validates token & sets password
    const tokenInfo = await fetch(
      `${base}/v1/auth/token-info?token=${encodeURIComponent(inviteToken)}`
    ).then((r) => r.json());
    assert.equal(tokenInfo.valid, true);
    assert.equal(tokenInfo.email, 'priya@celestibia.com');

    const completeInvite = await fetch(`${base}/v1/auth/complete-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inviteToken, name: 'Priya Sharma', password: 'PriyaPassword123!' }),
    }).then((r) => r.json());
    assert.equal(completeInvite.ok, true);
    assert.ok(completeInvite.token);
    const priyaToken = completeInvite.token;

    // 6. Admin records & uploads a meeting (multipart)
    const init = await fetch(`${base}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminLogin.token}`,
      },
      body: JSON.stringify({ platform: 'meet', title: 'Architecture Sync' }),
    }).then((r) => r.json());
    assert.ok(init.uploadId);

    const { url: partUrl } = await fetch(`${base}/v1/s3/multipart/part-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminLogin.token}`,
      },
      body: JSON.stringify({ key: init.key, uploadId: init.uploadId, partNumber: 1 }),
    }).then((r) => r.json());

    const localPartUrl = partUrl.replace('https://recaply.celestibia.com', base);
    const putRes = await fetch(localPartUrl, { method: 'PUT', body: Buffer.from('WEBM_TEST_PAYLOAD') });
    assert.equal(putRes.status, 200);
    const etag = putRes.headers.get('ETag');

    const done = await fetch(`${base}/v1/s3/multipart/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminLogin.token}`,
      },
      body: JSON.stringify({
        key: init.key,
        uploadId: init.uploadId,
        parts: [{ PartNumber: 1, ETag: etag }],
        metadata: { title: 'Architecture Sync', platform: 'meet', durationSeconds: 42 },
      }),
    }).then((r) => r.json());
    assert.equal(done.ok, true);

    // 7. Data isolation: Priya cannot see Admin's private recording before sharing
    const priyaBefore = await fetch(`${base}/v1/recordings`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
    }).then((r) => r.json());
    assert.equal(priyaBefore.recordings.length, 0);
    assert.equal(priyaBefore.sharedWithMe.length, 0);

    // 8. Admin shares recording with Priya -> Priya now sees it in Shared with me
    const shareRes = await fetch(`${base}/v1/recordings/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminLogin.token}`,
      },
      body: JSON.stringify({ key: init.key, emails: ['priya@celestibia.com'], role: 'viewer' }),
    }).then((r) => r.json());
    assert.equal(shareRes.ok, true);

    const priyaAfter = await fetch(`${base}/v1/recordings`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
    }).then((r) => r.json());
    assert.equal(priyaAfter.sharedWithMe.length, 1);
    assert.equal(priyaAfter.sharedWithMe[0].title, 'Architecture Sync');

    // 8b. Extension heartbeat + Admin overview activity + Admin all recordings + SMTP save + Admin reset password
    const hb = await fetch(`${base}/v1/auth/extension-heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${priyaToken}` },
      body: JSON.stringify({ version: '2.1.0' }),
    }).then((r) => r.json());
    assert.equal(hb.ok, true);

    const adminAll = await fetch(`${base}/v1/admin/recordings`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(adminAll.recordings.length, 1);

    // Member must be blocked from Admin routes (403)
    const priyaAdminAttempt = await fetch(`${base}/v1/admin/recordings`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
    });
    assert.equal(priyaAdminAttempt.status, 403);

    const smtpSave = await fetch(`${base}/v1/admin/smtp`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ host: 'smtp.example.com', port: 587, user: 'u@example.com', pass: 'secret', from: 'Recaply <u@example.com>' }),
    }).then((r) => r.json());
    assert.equal(smtpSave.smtp.configured, true);

    const overview = await fetch(`${base}/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    const priyaRow = overview.users.find((u) => u.email === 'priya@celestibia.com');
    assert.ok(priyaRow.invite_accepted_at, 'Invite acceptance timestamp should be tracked');
    assert.equal(priyaRow.extension_version, '2.1.0');

    const adminReset = await fetch(`${base}/v1/admin/users/${priyaRow.id}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ tempPassword: 'NewTempPass#99' }),
    }).then((r) => r.json());
    assert.equal(adminReset.ok, true);

    const priyaRelogin = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'priya@celestibia.com', password: 'NewTempPass#99' }),
    }).then((r) => r.json());
    assert.ok(priyaRelogin.token);

    // 9. Maintenance job sends 24h reminder at day 6.5 and purges at day 8
    const day6_5 = Date.now() + 6.5 * 24 * 3600 * 1000;
    const m1 = await app.locals.runMaintenance(day6_5);
    assert.equal(m1.notified, 1);
    assert.equal(m1.purged, 0);

    const day8 = Date.now() + 8 * 24 * 3600 * 1000;
    const m2 = await app.locals.runMaintenance(day8);
    assert.equal(m2.purged, 1);

    const adminAfterPurge = await fetch(`${base}/v1/recordings`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(adminAfterPurge.recordings.length, 0);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AssemblyAI transcription, LLM Gateway Meeting Report, speaker rename, and email report flow', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recaply-ai-test-'));
  const storage = new LocalStorageAdapter({
    baseDir: path.join(tmpDir, 's3'),
    bucket: 'recaply-test-bucket',
    retentionDays: 7,
  });

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v2/upload')) {
      return new Response(JSON.stringify({ upload_url: 'https://cdn.assemblyai.com/upload/mock-audio' }), { status: 200 });
    }
    if (u.endsWith('/v2/transcript') && opts.method === 'POST') {
      return new Response(JSON.stringify({ id: 'tr-mock-123', status: 'queued' }), { status: 200 });
    }
    if (u.includes('/v2/transcript/tr-mock-123')) {
      return new Response(
        JSON.stringify({
          id: 'tr-mock-123',
          status: 'completed',
          audio_duration: 185,
          language_code: 'en',
          text: 'We need to finalize the AWS migration architecture before deployment. I will complete the security review by Dec 27.',
          utterances: [
            { speaker: 'A', start: 135000, end: 162000, text: 'We need to finalize the AWS migration architecture before deployment.' },
            { speaker: 'B', start: 163000, end: 185000, text: 'I will complete the security review by Dec 27.' },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes('llm-gateway.assemblyai.com/v1/chat/completions')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Discussion covered AWS migration architecture and security review timelines.',
                  participants: [
                    { speaker: 'Speaker A', name: 'Employee A', role: 'Engineering' },
                    { speaker: 'Speaker B', name: 'Employee B', role: 'DevOps' },
                  ],
                  keyDecisions: ['Finalize migration architecture.'],
                  actionItems: [{ task: 'Security review', owner: 'Speaker B', deadline: '27 Dec' }],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes('/v2/transcript?limit=1')) {
      return new Response(JSON.stringify({ transcripts: [] }), { status: 200 });
    }
    throw new Error(`Unexpected mockFetch URL: ${u}`);
  };

  const app = createApp({
    storage,
    env: {
      STORAGE_MODE: 'local',
      DATA_DIR: path.join(tmpDir, 'db'),
      APP_BASE_URL: 'https://recaply.celestibia.com',
      ADMIN_EMAIL: 'admin@celestibia.com',
      ADMIN_PASSWORD: 'AdminPassword123!',
      JWT_SECRET: 'test-ai-secret-12345',
    },
  });

  // Inject deterministic mock fetch into AI pipeline
  const mockedAi = createAiPipeline({
    db: app.locals.db,
    store: storage,
    mail: {
      sendMeetingReport: async () => ({ sent: true, messageId: 'mock-msg-1' }),
    },
    env: { ASSEMBLYAI_API_KEY: 'test-key-12345' },
    fetchImpl: mockFetch,
    pollIntervalMs: 10,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const login = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@celestibia.com', password: 'AdminPassword123!' }),
    }).then((r) => r.json());

    // Admin AI config save
    const saveAi = await fetch(`${base}/v1/admin/ai`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ apiKey: 'test-key-12345', model: 'claude-haiku-4-5-20251001', autoTranscribe: false }),
    }).then((r) => r.json());
    assert.equal(saveAi.ok, true);
    assert.equal(saveAi.ai.configured, true);

    // Upload a recording
    const init = await fetch(`${base}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ platform: 'meet', title: 'AWS Migration Discussion' }),
    }).then((r) => r.json());
    const { url: partUrl } = await fetch(`${base}/v1/s3/multipart/part-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ key: init.key, uploadId: init.uploadId, partNumber: 1 }),
    }).then((r) => r.json());
    const putRes = await fetch(partUrl.replace('https://recaply.celestibia.com', base), {
      method: 'PUT',
      body: Buffer.from('WEBM_AUDIO_MOCK'),
    });
    await fetch(`${base}/v1/s3/multipart/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({
        key: init.key,
        uploadId: init.uploadId,
        parts: [{ PartNumber: 1, ETag: putRes.headers.get('ETag') }],
        metadata: { title: 'AWS Migration Discussion', platform: 'meet', durationSeconds: 185 },
      }),
    });

    // Run mocked AssemblyAI pipeline end-to-end
    const result = await mockedAi.processRecordingByKey(init.key, base);
    assert.equal(result.ok, true);
    assert.equal(result.report.keyDecisions[0], 'Finalize migration architecture.');
    assert.equal(result.utterances.length, 2);

    // Verify detail endpoint returns completed AI report & transcript
    const detail = await fetch(`${base}/v1/recordings/detail?key=${encodeURIComponent(init.key)}`, {
      headers: { Authorization: `Bearer ${login.token}` },
    }).then((r) => r.json());
    assert.equal(detail.recording.aiStatus, 'completed');
    assert.equal(detail.recording.aiReport.actionItems[0].task, 'Security review');
    assert.equal(detail.recording.transcriptUtterances[0].start, '00:02:15');

    // Verify speaker rename endpoint
    const renamed = await fetch(`${base}/v1/recordings/speakers`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ key: init.key, speakerMap: { 'Speaker A': 'Shitalkumar' } }),
    }).then((r) => r.json());
    assert.equal(renamed.ok, true);
    assert.equal(renamed.recording.speakerMap['Speaker A'], 'Shitalkumar');
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Security hardening: IDOR multipart block, JWT revocation on password reset, encrypted secrets, CORS, headers & rate limits', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recaply-sec-test-'));
  const storage = new LocalStorageAdapter({
    baseDir: path.join(tmpDir, 's3'),
    bucket: 'recaply-test-bucket',
    retentionDays: 7,
  });

  // Production must reject weak/missing JWT_SECRET
  assert.throws(
    () =>
      createApp({
        storage,
        env: { NODE_ENV: 'production', DATA_DIR: path.join(tmpDir, 'bad'), JWT_SECRET: 'short' },
      }),
    /JWT_SECRET/
  );

  const app = createApp({
    storage,
    env: {
      STORAGE_MODE: 'local',
      DATA_DIR: path.join(tmpDir, 'db'),
      APP_BASE_URL: 'https://recaply.celestibia.com',
      ADMIN_EMAIL: 'admin@celestibia.com',
      ADMIN_PASSWORD: 'AdminPassword123!',
      JWT_SECRET: 'super-strong-production-secret-key-64-chars-long-0123456789',
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Security headers + strict CORS reject untrusted origins
    const corsEvil = await fetch(`${base}/health`, {
      headers: { Origin: 'https://evil-phishing.example.com' },
    });
    assert.equal(corsEvil.headers.get('access-control-allow-origin'), null);
    assert.equal(corsEvil.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(corsEvil.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(corsEvil.headers.get('x-frame-options'), 'DENY');
    assert.ok(corsEvil.headers.get('content-security-policy')?.includes("default-src 'self'"));

    const corsGood = await fetch(`${base}/health`, {
      headers: { Origin: 'https://recaply.celestibia.com' },
    });
    assert.equal(corsGood.headers.get('access-control-allow-origin'), 'https://recaply.celestibia.com');

    // 2. Create Admin & Member
    const adminLogin = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@celestibia.com', password: 'AdminPassword123!' }),
    }).then((r) => r.json());

    const inv = await fetch(`${base}/v1/admin/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ name: 'Bob', email: 'bob@celestibia.com', role: 'member' }),
    }).then((r) => r.json());
    const invToken = new URL(inv.inviteUrl).searchParams.get('token');
    const bobJoin = await fetch(`${base}/v1/auth/complete-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invToken, name: 'Bob', password: 'BobPassword123!' }),
    }).then((r) => r.json());
    const bobOldToken = bobJoin.token;

    // 3. IDOR protection: Bob cannot touch Admin's multipart upload session or S3 key
    const adminInit = await fetch(`${base}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ platform: 'meet', title: 'Private Executive Call' }),
    }).then((r) => r.json());

    const idorPart = await fetch(`${base}/v1/s3/multipart/part-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobOldToken}` },
      body: JSON.stringify({ key: adminInit.key, uploadId: adminInit.uploadId, partNumber: 1 }),
    });
    assert.equal(idorPart.status, 403, 'Cross-user part-url must be blocked with 403');

    const idorAbort = await fetch(`${base}/v1/s3/multipart/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobOldToken}` },
      body: JSON.stringify({ key: adminInit.key, uploadId: adminInit.uploadId }),
    });
    assert.equal(idorAbort.status, 403, 'Cross-user abort must be blocked with 403');

    // 4. Encrypted secrets at rest in SQLite app_settings
    await fetch(`${base}/v1/admin/ai`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ apiKey: 'raw-secret-assembly-key-999' }),
    });
    const rawAiRow = app.locals.db.prepare(`SELECT value FROM app_settings WHERE key = 'ai'`).get();
    assert.ok(!rawAiRow.value.includes('raw-secret-assembly-key-999'), 'API key must be encrypted at rest');
    assert.ok(rawAiRow.value.includes('enc:v1:'), 'AES-256-GCM envelope expected');

    // 5. JWT revocation: resetting Bob's password immediately invalidates bobOldToken
    const overview = await fetch(`${base}/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    const bobRow = overview.users.find((u) => u.email === 'bob@celestibia.com');

    await fetch(`${base}/v1/admin/users/${bobRow.id}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ tempPassword: 'BobNewPassword456!' }),
    });

    const staleReq = await fetch(`${base}/v1/auth/me`, {
      headers: { Authorization: `Bearer ${bobOldToken}` },
    });
    assert.equal(staleReq.status, 401, 'Old JWT must be rejected immediately after password reset');

    // 6. Rate limiting on forgot-password blocks excessive bursts with 429
    let got429 = false;
    for (let i = 0; i < 7; i++) {
      const r = await fetch(`${base}/v1/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@celestibia.com' }),
      });
      if (r.status === 429) got429 = true;
    }
    assert.equal(got429, true, 'Forgot-password rate limiter should trigger HTTP 429');
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Admin can edit member details (name, email, role, status) and delete members safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recaply-admin-users-'));
  const storage = new LocalStorageAdapter({
    baseDir: path.join(tmpDir, 'store'),
    bucket: 'recaply-test',
    retentionDays: 7,
  });
  const app = createApp({
    storage,
    env: {
      STORAGE_MODE: 'local',
      DATA_DIR: path.join(tmpDir, 'db'),
      ADMIN_EMAIL: 'admin@celestibia.com',
      ADMIN_PASSWORD: 'AdminPassword123!',
      JWT_SECRET: 'test-admin-users-secret-key-at-least-24-chars',
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const adminLogin = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@celestibia.com', password: 'AdminPassword123!' }),
    }).then((r) => r.json());

    // Invite & activate Carol
    const inv = await fetch(`${base}/v1/admin/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ name: 'Carol Old', email: 'carol@celestibia.com', role: 'member' }),
    }).then((r) => r.json());
    const invToken = new URL(inv.inviteUrl).searchParams.get('token');
    const carolJoin = await fetch(`${base}/v1/auth/complete-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invToken, name: 'Carol Old', password: 'CarolPassword123!' }),
    }).then((r) => r.json());

    // Carol uploads a recording
    const initRes = await fetch(`${base}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${carolJoin.token}` },
      body: JSON.stringify({ platform: 'meet', title: 'Carol Sprint Call' }),
    }).then((r) => r.json());
    const partUrlRes = await fetch(`${base}/v1/s3/multipart/part-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${carolJoin.token}` },
      body: JSON.stringify({ key: initRes.key, uploadId: initRes.uploadId, partNumber: 1 }),
    }).then((r) => r.json());
    const putRes = await fetch(partUrlRes.url, { method: 'PUT', body: Buffer.from('test-video-bytes') });
    assert.equal(putRes.status, 200);
    const etag = putRes.headers.get('ETag');
    const completeRes = await fetch(`${base}/v1/s3/multipart/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${carolJoin.token}` },
      body: JSON.stringify({
        key: initRes.key,
        uploadId: initRes.uploadId,
        parts: [{ PartNumber: 1, ETag: etag }],
        metadata: { title: 'Carol Sprint Call', durationSeconds: 12 },
      }),
    }).then((r) => r.json());
    assert.equal(completeRes.ok, true);

    // Self-protection: Admin cannot demote or delete own account
    const selfDemote = await fetch(`${base}/v1/admin/users/${adminLogin.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(selfDemote.status, 400);

    const selfDelete = await fetch(`${base}/v1/admin/users/${adminLogin.user.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    });
    assert.equal(selfDelete.status, 400);

    // Duplicate email rejected with 409
    const dupEmail = await fetch(`${base}/v1/admin/users/${carolJoin.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ email: 'admin@celestibia.com' }),
    });
    assert.equal(dupEmail.status, 409);

    // Edit Carol's name, email, and role
    const editRes = await fetch(`${base}/v1/admin/users/${carolJoin.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ name: 'Carol Updated', email: 'carol.new@celestibia.com', role: 'admin' }),
    }).then((r) => r.json());
    assert.equal(editRes.ok, true);
    assert.equal(editRes.user.name, 'Carol Updated');
    assert.equal(editRes.user.email, 'carol.new@celestibia.com');
    assert.equal(editRes.user.role, 'admin');

    // Recording owner metadata synced to updated name & email
    const adminRecs = await fetch(`${base}/v1/admin/recordings`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    const carolRec = adminRecs.recordings.find((r) => r.key === initRes.key);
    assert.equal(carolRec.organizer, 'Carol Updated');
    assert.equal(carolRec.ownerEmail, 'carol.new@celestibia.com');

    // Delete Carol (and her recordings)
    const delRes = await fetch(`${base}/v1/admin/users/${carolJoin.user.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deletedRecordings, 1);

    // Carol's token is immediately invalid & she no longer appears in overview or recordings
    const carolMe = await fetch(`${base}/v1/auth/me`, {
      headers: { Authorization: `Bearer ${carolJoin.token}` },
    });
    assert.equal(carolMe.status, 401);

    const afterOverview = await fetch(`${base}/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(afterOverview.users.some((u) => u.id === carolJoin.user.id), false);
    assert.equal(afterOverview.stats.totalRecordings, 0);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Google Calendar Sync: encrypted OAuth config, connect/callback, upcoming events, auto-match & auto-share', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recaply-gcal-test-'));
  const storage = new LocalStorageAdapter({
    baseDir: path.join(tmpDir, 'store'),
    bucket: 'recaply-test',
    retentionDays: 7,
  });
  const db = createDb(path.join(tmpDir, 'db', 'recaply.sqlite'));
  const jwtSecret = 'test-gcal-secret-key-at-least-24-chars-long';
  const now = Date.now();

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'ya29.mock-access-token',
          refresh_token: '1//mock-refresh-token-xyz',
          expires_in: 3600,
        }),
      };
    }
    if (u.includes('googleapis.com/oauth2/v2/userinfo')) {
      return { ok: true, status: 200, json: async () => ({ email: 'admin@celestibia.com' }) };
    }
    if (u.includes('googleapis.com/calendar/v3/calendars/primary/events')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: 'evt-aws-001',
              status: 'confirmed',
              summary: 'AWS Migration Kickoff',
              start: { dateTime: new Date(now - 5 * 60 * 1000).toISOString() },
              end: { dateTime: new Date(now + 45 * 60 * 1000).toISOString() },
              hangoutLink: 'https://meet.google.com/abc-defg-hij',
              organizer: { displayName: 'Recaply Admin', email: 'admin@celestibia.com' },
              attendees: [
                { email: 'admin@celestibia.com', displayName: 'Recaply Admin', responseStatus: 'accepted', self: true },
                { email: 'priya@celestibia.com', displayName: 'Priya Sharma', responseStatus: 'accepted' },
                { email: 'client@external.io', displayName: 'External Client', responseStatus: 'accepted' },
                { email: 'declined@celestibia.com', displayName: 'Busy Dev', responseStatus: 'declined' },
              ],
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected external fetch: ${u}`);
  };

  const calendarService = createGoogleCalendarService({
    db,
    publicBaseUrl: 'https://recaply.celestibia.com',
    encryptionSecret: jwtSecret,
    fetchImpl: mockFetch,
  });

  const app = createApp({
    storage,
    db,
    calendarService,
    env: {
      STORAGE_MODE: 'local',
      DATA_DIR: path.join(tmpDir, 'db'),
      ADMIN_EMAIL: 'admin@celestibia.com',
      ADMIN_PASSWORD: 'AdminPassword123!',
      JWT_SECRET: jwtSecret,
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const adminLogin = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@celestibia.com', password: 'AdminPassword123!' }),
    }).then((r) => r.json());

    // 1. Admin configures Google Calendar OAuth credentials (secret stored encrypted)
    const saveCfg = await fetch(`${base}/v1/admin/google-calendar`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({
        clientId: '123456.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-super-secret-value-999',
        internalDomain: 'celestibia.com',
        defaultEmailPolicy: 'internal',
        autoMatchMeetings: true,
        autoShareInternal: true,
      }),
    }).then((r) => r.json());
    assert.equal(saveCfg.ok, true);
    assert.equal(saveCfg.googleCalendar.configured, true);

    const rawSetting = db.prepare(`SELECT value FROM app_settings WHERE key = 'google_calendar'`).get();
    assert.ok(!rawSetting.value.includes('GOCSPX-super-secret-value-999'), 'Client secret must be encrypted at rest');
    assert.ok(rawSetting.value.includes('enc:v1:'));

    // 2. Start OAuth flow & simulate callback
    const conn = await fetch(`${base}/v1/integrations/google-calendar/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.ok(conn.authUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
    const stateParam = new URL(conn.authUrl).searchParams.get('state');

    const cbRes = await fetch(
      `${base}/v1/integrations/google-calendar/callback?code=mock-auth-code&state=${encodeURIComponent(stateParam)}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get('location'), '/?calendar=connected');

    const rawTok = db.prepare(`SELECT refresh_token FROM user_calendar_tokens WHERE user_id = ?`).get(adminLogin.user.id);
    assert.ok(rawTok.refresh_token.startsWith('enc:v1:'), 'Refresh token must be encrypted at rest');

    // 3. Upcoming meetings endpoint works
    const upcoming = await fetch(`${base}/v1/integrations/google-calendar/upcoming`, {
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(upcoming.connected, true);
    assert.equal(upcoming.events.length, 1);
    assert.equal(upcoming.events[0].title, 'AWS Migration Kickoff');

    // 4. Completing a recording auto-matches Calendar title, attendees & internal share
    const initRes = await fetch(`${base}/v1/s3/multipart/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ platform: 'meet', title: 'Meeting Dec 25, 11:00 PM' }),
    }).then((r) => r.json());
    const partUrlRes = await fetch(`${base}/v1/s3/multipart/part-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ key: initRes.key, uploadId: initRes.uploadId, partNumber: 1 }),
    }).then((r) => r.json());
    const putRes = await fetch(partUrlRes.url, { method: 'PUT', body: Buffer.from('mock-webm-data') });
    const etag = putRes.headers.get('ETag');

    const done = await fetch(`${base}/v1/s3/multipart/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({
        key: initRes.key,
        uploadId: initRes.uploadId,
        parts: [{ PartNumber: 1, ETag: etag }],
        metadata: {
          title: 'Meeting Dec 25, 11:00 PM',
          url: 'https://meet.google.com/abc-defg-hij',
          durationSeconds: 180,
          startedAt: new Date(now - 3 * 60 * 1000).toISOString(),
        },
      }),
    }).then((r) => r.json());

    assert.equal(done.ok, true);
    assert.equal(done.recording.title, 'AWS Migration Kickoff', 'Generic title should be replaced by Calendar event title');
    assert.equal(done.recording.calendarEventId, 'evt-aws-001');
    assert.equal(done.recording.calendarAttendees.length, 3, 'Declined guest must be excluded');
    assert.ok(done.recording.sharedWith.some((s) => s.email === 'priya@celestibia.com'), 'Internal teammate auto-shared');
    assert.ok(!done.recording.sharedWith.some((s) => s.email === 'client@external.io'), 'External client not auto-shared');

    // 5. Preferences update & disconnect
    const pref = await fetch(`${base}/v1/integrations/google-calendar/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminLogin.token}` },
      body: JSON.stringify({ autoEmailPolicy: 'all', autoShareAttendees: false }),
    }).then((r) => r.json());
    assert.equal(pref.status.autoEmailPolicy, 'all');
    assert.equal(pref.status.autoShareAttendees, false);

    const disc = await fetch(`${base}/v1/integrations/google-calendar`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminLogin.token}` },
    }).then((r) => r.json());
    assert.equal(disc.status.connected, false);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
