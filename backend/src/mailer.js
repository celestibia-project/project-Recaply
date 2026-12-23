import nodemailer from 'nodemailer';

function wrapEmailHtml({ heading, preheader, bodyHtml, ctaLabel, ctaUrl, footerNote }) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#F6F8FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #E5E7EB;border-radius:16px;overflow:hidden;">
    <div style="padding:22px 28px;border-bottom:1px solid #F1F5F9;display:flex;align-items:center;gap:10px;">
      <span style="display:inline-block;width:12px;height:12px;border-radius:999px;background:#1D63ED;"></span>
      <strong style="font-size:17px;color:#0F172A;letter-spacing:-0.02em;">Recaply</strong>
    </div>
    <div style="padding:28px;">
      <h1 style="margin:0 0 10px;font-size:20px;font-weight:700;color:#0F172A;">${heading}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#475569;line-height:1.6;">${preheader}</p>
      <div style="font-size:14px;color:#334155;line-height:1.65;">${bodyHtml}</div>
      ${
        ctaUrl
          ? `<div style="margin:24px 0 8px;">
               <a href="${ctaUrl}" style="display:inline-block;padding:12px 22px;background:#1D63ED;color:#FFFFFF;text-decoration:none;border-radius:10px;font-weight:600;font-size:14px;">${ctaLabel}</a>
             </div>
             <p style="margin:12px 0 0;font-size:12px;color:#64748B;word-break:break-all;">Or copy this link: ${ctaUrl}</p>`
          : ''
      }
    </div>
    <div style="padding:16px 28px;background:#F8FAFC;border-top:1px solid #F1F5F9;font-size:12px;color:#64748B;">
      ${footerNote || 'Sent by Recaply · Celestibia Meeting Workspace'}
    </div>
  </div>
</body>
</html>`;
}

export function createMailer({ db, env = process.env }) {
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
    const pass = stored.pass ?? env.SMTP_PASS ?? '';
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
      const next = {
        host: String(input.host || '').trim(),
        port: Number(input.port) || 587,
        secure: Boolean(input.secure),
        user: String(input.user || '').trim(),
        pass: input.pass ? String(input.pass) : prev.pass,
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
  };
}
