# Recaply — UI/UX Design System

## 1. Design Direction Summary
- **Aesthetic Direction:** *Broadcast Studio Minimalism* — inspired by precision audio hardware meters, high-craft desktop utilities, and uncluttered recording decks.
- **DFII Score:** `15 / 15` (Impact 4 + Fit 5 + Feasibility 5 + Performance 4 − Consistency Risk 3)
- **Differentiation Anchor:** The **Live Dual-Channel Broadcast Telemetry Strip** — real-time mixed `Tab + Mic` audio bars paired directly with an 8-segment **S3 Multipart Chunk Stream** indicator so users see both audio health and cloud persistence live during every call.
- **What this avoids:** No generic purple-on-white SaaS gradients, no emoji icons, no complex multi-step pre-recording forms, and no layout-shifting hover animations.

---

## 2. Design Tokens

### Color System
| Role | Hex | Usage |
| :--- | :--- | :--- |
| **Primary Brand (Studio Teal)** | `#0D9488` | Primary CTAs, active tabs, synced S3 chunks, active source borders |
| **Secondary Accent (Signal Teal)** | `#14B8A6` | Secondary waveform bars, hover accents |
| **Recording Crimson** | `#E11D48` | Pulsing `REC` indicator, Stop button, Chrome toolbar `REC` badge |
| **Warning / Buffering Amber** | `#D97706` | Paused state, currently uploading S3 part, connection test state |
| **Light Surface / Card** | `#F8FAFC` / `#FFFFFF` | Clean high-contrast workspace (minimum 4.5:1 text contrast) |
| **Dark Surface / Card** | `#0B1120` / `#111827` | Low-glare studio mode for long calls |

### Typography
- **Display & UI:** `Plus Jakarta Sans` (weights 500, 600, 700) — clean geometric clarity at compact extension widths (`380px`).
- **Telemetry & Identifiers:** `JetBrains Mono` / system monospace with `font-variant-numeric: tabular-nums` on timers (`00:14:32`), dB readouts, file sizes, and `s3://` paths so digits never jitter.
- **Minimum Size:** `12px` (`text-xs`) floor across all controls and badges.

### Motion & Interaction
- `150ms–200ms` color/border transitions only — zero scale-up card bounces.
- Single purposeful animation: `1.4s` crimson `REC` dot pulse + smooth 60fps Canvas audio meter (respecting `prefers-reduced-motion`).
- `cursor-pointer` and high-visibility `#0D9488` keyboard focus rings on every interactive element.

---

## 3. Core UI Surfaces & User Flows

### Surface 1: Chrome Extension Popup (`380px` width)
1. **Header:** Recaply logomark, live status badge (`Ready` / `Recording` / `Paused`), Settings trigger.
2. **Segmented Navigation:** `Record` | `Upcoming (Gmail)` | `Recent (S3)`.
3. **Record Tab:**
   - **Active Tab Detection Card:** Shows detected platform (`Google Meet`, `Zoom Web`, `MS Teams`), call title, and `Gmail Invite` match badge.
   - **Broadcast Telemetry Deck:** Live timer, dual-channel `TAB + MIC` waveform canvas + dB level readout, and 8-segment S3 multipart upload bar.
   - **Capture Source Toggles:** 3 tactile tiles (`Tab Video 1080p`, `Tab Audio`, `Your Mic`).
   - **Primary Action:** Single 1-click **Start Recording Meeting** button (satisfies Chrome MV3 user-gesture requirement). While recording, transforms into `Pause`, `Mark` (timestamp highlight), and `Stop & S3`.
4. **Upcoming Tab:** Gmail-synced invites with platform badge, start time, attendee count, and 1-click **Join** launch.
5. **Recent Tab:** Latest recordings with duration, file size, S3 sync badge, and quick jump to the Archive.

### Surface 2: In-Meeting Floating Dock (Shadow DOM Content Script)
Injected into Meet, Zoom Web, and Teams tabs using isolated Shadow DOM CSS so host styles never break it:
- **Auto-Detect Prompt:** Subtle corner pill (`Recaply · Gmail invite matched · [Record Call] [×]`).
- **Active Recording Pill:** Crimson pulse, live timer, S3 part status, `+ Highlight`, Pause, Stop, and Collapse button.
- **Minimized Mode:** Compact floating pill (`● 00:14:32`) that stays completely out of the way of shared screens and native call buttons.

### Surface 3: S3 Recordings Archive (Side Panel / Web App)
- Search + platform filter pills (`All`, `Meet`, `Zoom`, `Teams`).
- Master-detail layout with video player, clickable **Timestamp Highlights** captured during the call, **Gmail Invite Context** (organizer & attendees), and **AWS S3 Object** card (bucket URI, verified multipart count, Copy Presigned URL, Download).

### Surface 4: Connections & Settings
- **Gmail & Calendar Sync:** Connected Google account, `gmail.readonly` / `calendar.events.readonly` scopes, 5-minute `chrome.alarms` scan toggle, 2-minute pre-meeting reminder, metadata attachment toggle.
- **AWS S3 Multipart Vault:** Bucket name, region, presigned API endpoint (zero AWS keys in extension), object key template (`meetings/{yyyy}/{mm}/{platform}/{slug}-{id}.webm`), and live **Test Connection** health check.
- **Capture Defaults:** Resolution (`1080p` / `720p` / `Audio Only`), S3 chunk size (`5 MB` / `10 MB` / `20 MB`), and floating dock visibility preference.
