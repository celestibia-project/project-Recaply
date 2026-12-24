import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  detectPlatformFromUrl,
  extractMeetingLinksFromText,
  formatDuration,
  formatBytes,
} from '../src/lib/platforms.js';
import { parseGmailMessage, parseCalendarEvent } from '../src/lib/gmail.js';

const extRoot = path.resolve(import.meta.dirname, '..');

test('detectPlatformFromUrl identifies Google Meet, Zoom Web, and Teams', () => {
  assert.equal(detectPlatformFromUrl('https://meet.google.com/abc-defg-hij')?.platform, 'meet');
  assert.equal(detectPlatformFromUrl('https://us06web.zoom.us/wc/892410293/join')?.platform, 'zoom');
  assert.equal(detectPlatformFromUrl('https://us06web.zoom.us/j/892410293')?.meetingCode, '892410293');
  assert.equal(detectPlatformFromUrl('https://teams.microsoft.com/v2/meet/19a4f')?.platform, 'teams');
  assert.equal(detectPlatformFromUrl('https://github.com/org/repo'), null);
});

test('extractMeetingLinksFromText deduplicates invites across platforms', () => {
  const emailBody = `
    Join Google Meet: https://meet.google.com/kqx-wrmn-zpa.
    Duplicate link: https://meet.google.com/kqx-wrmn-zpa
    Backup Zoom: https://us05web.zoom.us/j/9876543210
  `;
  const links = extractMeetingLinksFromText(emailBody);
  assert.equal(links.length, 2);
  assert.equal(links[0].platform, 'meet');
  assert.equal(links[1].platform, 'zoom');
});

test('parseGmailMessage extracts invite metadata from MIME payload', () => {
  const encoded = Buffer.from('Please join https://meet.google.com/xyz-abcd-efg at 2pm').toString('base64url');
  const parsed = parseGmailMessage({
    id: 'msg123',
    payload: {
      headers: [
        { name: 'Subject', value: 'Invitation: Q4 Architecture Review' },
        { name: 'From', value: 'Priya Sharma <priya@acme.io>' },
        { name: 'To', value: 'alex@acme.io, marcus@acme.io' },
        { name: 'Date', value: 'Wed, 23 Dec 2026 10:00:00 +0000' },
      ],
      body: { data: encoded },
    },
  });
  assert.equal(parsed.title, 'Q4 Architecture Review');
  assert.equal(parsed.platform, 'meet');
  assert.equal(parsed.organizer, 'priya@acme.io');
  assert.equal(parsed.meetingCode, 'xyz-abcd-efg');
  assert.ok(parsed.attendees.includes('alex@acme.io'));
});

test('parseCalendarEvent parses Zoom link from description', () => {
  const evt = parseCalendarEvent({
    id: 'evt99',
    summary: 'Client Onboarding',
    organizer: { email: 'sara@client.co' },
    attendees: [{ email: 'alex@acme.io' }],
    description: 'Join Zoom: https://us06web.zoom.us/wc/555123456/join',
    start: { dateTime: '2026-12-23T16:00:00Z' },
  });
  assert.equal(evt.platform, 'zoom');
  assert.equal(evt.title, 'Client Onboarding');
  assert.equal(evt.meetingCode, '555123456');
});

test('formatters produce consistent tabular outputs', () => {
  assert.equal(formatDuration(872), '00:14:32');
  assert.equal(formatBytes(15 * 1024 * 1024), '15.0 MB');
});

test('manifest.json is valid MV3 and all referenced files exist', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const filesToCheck = [
    ...Object.values(manifest.icons),
    manifest.action.default_popup,
    manifest.options_page,
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap((c) => c.js),
    'src/offscreen/offscreen.html',
    'src/offscreen/offscreen.js',
    'src/offscreen/rnnoise-worklet.js',
    'src/offscreen/vendor/rnnoise.js',
    'src/offscreen/vendor/rnnoise.wasm',
  ];

  for (const rel of filesToCheck) {
    assert.ok(fs.existsSync(path.join(extRoot, rel)), `Missing file referenced in manifest: ${rel}`);
  }
  assert.ok(manifest.permissions.includes('desktopCapture'), 'desktopCapture permission required for screen sharing');
  assert.ok(manifest.permissions.includes('scripting'), 'scripting permission required for already-open meeting tabs');
  assert.ok(
    manifest.content_security_policy?.extension_pages?.includes("'wasm-unsafe-eval'"),
    'wasm-unsafe-eval CSP required for RNNoise AudioWorklet'
  );
});
