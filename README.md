<p align="center">
  <img src="./assets/recaply-logo-hd.png" alt="Recaply Logo" width="84" />
</p>

<h1 align="center">Recaply</h1>

<p align="center">
  <strong>Bot-Free Chrome Extension Meeting Recorder, Team Workspace &amp; AI Meeting Reports with AWS S3 Multipart Streaming and 7-Day Auto-Retention</strong>
</p>

<p align="center">
  Production Deployment: <a href="https://recaply.celestibia.com">https://recaply.celestibia.com</a> · Extension Version: <code>v2.2.2</code>
</p>

---

## 1. Business Use Case

Modern teams run daily engineering standups, client onboarding sessions, architecture reviews, and sales demos across **Google Meet**, **Zoom Web**, and **Microsoft Teams**. Existing third-party recorders have three major drawbacks for organizations:

1. **Intrusive Meeting Bots:** External SaaS tools inject an obvious `"AI Notetaker"` bot into client calls, creating friction and privacy concerns.
2. **Data Residency & Retention Risk:** Recordings live on third-party clouds indefinitely, raising compliance and confidentiality risks.
3. **Fragmented Distribution & Cost:** Per-seat SaaS pricing scales quickly, and teams lack centralized user management and access controls.

### How Recaply Solves This
- **100% Bot-Free Capture:** Runs directly inside Chrome (Manifest V3), recording **Entire Screen / Shared Windows** or **Meeting Tabs**, digital teammates' audio (even over headphones), and an AI-denoised, meeting-mute-synced microphone—with zero bots joining the call and zero overlays burned into the video.
- **Automatic AI Transcription & Executive Meeting Reports:** As soon as a call ends, Recaply automatically transcribes the recording with speaker diarization + custom company/product vocabulary (`Endovantone`, `AWS`, `EKS`, `RDS`, etc.), generates a structured **Recaply — Meeting Report** (Summary, Participants, Key Decisions, Action Items table, and clickable 25–30s Full Transcript with PDF export), and emails it automatically with the Recaply logo.
- **Company-Owned Private AWS S3 Vault:** Recordings stream directly from Chrome into your private AWS S3 bucket using short-lived presigned multipart URLs, receive lossless server-side `ffmpeg` WebM seek/duration remuxing, and auto-delete after 7 days via S3 Lifecycle Policy.
- **Invite-Only Team Workspace & Role-Based Governance:** Administrators invite users via expiring email links (48 hours), track invite acceptance and live Chrome extension usage, reset user passwords, configure SMTP and AI/vocabulary settings directly from the UI, and review all team recordings. Members only see their own calls and calls explicitly shared with them.
- **Zero Chrome Web Store Friction:** A pinned RSA extension key (`manifest.json`) guarantees one permanent Extension ID across updates, while the server packages the latest `.zip` and alerts users automatically when a new release is deployed.

---

## 2. Core Features

### Chrome Extension (`extension/` — Manifest V3, `v2.2.2`)
- **Multi-Platform Support:** Google Meet (`meet.google.com`), Zoom Web (`*.zoom.us/wc/*`, `*.zoom.us/j/*`), and Microsoft Teams (`teams.microsoft.com`, `teams.live.com`).
- **Dual Capture Modes:**
  - **Full Screen / Share (`desktopCapture` + digital tab audio):** Captures your entire shared screen, slides, or desktop apps at 1080p **while** pulling 100% digital meeting audio from your Chrome call tab (or System Audio for native desktop apps).
  - **Meeting Tab Only (`tabCapture`):** 1-click capture of the active meeting tab.
- **AI Neural Noise Cancellation & Guaranteed Mute Sync:**
  - Bundled **RNNoise WASM** (`@jitsi/rnnoise-wasm`, 48 kHz `AudioWorklet`) strips room hum, AC/fan noise, typing, and background chatter while preserving clear speech.
  - Combines a `MAIN`-world WebRTC outbound audio hook (`mic-hook-main.js`) + `chrome.scripting` injection on already-open tabs + DOM mute watchers so muting in Meet/Zoom/Teams hard-mutes the recorded mic immediately (fail-closed in lobbies/post-call).
  - Dedicated **Headset Microphone Picker** (`src/mic/mic.html`) + `-1.7 dB` peak safety headroom limiter (prevents `0 dB` digital clipping).
- **Live Participant Capture & Auto-Stop on Call End:** Passively captures real call participant names from Meet/Zoom/Teams for accurate AI reports, and automatically mutes & stops recording 2 seconds after leaving a call (*"You've left the meeting"*).
- **Lightweight Low-CPU Encoding:** Hardware-friendly **VP8** (`video/webm;codecs=vp8,opus`, 24 fps, `1.8 Mbps`) keeps Chrome fast and responsive on multi-user video calls.
- **Clean Video & Truthful Live Meters:** Floating pre-meeting prompt auto-hides the instant recording starts; popup displays true live `Team` (blue) + `Mic` (green) audio bars and `Mic Muted (Synced)` status.
- **Resilient S3 Multipart Streaming:** Buffers WebM chunks in IndexedDB as a crash fail-safe and streams 5 MB parts directly to S3 with retry logic.
- **Seamless 2-Way Web Auth Sync & Auto-Update Alerts:** Logging into `https://recaply.celestibia.com` automatically authenticates the extension (and vice versa); pinned Extension ID ensures clean updates without duplicates.

### Hosted Web App, AI Meeting Reports & Admin Panel (`backend/public/`)
- **Email & Password Authentication:** Invite-only workspace with `/set-password` (48h expiry) and `/forgot-password` / `/reset-password` (60m expiry) flows.
- **Home Hub & Time-Aware Greeting:** Persistent header (`Good morning/afternoon/evening, <Name>`), latest extension download card, and recent recordings.
- **Your Recordings & Shared with me:** Searchable, platform-filterable lists isolated strictly by user ownership and share permissions, with live `AI Report` / `Transcribing…` status pills.
- **Custom Branded 16:9 Media Player + Lossless S3 Seeking:** Blue progress scrubber backed by server-side `ffmpeg -fflags +genpts -c copy` remuxing (valid `Duration` & seek cues on every S3 file), `-5s` / `+5s` skip, `1x–2x` speed toggle, audio-only stage, Notes, Comments, Action Items, and split Share + Copy Link (`/r/:shareToken`).
- **Automatic Recaply — Meeting Report (`AI Report` tab & Branded Email):**
  - Powered by **AssemblyAI Pre-Recorded Transcription** (`speaker_labels`, auto language detection, `word_boost`) + **AssemblyAI LLM Gateway** (`gemma-4-31b` default on Free Plan with `qwen3.5-4b-32k-fast` fallback; switchable to `Claude Haiku 4.5` / `Gemini 2.5 Flash` or AWS Bedrock in the future).
  - Structured executive layout: **Meeting summary**, **Participants** (with 1-click inline speaker rename across the entire report & transcript), numbered **Key decisions**, 3-column **Action items** table (**Task | Owner | Deadline**), and **Full transcript** split into clean ~25–30s clickable, searchable segments.
  - **1-Click PDF Export** (`@media print` clean report sheet), **Email Report**, and **Regenerate**.
  - Automatically emails the formatted **Recaply — Meeting Report** (with HD Recaply logo and local timezone date) via configured SMTP upon completion.
- **Admin Governance (`Team & Admin` + `All Team Recordings`):**
  - Invite team members (`Admin` / `Member`), track invite acceptance, last login, live **Extension Active (`v2.2.2`)** heartbeats, and recording counts.
  - Admin **Reset Password** modal (60-minute email link or temporary password).
  - **All Team Recordings** view across the entire organization.
  - Built-in **Email & SMTP Settings** + **AI Meeting Notes & Transcription (AssemblyAI)** settings (API key, model selector, **Custom Vocabulary & Product Names**, auto-transcribe & auto-email toggles, live connection test) + Email Logs.

---

## 3. System Architecture

```mermaid
flowchart LR
  subgraph Chrome["User Browser (Chrome MV3 Extension v2.2.2)"]
    CS["Content Scripts\n(mic-hook-main.js + meeting-dock.js + web-sync.js)"]
    SW["Service Worker\n(desktopCapture/tabCapture, Mute Sync, Auth)"]
    OF["Offscreen Document\n(RNNoise WASM Denoiser, VP8 Recorder, IndexedDB)"]
    POP["Popup UI\n(Screen/Tab Mode, Live Meters & Controls)"]
  end

  subgraph Edge["AWS EC2 — NextGen_HR_AI (3.7.247.9)"]
    NGX["Host Nginx + Let's Encrypt SSL\nrecaply.celestibia.com\n(HTTP 80 -> 301 -> HTTPS 443)"]
    subgraph Docker["Docker Container: celestibia_recaply_app (127.0.0.1:3060 -> 8787)"]
      API["Node 22 Express Server\n(Auth, Admin, Multipart Signer, ffmpeg Remux, AI Pipeline)"]
      WEB["Hosted Web App\n(Login, Home, Player, AI Report, PDF, Admin)"]
      DB[("SQLite DB\n/data/recaply.sqlite\n(Named Volume)")]
    end
  end

  subgraph Cloud["AWS & AI Services"]
    S3[("Private S3 Bucket\ncelestibia-recaply-recordings-246727182645\n(CORS + 7-Day Lifecycle Auto-Delete)")]
    AI["AssemblyAI\n(Pre-Recorded STT + Speaker Labels\n+ LLM Gateway: gemma-4-31b)"]
    SMTP["SMTP Mail Server\n(Meeting Reports, Invites, Resets, Shares, 24h Alerts)"]
  end

  POP --> SW
  CS <--> SW
  SW --> OF
  SW -->|JWT Auth + Metadata| NGX
  NGX --> API
  API --> WEB
  API --> DB
  API -->|Presigned PUT/GET + Remux| S3
  OF -->|Direct 5 MB Multipart PUTs| S3
  API -->|Presigned Audio URL -> Transcript & Report| AI
  API -->|Nodemailer| SMTP
```

### S3 Object Storage & Naming Convention
Every recording is isolated per user inside the private S3 bucket:
```text
s3://<AWS_S3_BUCKET>/meetings/{userId}/{yyyy}/{mm}/{platform}/{slug}-{recordingId}.webm
```
Example:
```text
s3://celestibia-recaply-recordings-246727182645/meetings/usr-a1b2c3/2026/12/meet/q4-architecture-review-rec-2ee23568.webm
```
- **7-Day Auto-Retention:** S3 Lifecycle Rule `recaply-auto-delete-retention` automatically expires all objects under `meetings/` after 7 days and aborts incomplete multipart uploads after 1 day.
- **24-Hour Pre-Expiry Warning:** An hourly maintenance task emails recording owners ~24 hours before deletion and cleans expired SQLite rows.

---

## 4. Repository Structure

```text
project-Recaply/
├── Dockerfile                        # Production Node 22 Alpine image (includes ffmpeg + extension)
├── docker-compose.yml                # Isolated container, volume & bridge network definition
├── .dockerignore
├── .gitignore
├── DESIGN_SYSTEM.md                  # Visual & interaction design specification
├── assets/
│   ├── recaply-logo-hd.png           # Transparent HD squircle app logo
│   └── recaply-logo-hd.jpg           # Original HD logo render
├── backend/
│   ├── package.json
│   ├── .env.example                  # All environment variables template
│   ├── src/
│   │   ├── server.js                 # Express API, Auth, Admin, S3 Signer, AI Routes & Zip Packager
│   │   ├── ai-pipeline.js            # AssemblyAI Pre-Recorded STT + LLM Gateway Report Engine
│   │   ├── storage.js                # AWS S3 adapter (7d lifecycle + lossless ffmpeg WebM remux) & Local adapter
│   │   ├── db.js                     # Built-in node:sqlite schema + additive migrations
│   │   ├── auth.js                   # scrypt password hashing, HS256 JWT, token hashing
│   │   └── mailer.js                 # Nodemailer SMTP + branded Meeting Report HTML email + logs
│   ├── public/                       # Hosted Option 1 Web App (Login, Home, Player, AI Report, Admin)
│   │   ├── index.html
│   │   ├── app.css
│   │   ├── app.js
│   │   ├── logo.png
│   │   └── favicon.png
│   └── test/
│       └── server.test.js            # Full E2E integration tests (incl. AssemblyAI pipeline)
└── extension/                        # Chrome Extension (Manifest V3, v2.2.2)
    ├── manifest.json                 # Pinned RSA key, MV3 permissions (desktopCapture, scripting, wasm CSP)
    ├── icons/                        # 16, 32, 48, 128px PNG icons
    ├── src/
    │   ├── background/service-worker.js
    │   ├── offscreen/
    │   │   ├── offscreen.html & offscreen.js
    │   │   ├── rnnoise-worklet.js    # 48 kHz AudioWorklet neural denoiser
    │   │   └── vendor/               # @jitsi/rnnoise-wasm binary & glue
    │   ├── content/
    │   │   ├── mic-hook-main.js      # MAIN-world WebRTC outbound audio mute detector
    │   │   ├── meeting-dock.js       # Pre-meeting prompt, mute watcher, call-end auto-stop & participants
    │   │   └── web-sync.js           # 2-way auth & logout sync with web app
    │   ├── popup/popup.html, popup.css, popup.js
    │   ├── mic/mic.html & mic.js     # Dedicated microphone setup & headset device selector
    │   └── lib/platforms.js, s3-uploader.js, idb-store.js, gmail.js
    └── test/
        └── extension.test.mjs        # Platform detection, manifest & asset integrity tests
```

---

## 5. Docker Stack Details

Recaply runs as a **single, low-footprint, fully isolated container** (~60 MB RAM) so it can safely coexist with other services on a shared EC2 host without port or network conflicts:

| Resource | Name / Value | Purpose |
| :--- | :--- | :--- |
| **Base Image** | `node:22-alpine` + `ffmpeg` + `wget` | Built-in `node:sqlite`, zero native compile dependencies |
| **Image Tag** | `celestibia-recaply:prod` | Production image containing backend + web app + extension zip source |
| **Container Name** | `celestibia_recaply_app` | Explicitly namespaced container (`restart: unless-stopped`) |
| **Network** | `celestibia_recaply_net` (bridge) | Isolated Docker bridge network |
| **Named Volume** | `celestibia_recaply_data` → `/data` | Persists `/data/recaply.sqlite` (and `/data/local-s3` in local mode) across rebuilds |
| **Port Mapping** | `127.0.0.1:3060:8787` | Loopback-only host binding; public traffic enters strictly via Host Nginx SSL |
| **Healthcheck** | `GET http://127.0.0.1:8787/health` every `30s` | Automatic container health monitoring |

---

## 6. End-to-End Production Deployment Guide

Follow these steps to deploy Recaply from scratch on an Ubuntu/Linux AWS EC2 server with Docker, Nginx, Certbot, and AWS S3.

### Step 1: Point DNS to Your Server
Create an **A Record** in your DNS provider:
- **Host:** `recaply.celestibia.com`
- **Value:** `<EC2_PUBLIC_IP>` (e.g. `3.7.247.9`)
- Verify resolution before issuing SSL:
  ```bash
  dig @8.8.8.8 +short recaply.celestibia.com
  ```

### Step 2: Provision AWS S3 Bucket, CORS, Lifecycle & Scoped IAM User
Run with AWS CLI (replace bucket/region as needed):
```bash
BUCKET="celestibia-recaply-recordings-246727182645"
REGION="ap-south-1"

# 1. Create private bucket
aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
  --create-bucket-configuration LocationConstraint="$REGION"

# 2. Block all public access (presigned URLs only)
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration \
  "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

# 3. Allow Chrome extension & web app multipart PUTs (ETag must be exposed!)
aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration '{
  "CORSRules": [{
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedOrigins": ["https://recaply.celestibia.com", "chrome-extension://*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}'

# 4. Enforce automatic 7-day deletion + 1-day incomplete multipart cleanup
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration '{
  "Rules": [{
    "ID": "recaply-auto-delete-retention",
    "Status": "Enabled",
    "Filter": { "Prefix": "meetings/" },
    "Expiration": { "Days": 7 },
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
  }]
}'
```

Create a **least-privilege IAM user** (`celestibia-recaply-s3-app`) scoped strictly to `arn:aws:s3:::<BUCKET>` and `arn:aws:s3:::<BUCKET>/*` with permissions:
`s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`, `s3:ListMultipartUploadParts`, `s3:ListBucket`, `s3:PutLifecycleConfiguration`, `s3:GetLifecycleConfiguration`.

### Step 3: Clone & Configure Environment on the Server
```bash
sudo mkdir -p /opt/celestibia-recaply
sudo chown -R $USER:$USER /opt/celestibia-recaply
git clone https://github.com/celestibia-project/project-Recaply.git /opt/celestibia-recaply
cd /opt/celestibia-recaply

cp backend/.env.example .env
chmod 600 .env
nano .env
```
Populate `.env`:
```env
PORT=8787
APP_BASE_URL=https://recaply.celestibia.com
JWT_SECRET=<output of: openssl rand -hex 32>
ADMIN_EMAIL=admin@celestibia.com
ADMIN_NAME=Recaply Admin
ADMIN_PASSWORD=<strong-initial-password>
INVITE_EXPIRY_HOURS=48
RESET_EXPIRY_MINUTES=60

STORAGE_MODE=s3
AWS_REGION=ap-south-1
AWS_S3_BUCKET=celestibia-recaply-recordings-246727182645
AWS_ACCESS_KEY_ID=<scoped-iam-key>
AWS_SECRET_ACCESS_KEY=<scoped-iam-secret>
RETENTION_DAYS=7

# AI Meeting Reports & Transcription (AssemblyAI — also configurable live in Team & Admin)
ASSEMBLYAI_API_KEY=<assemblyai-api-key>
ASSEMBLYAI_MODEL=gemma-4-31b
```
*(Both SMTP and AssemblyAI/Custom Vocabulary settings can be updated live inside **Team & Admin** after login. Future roadmap: switch AI summary generation to **AWS Bedrock Claude Haiku** once initial AssemblyAI free credits are exhausted.)*

### Step 4: Build & Start the Docker Container
```bash
cd /opt/celestibia-recaply
docker compose up -d --build

# Verify container health
docker ps --filter name=celestibia_recaply_app
curl -s http://127.0.0.1:3060/health
```
Expected response:
```json
{"ok":true,"service":"recaply","mode":"s3","retentionDays":7,"extensionVersion":"2.2.2","smtpConfigured":true,"aiConfigured":true}
```

### Step 5: Configure Nginx Reverse Proxy & Let's Encrypt SSL (with Auto HTTPS Redirect)
1. Create a temporary HTTP server block in `/etc/nginx/sites-available/recaply.celestibia.com.conf` serving `/.well-known/acme-challenge/` from `/var/www/certbot`, enable it, and reload Nginx:
   ```bash
   sudo mkdir -p /var/www/certbot
   sudo ln -sf /etc/nginx/sites-available/recaply.celestibia.com.conf /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   ```
2. Issue the SSL certificate via Certbot webroot (zero downtime for other apps):
   ```bash
   sudo certbot certonly --webroot -w /var/www/certbot \
     -d recaply.celestibia.com \
     --non-interactive --agree-tos --email admin@celestibia.com
   ```
3. Replace `/etc/nginx/sites-available/recaply.celestibia.com.conf` with the final HTTPS + 301 redirect config:
   ```nginx
   upstream celestibia_recaply_upstream {
       server 127.0.0.1:3060;
       keepalive 32;
   }

   server {
       listen 80;
       listen [::]:80;
       server_name recaply.celestibia.com;

       location ^~ /.well-known/acme-challenge/ {
           root /var/www/certbot;
           default_type "text/plain";
           allow all;
       }

       location / {
           return 301 https://recaply.celestibia.com$request_uri;
       }
   }

   server {
       listen 443 ssl;
       listen [::]:443 ssl;
       http2 on;
       server_name recaply.celestibia.com;

       ssl_certificate /etc/letsencrypt/live/recaply.celestibia.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/recaply.celestibia.com/privkey.pem;
       include /etc/letsencrypt/options-ssl-nginx.conf;
       ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

       add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
       add_header X-Content-Type-Options "nosniff" always;
       add_header X-Frame-Options "SAMEORIGIN" always;

       client_max_body_size 100m;

       location / {
           proxy_pass http://celestibia_recaply_upstream;
           proxy_http_version 1.1;
           proxy_set_header Connection "";
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto https;
           proxy_read_timeout 120s;
       }
   }
   ```
4. Validate and reload Nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

### Step 6: Verify Live Production Deployment
```bash
# 1. Confirm HTTP -> HTTPS 301 redirect
curl -sI http://recaply.celestibia.com | grep -iE "^(HTTP/|location:)"

# 2. Confirm HTTPS health & S3 mode
curl -s https://recaply.celestibia.com/health

# 3. Confirm latest extension metadata & zip download
curl -s https://recaply.celestibia.com/v1/extension/latest
curl -sI https://recaply.celestibia.com/v1/extension/download/recaply-extension.zip
```

---

## 7. Updating & Releasing New Versions

To deploy an update (backend, web app, or a bumped Chrome extension version):
1. Bump `"version"` in `extension/manifest.json` (keep `"key"` unchanged so the Extension ID remains identical).
2. Push changes to GitHub (`main`), then on the server:
   ```bash
   cd /opt/celestibia-recaply
   git pull origin main
   docker compose up -d --build
   ```
3. All connected Chrome extensions detect the new version from `/v1/extension/latest`, display an `UPD` badge + update banner, and link directly to `/v1/extension/download/recaply-extension.zip`.
4. Users unzip `recaply-extension.zip` replacing the existing `recaply-extension/` folder and click **Reload (↻)** in `chrome://extensions`.

---

## 8. Local Development & Automated Testing

### Run Locally (No AWS Credentials Required)
```bash
cd backend
npm install
STORAGE_MODE=local APP_BASE_URL=http://localhost:8787 npm start
```
Open `http://localhost:8787` and sign in with `admin@celestibia.com` / `Recaply@2026!`.

### Run Automated Test Suites
```bash
# Backend integration tests (Auth, Invites, Password Reset, Multipart Upload, Per-User Isolation, Share, SMTP, 7-Day Retention, Extension Zip)
cd backend && npm test

# Chrome Extension unit & manifest integrity tests
node --test extension/test/extension.test.mjs
```

---

## 9. Security Summary
- **Zero AWS Credentials in Extension:** Chrome only receives short-lived (15 min) presigned S3 PUT URLs and (60 min) presigned GET URLs scoped to authorized recordings.
- **Passwords & Tokens:** Salted `crypto.scryptSync` password hashing, SHA-256 hashed single-use invite/reset tokens with strict expiry, and HS256 signed JWT sessions.
- **Strict Role-Based Access Control:** Members only access recordings they own or were explicitly shared with; admin routes (`/v1/admin/*`) enforce `role === 'admin'` (`403 Forbidden` for members).
- **2-Way Session & Logout Sync:** Signing out from either the Chrome extension or web app clears both sessions immediately.
