import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { LocalStorageAdapter, buildObjectKey } from '../src/storage.js';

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
    assert.equal(extLatest.version, '2.1.2');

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
