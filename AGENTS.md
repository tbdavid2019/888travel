# AGENTS.md · AI Agent Guidelines & Architecture Manual

> This document defines the engineering standards, architecture, data schemas, mirror rules, and development guidelines for AI agents (Antigravity, Claude, Cursor, Copilot, etc.) working on the **888travel** (888漫步旅遊, formerly RoamRadar) codebase.

---

## 1. Project Overview & Philosophy

**888travel** (888漫步旅遊) is a personal travel hub designed for a single user per instance:
- **Zero build step, zero heavy frameworks**: The frontend is pure Vanilla HTML5, CSS3, and JavaScript.
- **Headless serverless backend**: Runs as a single Cloudflare Worker using Cloudflare KV for persistence.
- **Single-tenant & privacy-first**: Every user self-hosts their own instance on their own Cloudflare account behind their own password gate.
- **Multi-language (i18n)**: Fully bilingual in **繁體中文 (Traditional Chinese, `zh-TW`)** and **English (`en`)**.

---

## 2. Repository File Structure & The Canonical Mirror Rule

```text
├── travel-app.html          # [CANONICAL] Core Web App UI
├── website/
│   └── index.html           # [CANONICAL] Marketing Landing Page
├── manifest.webmanifest     # [CANONICAL] PWA Manifest
├── public/                  # [DISTRIBUTION] Served by Cloudflare Workers Assets
│   ├── app.html             # Mirror of travel-app.html
│   ├── index.html           # Mirror of website/index.html
│   └── manifest.webmanifest # Mirror of manifest.webmanifest
├── worker.js                # Cloudflare Worker backend (API, Auth, KV, Cron, Sync)
├── wrangler.toml            # Cloudflare Worker configuration
├── README.md                # User-facing documentation (Traditional Chinese & English)
├── CHANGELOG.md             # Version history and release notes
└── AGENTS.md                # Agent instruction manual (this file)
```

### ⚠️ The Mirror Rule (CRITICAL)
Cloudflare Workers serves static assets from `./public` via `[assets]`:
- `/` serves `public/index.html` (Website)
- `/app` serves `public/app.html` (App)
- `/manifest.webmanifest` serves `public/manifest.webmanifest`

**Agents must ALWAYS edit the CANONICAL files first, and immediately mirror them before committing:**
```bash
cp travel-app.html public/app.html
cp website/index.html public/index.html
cp manifest.webmanifest public/manifest.webmanifest
```
*Never edit files in `public/` directly without modifying the canonical root files.*

---

## 3. Data Model & Invariant Rules

### Trip Schema
```typescript
interface Trip {
  id: string;              // Unique identifier (UUID or timestamp-based UID)
  from: string;            // Origin IATA or city (e.g., "TPE", "OPO")
  to: string;              // Destination IATA or city (e.g., "NRT", "FNC")
  start: string;           // Start date (YYYY-MM-DD), or "" when dateUndecided is true
  end: string;             // End date (YYYY-MM-DD), or "" when dateUndecided is true
  dateUndecided?: boolean; // True for undated multi-day draft versions
  days?: number;           // Planned trip length in days (e.g., 2, 3)
  versionTag?: string;     // Optional version label (e.g., "2天版", "3天深度版")
  activeRoute?: string;    // Default macro route key ("sunny"|"rain"|"plan_a"|"plan_b"|"plan_c"|"backup"|custom, "" = all)
  dayRoutes?: Record<string, string>; // Per-day route overrides (YYYY-MM-DD or "D1"/"D2" -> route key)
  label: string;           // Trip title / label (e.g., "Tokyo Autumn")
  notes: string;           // Free-text notes
  timezone?: string;       // Destination IANA timezone (e.g., "Asia/Tokyo")
  homeTimezone?: string;   // Home IANA timezone for dual-clock comparison
  currency?: string;       // ISO currency code for live FX widget (e.g., "JPY")
  travelers?: number;      // Optional party headcount (>= 1) for per-person budget splits
  budget?: number;         // Optional trip budget ceiling in trip.currency
  segments: Segment[];     // Embedded itinerary items
  links?: TripLink[];      // Reference bookmarks & friend recommendations
  attachments?: AttachmentRef[]; // Tickets, passes, docs in KV Vault
  logs?: FieldLog[];       // Field notes, avoid warnings, audio/video reflections
  deadlines?: DeadlineItem[]; // Trip-level deadlines (lottery, apply, cancel, payment, checkin, custom)
  packing?: PackingItem[]; // Collapsible trip packing checklist items
  shareOpts?: { hideSensitive?: boolean; expiresAt?: number | null }; // Read-only share privacy & TTL
  photo?: string;          // Custom photo URL or blank for auto-destination photo
  calEventId?: string;     // Synced Google Calendar event ID
  updatedAt?: number;      // Epoch millisecond timestamp
}
```

### Segment Schema
```typescript
interface Segment {
  sid: string;             // Unique segment ID
  source: "manual" | "calendar" | "gmail";
  type: "flight" | "hotel" | "restaurant" | "car" | "ride" | "rail" | "hike" | "other";
  name: string;            // Plan title (e.g., "BR198 TPE to NRT", "Hotel Gracery")
  address?: string;        // Location, address, or route
  note?: string;           // Operational notes, booking/seat details
  start?: string;          // Start date or datetime (YYYY-MM-DD or YYYY-MM-DDTHH:mm)
  end?: string;            // End date or datetime
  day?: number;            // 1-indexed relative day for undated drafts (Day 1, Day 2, ...)
  endDay?: number;         // Optional relative end day for multi-day stays
  startTime?: string;      // Optional HH:mm start time for undated drafts
  endTime?: string;        // Optional HH:mm end time for undated drafts
  unscheduled?: boolean;   // True places item into "📌 未定行程口袋" without forcing onto Day 1
  route?: string;          // Macro route tag ("sunny"|"rain"|"plan_a"|"plan_b"|"backup"|custom, "" = shared core)
  conf?: string;           // Confirmation / booking reference number
  videoUrl?: string;       // Optional YouTube or trail route video URL
  gpx?: object;            // Parsed GPX distance, elevation, DIN 33466 duration, ep, and epPerHour
  spots?: SpotPin[];       // Multiple navigation pins / undecided "OR" candidate options
  menu?: object;           // Restaurant menu items & pre-order quantities
  cost?: object;           // Payment status & cost { amount, paidAmount, currency, status, dueDate, note }
  deadlines?: DeadlineItem[]; // Segment-level deadlines (cancel, payment, lottery, checkin, apply)
  liveStatus?: "" | "done" | "skipped"; // Live field tracking status on /app/today
  actualAt?: string;       // Optional HH:mm actual completion/arrival time
  attachments?: AttachmentRef[]; // Tickets, passes, PDFs, or trail videos
  fallback?: object;       // Contingency backup plan (swappable in 1 click)
}
```

### 🛡️ Invariant Rules
1. **Manual Plans are Sacred**: Any plan with `source: "manual"` was entered by the user by hand. **No background sync, Google sync, or Gmail AI parsing may EVER overwrite, modify, or delete a manual plan.**
2. **Deduplication**: Ingested segments from Calendar/Gmail deduplicate strictly by `conf` or signature hash.
3. **Data Layer Purity**: Internal string literals (`"flight"`, `"hotel"`, `"restaurant"`, `"hike"`, `"manual"`, `"calendar"`) must **NEVER** be translated in the data store. Only the UI display layer performs localization.

---

## 4. Multi-language (i18n) Standards

- **Supported Languages**: `zh-TW` (繁體中文, default) and `en` (English).
- **Persistence**: User preference is saved in `localStorage.getItem("travel:lang")`.
- **Typography & Font Stack**:
  Primary Latin and Monospace: `JetBrains Mono`; Traditional Chinese: `Noto Sans TC` (Google Fonts), followed by CJK system font-stack fallback:
  ```css
  font-family: 'JetBrains Mono', 'Noto Sans TC', -apple-system, BlinkMacSystemFont, "PingFang TC", "Microsoft JhengHei", monospace, sans-serif;
  ```
- **Minimum Readability**: Follow Apple HIG for Traditional Chinese UI — CJK body/caption labels must remain legible (`>= 14px` in mobile/desktop cards and navigation controls). Avoid redundant AI-slop bullets, helper banners, or cluttered buttons.
- **Terminology Consistency**:
  - `Upcoming` ➡️ `即將啟程`
  - `Past` ➡️ `歷史回憶`
  - `Been there` ➡️ `足跡地圖`
  - `Where I’m headed` ➡️ `我的行程方向`
  - `Calendar` ➡️ `行事曆總覽`
  - `Plans / Itinerary` ➡️ `細項規劃 / 行程規劃`
  - `Snapshots` ➡️ `雲端自動快照`
  - `Calendar feed` ➡️ `日曆訂閱網址 (ICS)`

---

## 5. Backend Architecture & Agent Discovery (`worker.js`)

- **App & Public Routes**:
  - `GET /trips`, `POST /trips`: Trip CRUD & calendar/manual segment merge.
  - `POST /sync`: Pulls events from Google Calendar and recent confirmation emails from Gmail.
  - `POST /auth/login`, `POST /auth/logout`, `GET /auth/status`, `/auth/passkeys/*`: Email + password, OTP, and WebAuthn Passkey session management.
  - `POST /ics/token` & `GET /cal.ics`: Private subscribed calendar feed.
  - `POST /trips/share` & `GET /t/:token`: Generates temporary or persistent read-only companion link.
  - `GET /taiwan/travel`, `/taiwan/travel/detail`, `/taiwan/photo`: On-demand Taiwan Tourism Open Data proxy (`media.taiwan.net.tw`).
- **Agent API & Discovery Endpoints**:
  - `/api/v1/*` (`status`, `deadlines`, `documents`, `trips`, `trips/:id/set-dates`, `trips/:id/validate`, `trips/:id/packing`, `trips/:id/clone-template`, `trips/:id/share`, `segments`, `swap-fallback`, `links`, `logs`, `menu`, `export`, `files`, `gpx/parse`, `ingest`, `places/*`, `taiwan/*`, `wishes`, `sync`, `backups`, `copilot/chat`).
  - `/llms.txt` (`LLMS_TXT`), `/llms-full.txt` (`LLMS_FULL_TXT`), `/skill.md` (`SKILL_MD`).
- **Crons**:
  - Hourly: Scans Gmail for new `+trip` forwarded bookings.
  - Daily (18:00 UTC): Full Calendar + Gmail synchronization.
  - Weekly (Sunday): Full KV data snapshot backup (retaining last 4 weeks).

### ⚠️ Agent API, `llms.txt` & `skill.md` Sync Rule (MANDATORY — NEVER SKIP)
External LLM agents cache instructions across sessions. **Whenever ANY commit adds, modifies, or removes an `/api/v1/*` endpoint, schema field, capability, or feature in `worker.js` or `travel-app.html`, agents MUST update ALL FOUR discovery surfaces in `worker.js` BEFORE committing:**
1. **`API_VERSION`** (top of `worker.js`): Bump the semantic version (`const API_VERSION = "x.y.z"`). Never hardcode stale version strings inside headers or doc templates — always interpolate `${API_VERSION}`.
2. **`GET /api/v1/status`**: Ensure `capabilities[]` includes any new capability flag (and mirror that list in `LLMS_FULL_TXT`'s `/api/v1/status` example JSON).
3. **`LLMS_TXT`** (`/llms.txt`): Update `## Key Capabilities & Rules`, `### Endpoints Index`, and verify the top `⚠️ MANDATORY: Re-Fetch Latest Docs` block instructs agents to re-fetch `/llms.txt`, `/skill.md`, and `/llms-full.txt` on every new session or version change.
4. **`LLMS_FULL_TXT` (`/llms-full.txt`) & `SKILL_MD` (`/skill.md`)**: Document all updated schemas, query/body parameters, tool actions, and operational guidelines so `/llms.txt`, `/llms-full.txt`, and `/skill.md` are 100% in sync with live routes.

---

## 6. Development & Verification Rules for Agents

1. **No Secrets in Source Code**:
   - Local dev secrets must live in `.dev.vars` (must remain gitignored).
   - Production secrets configured exclusively via `wrangler secret put` (`ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, etc.).
2. **Pre-Commit Verification (ALL checks must pass before committing)**:
   - Run syntax validation on `worker.js`, `sw.js`, and inline `<script>` tags across HTML files:
     ```bash
     node --check worker.js && node --check sw.js && node -e "
     const fs = require('fs'), vm = require('vm');
     ['travel-app.html', 'public/app.html'].forEach(f => {
       const scriptMatch = fs.readFileSync(f, 'utf8').match(/<script>([\s\S]*?)<\/script>/);
       new vm.Script(scriptMatch[1]);
     });
     console.log('Syntax OK');
     "
     ```
   - Ensure the Mirror Rule holds with 100% byte equality:
     ```bash
     cmp travel-app.html public/app.html && cmp website/index.html public/index.html && cmp manifest.webmanifest public/manifest.webmanifest && cmp sw.js public/sw.js
     ```
   - **Verify Agent Discovery Sync (`llms.txt`, `llms-full.txt`, `skill.md`, `API_VERSION`)**:
     ```bash
     node -e "
     const fs = require('fs');
     const src = fs.readFileSync('worker.js', 'utf8');
     const ver = src.match(/const API_VERSION\s*=\s*\"([^\"]+)\"/);
     if (!ver) throw new Error('Missing API_VERSION');
     const llms = src.match(/const LLMS_TXT = \`([\s\S]*?)\n\`;/)?.[1] || '';
     const full = src.match(/const LLMS_FULL_TXT = \`([\s\S]*?)\n\`;/)?.[1] || '';
     const skill = src.match(/const SKILL_MD = \`([\s\S]*?)\n\`;/)?.[1] || '';
     for (const [name, doc] of [['LLMS_TXT', llms], ['LLMS_FULL_TXT', full], ['SKILL_MD', skill]]) {
       if (!doc.includes('\${API_VERSION}')) throw new Error(name + ' must interpolate \${API_VERSION}');
       if (!doc.includes('/llms.txt') || !doc.includes('/skill.md') || !doc.includes('/llms-full.txt')) {
         throw new Error(name + ' missing re-fetch URLs');
       }
     }
     for (const ep of ['/api/v1/status','/api/v1/deadlines','/api/v1/documents','/api/v1/trips','/api/v1/trips/:id/set-dates','/api/v1/trips/:id/validate','/api/v1/trips/:id/packing','/api/v1/trips/:id/clone-template','/api/v1/trips/:id/share','/api/v1/taiwan/travel','/api/v1/gpx/parse','/api/v1/ingest','/api/v1/files','/api/v1/trips/:id/logs','/api/v1/trips/:id/links','/api/v1/trips/:id/segments/:sid/menu','/api/v1/trips/:id/export']) {
       if (!full.includes(ep)) throw new Error('LLMS_FULL_TXT missing endpoint: ' + ep);
     }
     console.log('Discovery Sync OK: v' + ver[1]);
     "
     ```
3. **Independent Code Review & Live Testing (MANDATORY)**:
   - After completing code changes, ALWAYS run an independent code review using BOTH:
     1. A **clean subagent** (read-only adversarial review of `git diff`, security/privacy, data persistence, and edge cases).
     2. **`opencode` CLI using a free model** (e.g., `opencode run -m opencode/deepseek-v4.1-flash-free ...` or `opencode/big-pickle`) to catch blind spots across another model.
   - Before committing major API or UI changes, also dispatch **fresh, clean QA subagents** (API + Browser E2E) against a local or staging server to hammer every modified endpoint and interactive UI flow end-to-end.
4. **Commit Messages & Changelog**:
   - Follow Conventional Commits (`feat(i18n): ...`, `fix(ui): ...`, `docs: ...`, `chore: ...`).
   - Keep `CHANGELOG.md` updated with notable changes under the current release header.
   - Deploy to Cloudflare Workers via `git push origin main` (GitHub Actions `.github/workflows/deploy-worker.yml`).
