import nodemailer from 'nodemailer';
import { encryptSecret, decryptSecret } from './auth.js';

function escHtml(s = '') {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function buildMeetingReportEmailHtml({
  title,
  dateLabel,
  durationLabel,
  participantsCount,
  summary,
  participants = [],
  keyDecisions = [],
  actionItems = [],
  transcriptPreview = [],
  totalUtterances = 0,
  watchUrl,
  logoUrl = 'https://recaply.celestibia.com/logo.png',
}) {
  const participantsHtml = participants.length
    ? `<ul style="margin:8px 0 0;padding-left:20px;color:#1E293B;font-size:14px;line-height:1.7;">
        ${participants
          .map(
            (p) =>
              `<li>${escHtml(p.displayName || p.name || p.speaker)}${p.role && p.role !== 'Participant' ? ` — ${escHtml(p.role)}` : ''}</li>`
          )
          .join('')}
       </ul>`
    : '<p style="margin:6px 0 0;font-size:13.5px;color:#64748B;">Participants detected automatically from call audio.</p>';

  const decisionsHtml = keyDecisions.length
    ? `<ol style="margin:8px 0 0;padding-left:20px;color:#1E293B;font-size:14px;line-height:1.75;">
        ${keyDecisions.map((d) => `<li style="margin-bottom:4px;">${escHtml(d)}</li>`).join('')}
       </ol>`
    : '<p style="margin:6px 0 0;font-size:13.5px;color:#64748B;">No formal decisions recorded in this call.</p>';

  const actionsHtml = actionItems.length
    ? `<table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:13.5px;">
        <thead>
          <tr>
            <th style="text-align:left;padding:9px 8px;border-bottom:1px solid #E2E8F0;color:#0F172A;font-weight:700;">Task</th>
            <th style="text-align:left;padding:9px 8px;border-bottom:1px solid #E2E8F0;color:#0F172A;font-weight:700;">Owner</th>
            <th style="text-align:left;padding:9px 8px;border-bottom:1px solid #E2E8F0;color:#0F172A;font-weight:700;">Deadline</th>
          </tr>
        </thead>
        <tbody>
          ${actionItems
            .map(
              (a) => `<tr>
                <td style="padding:10px 8px;border-bottom:1px solid #F1F5F9;color:#1E293B;">${escHtml(a.task)}</td>
                <td style="padding:10px 8px;border-bottom:1px solid #F1F5F9;color:#334155;">${escHtml(a.owner || 'Unassigned')}</td>
                <td style="padding:10px 8px;border-bottom:1px solid #F1F5F9;color:#475569;white-space:nowrap;">${escHtml(a.deadline || 'TBD')}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`
    : '<p style="margin:6px 0 0;font-size:13.5px;color:#64748B;">No explicit action items assigned.</p>';

  const transcriptHtml = transcriptPreview.length
    ? `${transcriptPreview
        .map(
          (u) => `<div style="padding:12px 0;border-bottom:1px solid #F1F5F9;">
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <td style="font-size:13px;font-weight:600;color:#0F172A;">${escHtml(u.start)} — ${escHtml(u.displaySpeaker || u.speaker)}</td>
                <td style="text-align:right;font-size:12px;color:#64748B;font-family:ui-monospace,Menlo,monospace;">${escHtml(u.end)}</td>
              </tr>
            </table>
            <p style="margin:6px 0 0;font-size:13.5px;color:#334155;line-height:1.55;">${escHtml(u.text)}</p>
          </div>`
        )
        .join('')}
       ${
         totalUtterances > transcriptPreview.length
           ? `<p style="margin:12px 0 0;font-size:12.5px;color:#64748B;">Showing first ${transcriptPreview.length} of ${totalUtterances} transcript segments. Open Recaply to read, search, or export the full transcript as PDF.</p>`
           : ''
       }`
    : '';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#F6F8FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:18px;overflow:hidden;">
    <div style="padding:24px 28px 18px;border-bottom:1px solid #F1F5F9;">
      <table style="width:100%;border-collapse:collapse;">
        <tr>
          <td style="vertical-align:middle;">
            <img src="${escHtml(logoUrl)}" width="28" height="28" alt="Recaply" style="width:28px;height:28px;border-radius:7px;vertical-align:middle;margin-right:9px;display:inline-block;" />
            <span style="font-size:15px;font-weight:700;color:#0F172A;vertical-align:middle;">Recaply — Meeting Report</span>
          </td>
          <td style="text-align:right;vertical-align:middle;">
            <span style="display:inline-block;padding:4px 12px;border-radius:999px;background:#ECFDF5;color:#047857;font-size:12px;font-weight:600;">Completed</span>
          </td>
        </tr>
      </table>
      <h1 style="margin:12px 0 4px;font-size:22px;font-weight:700;color:#0F172A;letter-spacing:-0.02em;">${escHtml(title)}</h1>
      <div style="font-size:13px;color:#64748B;">${escHtml(dateLabel)} · ${escHtml(durationLabel)} · ${participantsCount} participant${participantsCount === 1 ? '' : 's'}</div>
    </div>

    <div style="padding:24px 28px;">
      <h2 style="margin:0 0 8px;font-size:15px;font-weight:700;color:#0F172A;">Meeting summary</h2>
      <p style="margin:0 0 22px;font-size:14px;color:#334155;line-height:1.65;">${escHtml(summary)}</p>

      <h2 style="margin:0 0 6px;font-size:15px;font-weight:700;color:#0F172A;">Participants</h2>
      <div style="margin-bottom:22px;">${participantsHtml}</div>

      <h2 style="margin:0 0 6px;font-size:15px;font-weight:700;color:#0F172A;">Key decisions</h2>
      <div style="margin-bottom:22px;">${decisionsHtml}</div>

      <h2 style="margin:0 0 6px;font-size:15px;font-weight:700;color:#0F172A;">Action items</h2>
      <div style="margin-bottom:24px;">${actionsHtml}</div>

      ${
        transcriptHtml
          ? `<h2 style="margin:0 0 4px;font-size:15px;font-weight:700;color:#0F172A;">Full transcript</h2>
             <div style="margin-bottom:22px;">${transcriptHtml}</div>`
          : ''
      }

      ${
        watchUrl
          ? `<div style="margin:20px 0 6px;">
               <a href="${watchUrl}" style="display:inline-block;padding:12px 22px;background:#1D63ED;color:#FFFFFF;text-decoration:none;border-radius:10px;font-weight:600;font-size:14px;">Watch Video &amp; View Full Transcript →</a>
             </div>`
          : ''
      }
    </div>

    <div style="padding:14px 28px;background:#F8FAFC;border-top:1px solid #F1F5F9;font-size:12px;color:#64748B;">
      Generated automatically by Recaply · Video retained securely for 7 days · PDF export &amp; searchable transcript available in workspace
    </div>
  </div>
</body>
</html>`;
}

function wrapEmailHtml({ heading, preheader, bodyHtml, ctaLabel, ctaUrl, footerNote, logoUrl = 'https://recaply.celestibia.com/logo.png' }) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#F6F8FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:16px;overflow:hidden;">
    <div style="padding:20px 28px;border-bottom:1px solid #F1F5F9;">
      <img src="${escHtml(logoUrl)}" width="28" height="28" alt="Recaply" style="width:28px;height:28px;border-radius:7px;vertical-align:middle;margin-right:10px;display:inline-block;" />
      <strong style="font-size:17px;color:#0F172A;letter-spacing:-0.02em;vertical-align:middle;">Recaply</strong>
    </div>
    <div style="padding:28px;">
      <h1 style="margin:0 0 10px;font-size:20px;font-weight:700;color:#0F172A;">${escHtml(heading)}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#475569;line-height:1.6;">${escHtml(preheader)}</p>
      <div style="font-size:14px;color:#334155;line-height:1.65;">${bodyHtml}</div>
      ${
        ctaUrl
          ? `<div style="margin:24px 0 8px;">
               <a href="${escHtml(ctaUrl)}" style="display:inline-block;padding:12px 22px;background:#1D63ED;color:#FFFFFF;text-decoration:none;border-radius:10px;font-weight:600;font-size:14px;">${escHtml(ctaLabel)}</a>
             </div>
             <p style="margin:12px 0 0;font-size:12px;color:#64748B;word-break:break-all;">Or copy this link: ${escHtml(ctaUrl)}</p>`
          : ''
      }
    </div>
    <div style="padding:16px 28px;background:#F8FAFC;border-top:1px solid #F1F5F9;font-size:12px;color:#64748B;">
      ${escHtml(footerNote || 'Sent by Recaply · Celestibia Meeting Workspace')}
    </div>
  </div>
</body>
</html>`;
}

export function createMailer({ db, env = process.env, encryptionSecret = '' }) {
  function getStoredSmtp() {
    try {
      const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'smtp'`).get();
      if (row?.value) return JSON.parse(row.value);
    } catch {
      // fall through to env
    }
    return null;
  }

  function getConfig() {
    const stored = getStoredSmtp() || {};
    const host = stored.host || env.SMTP_HOST || '';
    const port = Number(stored.port || env.SMTP_PORT || 587);
    const user = stored.user ?? env.SMTP_USER ?? '';
    const rawPass = stored.pass ?? env.SMTP_PASS ?? '';
    const pass = encryptionSecret ? decryptSecret(rawPass, encryptionSecret) : rawPass;
    const from = stored.from || env.SMTP_FROM || 'Recaply <noreply@celestibia.com>';
    const secure =
      typeof stored.secure === 'boolean'
        ? stored.secure
        : String(env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
    return { host, port, user, pass, from, secure };
  }

  function buildTransporter(cfg) {
    if (!cfg.host) return null;
    return nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
    });
  }

  function logEmail({ to, subject, kind, status, detail }) {
    try {
      db.prepare(
        `INSERT INTO email_logs (to_email, subject, kind, status, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(to, subject, kind, status, detail || '', new Date().toISOString());
    } catch {
      // non-fatal
    }
  }

  async function send({ to, subject, kind, heading, preheader, bodyHtml, ctaLabel, ctaUrl, footerNote }) {
    const cfg = getConfig();
    const transporter = buildTransporter(cfg);
    const html = wrapEmailHtml({ heading, preheader, bodyHtml, ctaLabel, ctaUrl, footerNote });

    if (!transporter) {
      logEmail({
        to,
        subject,
        kind,
        status: 'pending_smtp',
        detail: ctaUrl || 'Configure SMTP in Team & Admin → Email Settings',
      });
      return { sent: false, reason: 'SMTP not configured yet (configure in Team & Admin → Email Settings)' };
    }

    try {
      const info = await transporter.sendMail({ from: cfg.from, to, subject, html });
      logEmail({ to, subject, kind, status: 'sent', detail: info.messageId || 'ok' });
      return { sent: true, messageId: info.messageId };
    } catch (err) {
      logEmail({ to, subject, kind, status: 'failed', detail: err.message });
      return { sent: false, reason: err.message };
    }
  }

  return {
    get configured() {
      return Boolean(getConfig().host);
    },
    getPublicConfig() {
      const c = getConfig();
      return {
        host: c.host,
        port: c.port,
        secure: c.secure,
        user: c.user,
        hasPassword: Boolean(c.pass),
        from: c.from,
        configured: Boolean(c.host),
      };
    },
    saveConfig(input = {}) {
      const prev = getConfig();
      const plainPass = input.pass ? String(input.pass) : prev.pass;
      const next = {
        host: String(input.host || '').trim(),
        port: Number(input.port) || 587,
        secure: Boolean(input.secure),
        user: String(input.user || '').trim(),
        pass: encryptionSecret ? encryptSecret(plainPass, encryptionSecret) : plainPass,
        from: String(input.from || '').trim() || 'Recaply <noreply@celestibia.com>',
      };
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('smtp', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(JSON.stringify(next), new Date().toISOString());
      return this.getPublicConfig();
    },
    async sendTestEmail(to) {
      return send({
        to,
        kind: 'smtp_test',
        subject: 'Recaply SMTP configuration verified',
        heading: 'Email delivery is working!',
        preheader: 'Your Recaply workspace can now send user invitations, password resets, and recording notifications.',
        bodyHtml: '<p>This test email confirms your SMTP settings on <strong>recaply.celestibia.com</strong> are active.</p>',
      });
    },
    async sendInvite({ to, name, invitedBy, inviteUrl, expiryHours = 48 }) {
      return send({
        to,
        kind: 'invite',
        subject: `You're invited to join Recaply`,
        heading: `Welcome to Recaply, ${name || 'there'}`,
        preheader: `${invitedBy} invited you to join the Celestibia Recaply meeting workspace.`,
        bodyHtml: `<p>Click below to set your password and activate your account. Once signed in, you can download the latest Recaply Chrome extension directly from your Home screen.</p>
                   <p style="margin-top:12px;"><strong>Time frame:</strong> This invitation link is valid for <strong>${expiryHours} hours</strong>.</p>`,
        ctaLabel: 'Set Password & Join Recaply',
        ctaUrl: inviteUrl,
        footerNote: `Invitation expires in ${expiryHours} hours.`,
      });
    },
    async sendPasswordReset({ to, name, resetUrl, expiryMinutes = 60 }) {
      return send({
        to,
        kind: 'password_reset',
        subject: 'Reset your Recaply password',
        heading: 'Password reset request',
        preheader: `Hi ${name || 'there'}, a password reset was requested for your Recaply account.`,
        bodyHtml: `<p>Click the button below to choose a new password.</p>
                   <p style="margin-top:12px;"><strong>Time frame:</strong> This reset link expires in <strong>${expiryMinutes} minutes</strong>.</p>`,
        ctaLabel: 'Reset Password',
        ctaUrl: resetUrl,
        footerNote: `Link expires in ${expiryMinutes} minutes.`,
      });
    },
    async sendRecordingShared({ to, sharedBy, title, watchUrl, daysLeft = 7 }) {
      return send({
        to,
        kind: 'recording_shared',
        subject: `${sharedBy} shared a meeting recording: ${title}`,
        heading: 'A recording was shared with you',
        preheader: `${sharedBy} shared "${title}" with you on Recaply.`,
        bodyHtml: `<p>Watch the recording, review notes, and leave timestamped comments for your team.</p>
                   <p style="margin-top:12px;"><strong>Retention window:</strong> Available for the next <strong>${daysLeft} day${daysLeft === 1 ? '' : 's'}</strong>.</p>`,
        ctaLabel: 'Watch Recording',
        ctaUrl: watchUrl,
      });
    },
    async sendExpiryReminder({ to, name, title, watchUrl, hoursLeft = 24 }) {
      return send({
        to,
        kind: 'expiry_reminder',
        subject: `Expiring soon (${hoursLeft}h left): ${title}`,
        heading: 'Recording expiring soon',
        preheader: `Hi ${name || 'there'}, your meeting recording "${title}" will be automatically deleted in ~${hoursLeft} hours.`,
        bodyHtml: `<p>Recaply keeps recordings for 7 days. Download a copy now if you need to keep it permanently.</p>`,
        ctaLabel: 'Open & Download Recording',
        ctaUrl: watchUrl,
      });
    },
    async sendMeetingReport(payload) {
      const { to, title, dateLabel } = payload;
      const subject = `Recaply Meeting Report: ${title} (${dateLabel})`;
      const cfg = getConfig();
      const transporter = buildTransporter(cfg);
      const html = buildMeetingReportEmailHtml(payload);

      if (!transporter) {
        logEmail({
          to,
          subject,
          kind: 'meeting_report',
          status: 'pending_smtp',
          detail: payload.watchUrl || 'Configure SMTP in Team & Admin',
        });
        return { sent: false, reason: 'SMTP not configured yet' };
      }
      try {
        const info = await transporter.sendMail({ from: cfg.from, to, subject, html });
        logEmail({ to, subject, kind: 'meeting_report', status: 'sent', detail: info.messageId || 'ok' });
        return { sent: true, messageId: info.messageId };
      } catch (err) {
        logEmail({ to, subject, kind: 'meeting_report', status: 'failed', detail: err.message });
        return { sent: false, reason: err.message };
      }
    },
  };
}
