# Changelog / 更新日誌

All notable changes to this project will be documented in this file.
本專案的所有重要變更均會記錄於此文件中。

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [2026.12.30.7] - 2026-12-30

### Changed & Polished (Complete API Bookkeeping Purge, Branded Landing Page & README Overhaul)
- **後端 API 與 Agent Discovery 徹底移除記帳與預算上限邏輯**：
  - 全面移除 `worker.js` 中的 `trip.budget`（總預算上限）、`budgetRemaining`（預算剩 X）、`paidAmount`、`status`（`unpaid`/`deposit`/`paid`/`refunded`）、`unpaidCount` 與虛假 `cost_` 付款截止通知；`GET /api/v1/trips`、`/trips/:id` 與 `computeTripCostSummary()` 僅回傳純淨的規劃估計加總（`total`、`perPersonTotal`、`cashOnlyByCurrency`、`days`）。
  - `/api/v1/status` capability 調整為 `planning_cost_estimates`，並同步於 `/llms.txt`、`/llms-full.txt` 與 `/skill.md` 明文禁止外部 Agent 設定或計算「預算剩 X / 已付 / 未付」。
- **品牌首頁（`website/index.html`）與 README 全面翻新**：
  - 移除所有舊版原作者截圖與外部圖床，全面替換為 7 張最新實機高解析截圖（首頁樞紐、單趟聚焦 Hero、唯讀分享交錯軸、19 國幣別與現金設定、10 套情境清單、年度行事曆、足跡世界地圖）。
  - 新增雙語 8 格 Bento Showcase 與「**12 個專為真實旅人打磨的貼心細項**」完整介紹（多路線疊卡、`dayRoutes`、Open-Meteo 雨備切換、GPX `EP` / `EP/H`、現金預留與小費文化、`/validate` 體檢、菜單店員模式、PWA 離線包等）。

## [2026.12.30.6] - 2026-12-30

### Improved (Pure Travel-Planning Budget UX, Currency Picker + Live TWD Conversion, Country Tipping Etiquette)
- **回歸純粹旅程規劃（移除記帳與總預算上限干擾）**：
  - 細項編輯視窗改為**直接預設展開「💰 預算估算 · 人數與現金提醒」**，不再收合藏在最底下；全面移除多餘的「已付金額 / 付款狀態 / 尾款截止 / 待付 / 預算上限 / 預算剩」文字。
  - 新增/修改細項金額時，下方即時試算提示同步計算**本項金額、約當台幣（`≈ NT$`）與整趟累計總花費變化**。
- **當地幣別下拉選單、自動偵測與即時台幣換算**：
  - 旅程與細項皆改為直覺幣別下拉選單（涵蓋 `TWD / JPY / KRW / USD / EUR / THB / HKD / SGD / GBP / VND` 等 19 種常見幣別），並依目的地自動推斷當地貨幣。
  - 跨國或混用多種幣別時，Focus Hero、旅程卡片、單日小計、應帶現金與 `/t/:token` 分享頁自動套用即時匯率顯示 **`(≈ NT$...)`** 換算總額與每人均攤。
- **各國差異化小費文化提醒**：
  - 依目的地／幣別（美國 15–20%、加拿大、歐洲、英國、泰國紙鈔、日本/韓國/新加坡無小費文化等）於海外行程 Hero 與細項預算區自動顯示精簡 1 行現地小費習慣提醒。
- **情境行李與裝備清單大擴充＋AI 主動詢問規範**：
  - 聚焦頁面打包清單擴增至 10 套一鍵模板：**✈️ 出國必備 / 👩 女生必備 / 🚗 自駕租車 / ⛷️ 滑雪雪季 / 🥾 登山健行 / 🏝️ 海島戲水 / 👨‍👩‍👧 親子兒童 / 👶 嬰幼兒 / 👴 長輩同行 / 💼 工作攝影**。
  - `/llms.txt`、`/llms-full.txt` 與 `/skill.md` 新增強制指令：要求外部 LLM Agent 協助規劃或產生清單前，務必**主動詢問旅伴人數、身分與性別年齡（女性／小孩／嬰兒／長輩）及特殊交通活動（自駕／滑雪／健行／玩水）**，再組裝客製清單。

## [2026.12.30.5] - 2026-12-30

### Added & Improved (Budget, Travelers, Cash-Only Reminder, Daily & Trip Rollups, README Overhaul)
- **預算欄位、同行人數與「每人 × 人數」計價（`travel-app.html` / `worker.js`）**：
  - 旅程編輯視窗新增 **同行人數（`travelers`）**、**預設幣別（`currency`）** 與 **總預算上限（`budget`）**；細項編輯支援 **總額 vs 每人預算 × 人數（`perPerson` × `pax`）** 即時換算總額，特別適合餐飲、夜市小吃與景區門票估算。
- **「💵 僅收現金」提醒與需備現金總額彙總**：
  - 細項付款方式新增 `cash_only`（`💵 僅收現金 / 不可刷卡`），即使尚未填入金額也可單獨儲存作為現地提醒；列表卡片、聚焦模式（Focus Mode）與唯讀分享頁（`/t/:token`）會同步統計並高亮顯示 **`💵 需備現金`** 總額與站點數量（分享頁開啟隱私遮罩時仍保留僅收現金提醒）。
- **單日加總（`一天的加總`）與整趟加總（`整趟行程的加總`）**：
  - 依每天有效路線自動避免主備案重複計算（切換各日路線或點擊重疊備案卡片時，單日小計與整趟加總、每人均攤、預算剩餘/超支及需備現金會即時同步重算）；同步更新 Markdown 匯出、`/llms.txt`、`/llms-full.txt`、`/skill.md`、`/api/v1/status`（`API_VERSION = "2026.12.30.5"`）與精簡改版 [README.md](README.md)。

## [2026.12.30.4] - 2026-12-30

### Improved (Signature Hero Backdrop, Countdown & Route Lockup on Share Page & Focus Mode)
- **為「唯讀分享頁（`/t/:token`）」與「單趟行程聚焦檢視（Focus Mode）」全面升級深色招牌視覺 Hero**：
  - 將主頁最經典的黑曜石（`#16130C`）右側漸層融合地圖/景點背景圖（`.hero-bg` / `.focus-hero-bg`）、醒目出發倒數數字（`N 天後啟程前往…` / `D1 旅途進行中` / `N 天草案`）與動畫虛線航點連線（`出發地 - - - ✈ - - - 目的地`）整合至聚焦模式與分享頁頂部。
  - 下方即時雙時區鐘錶、Open-Meteo 氣象預報與匯率換算卡片採用毛玻璃霧面層次，兼顧高對比易讀性與手機板（`390×844`）無溢出響應式版面，並支援 Wikipedia / Wikimedia Commons 自動補圖與 `photo3:` 快取。

## [2026.12.30.3] - 2026-12-30

### Improved & Fixed (Zero-Flash Deep Links & Stacked Alternative Card Deck UI)
- **備案與多路線重疊時段改用「重疊切換卡片（Stacked Card Deck）」設計（`travel-app.html` / `worker.js`）**：
  - 解決檢視「全部展開」時，同時段的雨天備案與晴天主行程被交錯排在時間軸左右兩側、看似兩筆先後不同行程的問題；自動將同一時段內存在多條路線的項目群組為附帶層疊陰影邊框的單一節點卡片堆疊（支援 `主案行程 (N)` / `🌧️ 雨天備案 (N)` / 自訂備案即時原地翻頁切換，並同步更新左側時間與進行中狀態）。
  - 針對沒有主案重疊的單獨備案時段（如 `雨天專屬提早出發`），於全部展開視圖改用藍色虛線邊框（`.is-alt-route`）清楚區隔；唯讀分享頁（`/t/:token`）同步支援堆疊卡片切換與各路線篩選還原。
- **修正深層連結載入時主頁儀表板「一閃而過」的問題（`travel-app.html`）**：
  - 新增 `syncRouteBeforeRender()` 並於首次啟動渲染（`boot`）與資料刷新（`refresh`）前預先解析 `/app/trip/:id`、`/app/today` 與頁籤路由狀態，避免先繪製主頁 Hero、統計數字與期限雷達後再瞬間跳轉進入聚焦模式。

## [2026.12.30.2] - 2026-12-30

### Removed & Fixed (Purge Legacy `public/og.png` & Cache-Bust New OG Asset)
- **徹底移除舊版 `public/og.png` 檔案**：
  - 將新設計的 **888漫步旅遊 · 888travel** 社群預覽圖更名為 `public/og-888travel.png` 並徹底刪除專案內的 `public/og.png`，防止外部社群爬蟲與 CDN 繼續命中舊的 `RoamRadar` 快取圖片。
  - 同步於 `worker.js`（`/t/:token` 分享頁 `og:image` / `twitter:image` 帶 `?v=2026.12.30.2`）、`website/index.html`（及 `public/index.html`）與 `sw.js`（升級快取為 `travel-v10`）全面切換至 `/og-888travel.png`。

## [2026.12.30.1] - 2026-12-30

### Changed (CalVer Release Format & Branded 888travel OG Image)
- **版本號正式改採日期格式（`YYYY.MM.DD.N`）**：
  - 將 `API_VERSION` 切換為 `2026.12.30.1`（今日第 1 版），方便對應發布日期與外部 Agent 自動偵測版本更新。
- **重製新版 `888漫步旅遊 · 888travel` 專屬 OG 分享預覽圖（`public/og.png`）**：
  - 移除舊版 `RoamRadar`（`roamradar.app`）Logo 與標語，重繪 `1200×630` 品牌社群預覽圖，整合 **888Travel** 橘色圓角徽章、`travel.david888.com` 標章、繁體中文核心標語與功能膠囊。

## [2.20.0] - 2026-12-30

### Improved (Share Page Open Graph / Twitter Card / PWA Icons / Performance)
- **唯讀分享頁（`/t/:token`）完整社群預覽與標準 `<head>` 標籤（`worker.js`）**：
  - 補齊動態 `meta description`、`canonical`、完整 Open Graph（`og:type`、`og:url`、`og:site_name`、`og:title`、`og:description`、`og:locale`、`og:image` `1200x630` `/og.png`）、Twitter Card（`twitter:card: summary_large_image`、`twitter:site`、`twitter:title`、`twitter:description`、`twitter:image`）、Schema.org `WebPage` JSON-LD 結構化資料、`theme-color`（`#ECE7DC`）、`manifest.webmanifest`、SVG / 16px / 32px Favicon 與 iOS `apple-touch-icon`（`180x180` `/icon-180.png`），並修正標準 `<head>` / `<body>` 閉合標籤。
  - 維持 `<meta name="robots" content="noindex, nofollow">` 以確保私人分享連結不被搜尋引擎索引，且社群摘要自動排除訂房代號、金額與私密備註等敏感資訊。
- **GPX 高度剖面 SVG 精簡優化**：
  - 對長距離登山 GPX 軌跡的高度剖面圖進行點位抽樣（上限 60 點），減少 `/t/:token` 分享頁 HTML 體積並維持一致的剖面視覺效果。

## [2.19.4] - 2026-12-30

### Fixed (Google Maps Navigation Links & API URL Normalization)
- **自動修復缺少必填 `query=` 參數的 Google Maps 導航連結（`worker.js` / `travel-app.html`）**：
  - 解決外部 AI Agent 或 Google Places 填入 `https://www.google.com/maps/search/?api=1&query_place_id=ChIJ...` 卻遺漏必填 `query=` 參數時，導致手機 App 與桌面版 Google 地圖點擊導航失敗（空白/無法定位）的問題；新增雙端 `repairMapsUrl` 與 `repairSegmentMapsCopy`，在不覆寫 KV 既有 `manual` 紀錄的前提下，於讀取（`GET /trips`、`GET /api/v1/trips`、`GET /api/v1/export`）、寫入（`POST`/`PUT` 行程段、多點導航 `spots[]`、`fallback`、`swap-fallback`）與渲染（PWA 聚焦時間軸、Detail Modal、`spots[]` 導航膠囊、唯讀分享頁 `/t/:token`）自動補齊 `query=`（並自動補上 `api=1` 與非 `https://` 網域前綴、過濾不安全 scheme）。
- **起訖箭頭路線自動轉為 Google Maps 路線規劃（`/maps/dir/`）**：
  - 當行程地址填寫如「`高雄 → 南投縣魚池鄉`」（支援 `→`、`➜`、`->`）且未指定 `mapsUrl` 時，自動產生 `https://www.google.com/maps/dir/?api=1&origin=...&destination=...` 兩點導航網址；且若片段已有 `placeId` 但尚未產生 `mapsUrl`，亦自動附帶 `&query_place_id=...` 提升精準度。
- **Agent 文件與規範同步（`LLMS_TXT` / `LLMS_FULL_TXT` / `SKILL_MD`）**：
  - 升級 `API_VERSION` 至 `2.19.4` 並明訂 `/maps/search/?api=1` 必帶 `query=` 與路線自動轉換規則，避免外部 LLM 再次寫入缺參數的 Google Maps 網址。

## [2.19.3] - 2026-12-30

### Improved (Mobile Card RWD & Bento Info Grid)
- **手機版行程卡片垂直堆疊與全寬標題修正（`travel-app.html`）**：
  - 修正 `<= 760px` 手機視角下 `.trip-top` 仍維持左右並排，導致右側「聚焦時間軸 / 編輯 / ⋯」按鈕把左側目的地、旅程名稱、GPX/EP 徽章與下方資訊欄擠壓成約 90px 窄條的問題；現於手機版自動改為垂直堆疊、按鈕列移至標題與標籤下方，並統一整張卡片各區塊左右對齊間距（`18px`）。
- **目的地資訊欄升級為對齊格線表格（`.destinfo` Bento Grid）**：
  - 將原本參差不齊的浮動圓角膠囊改為 2 欄對齊的 `di-cell` 資訊表格（距離、當地/雙時區時間、當地氣象、即時匯率按鈕、插座電壓、緊急電話），雙時區與氣象自動橫跨全寬，奇數單欄自動補齊無留白缺口，且保留 `>= 14px` 中文可讀字體與行動版匯率換算並排調整。
- **簡介區塊（`tripnote`）自動分段與預報邊界保護**：
  - 新增 `formatTripNotesForView` 對無空行的長篇純文字中文簡介自動依句號與換行切分段落（不影響既有 Markdown 格式），對齊卡片左右邊界；並修正 `weatherFor` 在行程結束日超過 Open-Meteo 14 天預報視窗時的 `endDays` 判斷。

## [2.19.2] - 2026-12-29

### Security & Reliability Hardening
- **唯讀分享隱私、TTL 與離線快取隔離強化（`worker.js` / `sw.js`）**：
  - `/t/:token` 與 `/t/:token/files/:fid` 先驗證對應旅程與 `t.shareToken === tok` 再檢查 `expiresAt`，補齊 `410` 回應的 `Cache-Control: no-store`，並在 `hideSensitive: true` 下同步隱藏 `pass` 類型證件與日誌敏感附件；刪除行程時同步清理 `share:<token>` KV 索引，並對 `POST /api/v1/trips/:id/share` 與 `/trips/share` 新增 `expiresDays`（`0..36500`）與 `expiresAt` 合法性驗證避免 `RangeError`。
  - `sw.js` 停止自動快取含 `no-store` 的 `/t/:token` 頁面，收到 `404` / `410` 時自動從快取清除（含查詢參數變體 `ignoreSearch: true`），修正離線 fallback 的 URL 查詢比對與分享頁 `📥 離線打包` 的狀態檢查；於 `worker.js` 加入靜態公開資產（`/sw.js`、`manifest.webmanifest`、`favicon*`、`icon-*` 等）的 `env.ASSETS` 轉發。
- **同步覆寫、欄位保留與資料清理修正（`worker.js` / `travel-app.html`）**：
  - `POST /trips` 合併既有行程時保留 `liveStatus`、`actualAt`、`deadlines`、`cost` 與新建行程段 ID；補齊 `POST /trips/packing`、`GET /api/v1/trips`（`deadlines` / `packing` / `shareOpts`）與 `GET /api/v1/export`（`documents`）。
  - 修正用戶端空白 `dayRoutes: {}` / `deadlines: []` 上傳後被伺服器舊值復活的問題；補齊 `doLogout` 登出清除快取/證件資料與 `Settings` 證件清單空值清空保存。
- **驗證器雙端一致性、跨日過夜與日語/中文介面細節（`worker.js` / `travel-app.html`）**：
  - 強化 `validateTripItinerary` 與 `validateTripLocal` 對無 `end` 單晚住宿、未定日期草案 `day`/`endDay` 住宿重疊、跨午夜時段切分、連續行程轉乘過緊（`tight_transfer`）、`dayRoutes` 逐日生效路線解析、缺省時區經度推算與 Google Places 隔夜營業時段及失敗提醒的處理；強制 `CORS` 允許 `PATCH` 與全站 CJK 最小字體 `>= 14px`。

## [2.19.1] - 2026-12-29

### Fixed
- **行程驗證多路線重疊誤判修正（`validateTripItinerary` / `validateTripLocal`）**：
  - 修正當主行程未特別填寫 `route`（預設為 `""`），而同日另排了雨天備案（如 `route: "rain"`）或 `plan_b` / `backup` 等替代路線時，驗證誤將兩條互斥路線判定為同時段重疊（`time_overlap`）的問題。
  - 現在僅檢查「同路線內部的重疊」（`""` vs `""`、`"sunny"` vs `"sunny"`、`"rain"` vs `"rain"`）及固定交通班次（`flight` / `rail`）與路線間的衝突，並支援 `POST /api/v1/trips/:id/validate` 傳入 `route` 篩選單一路線驗證。

## [2.19.0] - 2026-12-29

### Added
- **期限雷達（Deadlines Radar）與個人證件效期追蹤**:
  - 支援 Trip 與 Segment 層級的 `deadlines[]`（`lottery` / `apply` / `cancel` / `payment` / `checkin` / `doc` / `custom`），並整合未付款餘額到期日（`segment.cost.dueDate`）與個人證件效期（`GET`/`PUT /api/v1/documents`，自動檢查出國旅程護照是否滿 6 個月、租車行程駕照覆蓋日期）。
  - 提供 `GET / POST / PATCH / DELETE /api/v1/deadlines`、`/cal.ics` 提醒事件輸出，以及首頁無待辦即自動隱藏的 `#deadlineRadar` 精簡清單。
- **費用與待付狀態追蹤（`Segment.cost`）**:
  - 細項支援 `cost: { amount, paidAmount, currency, status, dueDate, note }`，於 Trip 卡片、焦點視圖與唯讀分享頁依幣別彙總預算、已付與待付餘額，到期未付款自動進入期限雷達。
- **今日現場模式（`/app/today`）、登山離線打包與唯讀分享隱私控管**:
  - 新增 `/app/today` 現場視圖與 `📍 今日現場` 快速入口，支援現場標記 `done` / `skipped`、紀錄 `actualAt`、非破壞性 `+15m` / `+30m` 順延偏移與當日票券快速預覽。
  - 升級 `sw.js`（`travel-v9` + `travel-offline-v1`）支援 App 與 `/t/:token` 分享頁「📥 離線打包」，山區無訊號亦可開啟完整行程與票券檔案；新增分享頁隱私遮罩（`hideSensitive` 隱藏金額、確認碼、證件票券）與效期控管（`expiresDays` / `expiresAt` / `revoke`）。
- **輕量可行性檢查（`validate`）、一鍵存為範本（`clone-template`）與可收合打包清單（`packing`）**:
  - `POST /api/v1/trips/:id/validate` 檢查時段重疊（排除跨日飯店住宿）、入住視窗衝突、登山 GPX 日落摸黑風險、轉乘過緊、證件效期與可選 Google Places 營業時間（`checkPlaces: true`）。
  - 支援一鍵將已完成旅程複製為乾淨未定日期範本（`POST /api/v1/trips/:id/clone-template`）與極簡可收合 `trip.packing[]` 打包清單（健行 / 出國 / 親子預設模板）。
- **Agent Discovery 同步釐清**:
  - `/llms.txt` 新增 Web App 與分享頁內建功能摘要區塊（天氣雨天一鍵切路線、焦點/現場模式、雙時區、匯率、GPX/EP 與 Waiter Mode），同步更新 `/llms-full.txt` 與 `/skill.md` 至 `v2.19.0`。

## [2.18.0] - 2026-12-29

### Added
- **GPX Hiking Effort Point (`EP`) & Speed Index (`EP/H`) Analytics**:
  - Computes Effort Point (`EP = distanceKm + gainM / 100`) and Speed Index (`EP/H = ep / hours`, preferring actual watch total elapsed duration when timestamps are present or simulated DIN 33466 duration across `0.75x / 1.0x / 1.25x / 1.5x` pace multipliers).
  - Displays `⚡ EP` and `EP/h` badges on Trip cards, Focus Hero summary, Segment itinerary pills, interactive GPX Dashboard (with live updates on pace switching and difficulty tier context), Share Page timeline, and Markdown export.
  - Server-side `sanitizeGpxPayload`, `parseGpxXmlServer`, and `POST /api/v1/gpx/parse` auto-compute and persist `gpx.ep` and `gpx.epPerHour`, synced across `/llms.txt`, `/llms-full.txt`, and `/skill.md`.

## [2.17.0] - 2026-12-29

### Added / 單日獨立路線切換（`Trip.dayRoutes`）與無限多路線情境說明強化
- **單日獨立路線切換（`Trip.dayRoutes`）**：
  - 解決多日旅程「D1 晴天、D2 下雨＋休館改第 3 備案、D3 遇停飛改延泊第 4 備案（或切回晴天）」需逐日獨立切換的需求，不用把整趟旅程硬切同一條路線。
  - 在 [PWA 焦點模式](file:///home/antigravity/tbdavid2019/888travel/travel-app.html) 與 [唯讀分享頁](file:///home/antigravity/tbdavid2019/888travel/worker.js) 每一天的日期標題列新增該日專屬路線切換膠囊（點擊即儲存 `Trip.dayRoutes[date]`），氣象雨天快切亦只切換實際下雨的日子。
- **預設路線擴增與 Agent Discovery 釐清（`v2.17.0`）**：
  - 細項選單新增 `🧭 大路線 C`（`plan_c`）與 `🛡️ 備用／突發應變（停飛・休館）`（`backup`），並保留無限自訂路線名稱。
  - 重寫 [worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js) 之 `/llms.txt`、`/llms-full.txt` 與 `/skill.md`（加入跨日多路線實戰範例及 `dayRoutes` 規格），明確區分「多日／單日全套大路線切換」與「單點 `fallback` 備案」，避免外部 LLM Agent 誤以為僅支援單點備案。

## [2.16.0] - 2026-12-29

### Added / 未定行程口袋與雨天／整修備案・大路線切換
- **未定行程口袋（`Segment.unscheduled`）**：
  - 除整趟旅程的「日期未定草稿（`dateUndecided`）」外，單筆行程亦可勾選「先放未定行程口袋（暫不排入特定天）」；所有未定細項會獨立收納於「📌 未定行程口袋」分組與篩選膠囊，不會被強制塞入 Day 1，於轉換出發日期或改回未定天數版時亦完整保留未定狀態。
- **雨天／展館整修備案與大路線切換（`Segment.route` ＋ `Trip.activeRoute`）**：
  - 任一行程細項皆可標記所屬路線：`☀️ 晴天主線`（`sunny`）、`🌧️ 雨天備案`（`rain`）、`🧭 大路線 A / B`（`plan_a` / `plan_b`）、`🛡️ 備用路線`（`backup`），或自訂名稱（如 `展館整修備案`、`B 方案`）；留空的細項（如機票、新幹線、飯店）視為共用核心，切換任何路線皆會保留顯示。
  - PWA 焦點模式與唯讀分享頁（`/t/:token`）於行程包含路線分組時會自動浮現簡潔路線切換膠囊列（可按「設為預設路線」儲存 `activeRoute`），當氣象預報降雨機率 ≥ 40–50% 且存在雨天路線時亦提供一鍵快速切換至雨天備案，並完整同步至 AI Copilot 提案、Markdown 匯出及 `/api/v1/*` 與 Agent Discovery（`/llms.txt`、`/llms-full.txt`、`/skill.md`）。

## [2.15.0] - 2026-12-29

### Added / 單一行程支援多個導航點與「OR 候選清單」多點導航
- **多點導航與未定候選支援（`Segment.spots[]`）**：
  - 針對「午餐三選一」「多家順遊小吃」或「登山口＋停車場＋接駁點」等尚未決定或含多個地點的行程，每個細項除主地址外皆可額外掛載多組導航點（`name`、`address`／`mapsUrl`、`note`；僅填名稱亦自動產生 Google 地圖導航連結）。
  - 在 PWA 總覽／焦點模式時間軸、時間軸分頁、細項詳情彈窗及唯讀分享頁（`/t/:token`）皆會渲染可直接點擊的 `📍 店名 ↗` 導航膠囊，並於 Markdown 匯出、AI Copilot 提案與 RESTful API（`spots`／`waypoints`／`pins`／`navPoints`）全面同步支援。
  - 在新增／編輯細項表單加入可摺疊「多個導航點 / OR 候選」編輯列，搜尋 Google Places 時亦可一鍵按 `+ 加入導航點` 直接累積候選餐廳。

## [2.14.0] - 2026-12-29

### Improved / PWA 焦點單一旅程檢視（Focus Mode）與分享頁級動態時間軸重設計
- **PWA 單一旅程焦點模式（`/app/trip/:id`）**：
  - 解決多達 20 筆以上旅程時需在長清單捲動、缺乏焦點檢視之痛點；點擊任一旅程卡片、`聚焦時間軸 →`、Hero `查看行程規劃 →` 或直接造訪 `/app/trip/:id`，即隱藏總覽雜訊進入專屬單一旅程檢視（附 `← 所有旅程` 返回鈕與頂部「快速切換旅程」下拉選單）。
- **PWA 與分享頁視覺／互動對等升級（[travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html)）**：
  - 導入與分享頁一致的深色遙測 Hero（即時當地時鐘＋家鄉雙時區＋時差、即時氣象＋每日預報＋大雨預警、即時匯率雙向換算器）、天數篩選膠囊（`全部` / `D1` / `D2`...）、`交錯時間軸 / 垂直單側軸` 模式切換、即時下一站脈衝倒數提示，以及保留編輯、刪除、Google 地圖導航直連、YouTube 影片嵌入、隨行避坑紀錄與票券 Vault 管理的交錯時間軸卡片。
- **20+ 旅程清單即時搜尋列（`#tripSearchInp`）**：
  - 於「即將出發 / 時間未定 / 歷史回憶」超過兩筆旅程時自動顯示搜尋列，可依目的地、標題、備註或任何行程細項名稱即時過濾。
- **中文／台灣開源自動配圖＋交通部觀光署最新開放資料即時串接（`media.taiwan.net.tw`）**：
  - 升級 [`wikiImage`](file:///home/antigravity/tbdavid2019/888travel/travel-app.html) 與 [`cityPhoto`](file:///home/antigravity/tbdavid2019/888travel/travel-app.html)：支援中文維基百科（`zh.wikipedia.org`）、Wikimedia Commons 風景圖庫與台灣地名斷詞（如 `南投溪頭`、`嘉義阿里山`、`伊達邵`），過濾 SVG 地圖／衛星縮圖，徹底修正台灣目的地退回通用相機預設圖之問題。
  - 新增零資料庫膨脹的按需代理端點（`GET /taiwan/travel`、`GET /taiwan/travel/detail`、`GET /taiwan/photo` 與 Agent RESTful `/api/v1/taiwan/*`），可即時搜尋交通部觀光署最新景點、活動、步道、自行車道與開放授權風景圖，並在「更換封面相片」與「+ 匯入 → 🇹🇼 觀光署最新」直接預覽與一鍵加入行程。
- **Agent `/llms.txt`、`/skill.md` 與版本偵測同步強化（[worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js)）**：
  - 統一抽出 `API_VERSION`（`2.14.0`），並於所有 CORS／API 回應標頭暴露 `X-888travel-Version` 與 `ETag`，同時要求外部 LLM Agent 每次新會話或版本異動時同步重抓 `/llms.txt`、`/skill.md` 與 `/llms-full.txt`。

## [2.13.0] - 2026-12-29

### Added / 實戰功能擴充（登山影片、票券隔離、雙時區、即時匯率與隨行避坑紀錄）
- **登山路線影片整合（`videoUrl` 與 Vault 影片）**：
  - 行程細項支援貼上 YouTube 路線實拍連結（於行程明細與 `/t/:token` 分享頁顯示封面與點擊嵌入式播放器），亦支援上傳 `.mp4` / `.mov` / `.webm` 實拍短片並可直接在 App 與分享頁內播放。
- **出國門票／憑證管理與隱私隔離（`ticket` / `pass`）**：
  - 細項表單與快速上傳支援「門票／憑證 (`ticket`)」與「票券 (`pass`)」類型；高敏門票 QR Code 預設不對 `/t/:token` 分享連結公開（可個別切換「私密／分享」）。
- **出國雙時區即時顯示（`雙時區`）**：
  - App 旅程卡片與 `/t/:token` 唯讀分享頁於目的地與出發地時區不同時，並排顯示目的地與台灣／出發地即時時鐘與時差（含分享頁單站節點之出發地對照時間）。
- **匯率顯示與即時換算器（`匯率`）**：
  - 自動依目的地幣別取得最新台幣匯率（`1 <CUR> ≈ NT$...`），支援在 App Modal 與 `/t/:token` 分享頁即時雙向換算外幣與新台幣（`TWD`）。
- **旅程隨行紀錄／避坑反思（`Field Logs` + `MediaRecorder`）**：
  - 新增 `POST`/`DELETE /api/v1/trips/:id/logs` 與 `/trips/:id/logs`，支援以文字、現場錄音（`audio`）、錄影（`video`）或圖片記錄「避坑提醒 / 小技巧 / 亮點」，可綁定特定行程站點並匯出至 Markdown。
- **LLM Agent API / Skill 每次呼叫強制版次檢查**：
  - 更新 `/llms.txt`、`/llms-full.txt`、`/skill.md`（`v2.13.0`）與 `/api/v1/status`，明確規範任何 AI Agent 在每次流程呼叫前須先檢查 `version` 與 `X-888travel-Version`，若有升級須重新抓取最新技能與規格書。

## [2.12.2] - 2026-12-29

### Added / 旅伴分享頁與 App 時間軸全面升級（MUI Alternating + ReUI Milestone + 即時時間與氣象）
- **唯讀分享頁重設計（`shareTripHtml` in [worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js)）**：
  - 導入 **MUI Alternating Timeline（交錯時間軸 + 對側時間氣象欄）** 與 **ReUI Milestone Timeline（天數里程碑、完成／進行中／下一站狀態節點與垂直單側軸切換）**；行動版自動收斂為垂直左軸，確保中文滿寬閱讀。
  - **真實時間偵測（Destination Live Clock）**：依旅程時區每秒更新當地真實時鐘，自動標示各行程站點之 `✓ 已完成`、`● 進行中`（含即時進度條）與 `⏳ 倒數時間`。
  - **即時氣象與逐時預報（Open-Meteo）**：優先萃取 GPX 軌跡精準經緯度並強化台灣中文地名斷詞，顯示當地現況氣溫、每日最高／最低溫、日出日落與降雨機率（高機率自動提示），並將逐時天氣與降雨機率對應至時間軸每個節點。
- **App 主頁與「時間軸」分頁升級（[travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html)）**：
  - 修正中文地名地理編碼（如 `南投日月潭伊達邵`），升級旅程展開後之行程列表為帶即時狀態圓點與逐時天氣之垂直時間軸，並重構「我的行程方向」分頁為可點擊直達旅程與細項之交錯時間軸。

## [2.12.1] - 2026-12-29

### Improved / 介面降噪、深層路由與排版修正
- **SPA 路由直達與 History API 整合 ([travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html), [worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js), [wrangler.toml](file:///home/antigravity/tbdavid2019/888travel/wrangler.toml))**：
  - 新增 `/app/*` 清潔路由（`/app/drafts`、`/app/timeline`、`/app/past`、`/app/calendar`、`/app/map`、`/app/trip/:id`、`/app/trip/:id/:sid`、`/app/settings`、`/app/copilot`），支援網址列同步更新、瀏覽器上一頁/下一頁（`popstate`）及 Worker `env.ASSETS` 直接載入回退。
- **精簡上方工具列與 Apple HIG 排版修復 ([travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html), [worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js))**：
  - 將頁首控制列收斂為分段式語言切換鈕 `[ 繁 | EN ]` 與 `38px` 圓形圖示按鈕，大幅減少視覺佔用。
  - 重構唯讀分享頁（`shareTripHtml`）為上標籤＋時間列、下滿寬內文卡片，修正窄螢幕中文斷行成單字孤行問題，並全站落實繁體中文 ≥ 14px 最小字級與 UI 降噪。

## [2.12.0] - 2026-12-29

### Added / 全方位旅行檔案庫、多模態智慧匯入與餐廳菜單點餐預選
- **KV 雲端檔案庫與 RESTful File API ([worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js), [travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html))**：
  - 將二進位／大型文件存放於獨立 Cloudflare KV Key（`file:<uid>:<fid>`，單檔上限 10 MB），Trip 與 Segment 僅保留輕量 `attachments` 參照，確保 `store:<uid>` 與離線快取不被撐大；新增 `/api/v1/files`、`/api/v1/files/:fid`（同時支援 `multipart/form-data` 與 JSON Base64/文字）及對應 App `/files` 端點，支援站內圖片燈箱、PDF 內嵌瀏覽與 Markdown 即時渲染預覽（HTML/SVG 強制附件下載並加上 `X-Content-Type-Options: nosniff` 防護 XSS）。
  - 新增 `POST /api/v1/gpx/parse` 後端 GPX 解析端點，供外部 AI Agent 或 CLI 直接送入 `.gpx` XML 解析路程時間與建立 `hike` 細項。
- **多模態智慧解析匯入（機票截圖 / PDF / Markdown / DOCX / 網友 Link）**：
  - 新增 `POST /api/v1/ingest` 與 `/ai/ingest` 及前端「✨ AI 智慧解析匯入」視窗，支援機票／訂房截圖（Vision OCR）、PDF 電子憑證（Anthropic Document / Gemini Native `inline_data` / 純 JS `FlateDecode` 文字萃取備援）、Markdown / `.docx`（`DecompressionStream` 解析 `word/document.xml`）與具備 SSRF 防護的公開網頁連結擷取（提取標題、OG Metadata、JSON-LD 與內文）。
- **網友連結書籤與餐廳菜單／點餐預選 (`links` & `menu`)**：
  - 新增 `POST`/`DELETE /api/v1/trips/:id/links` 與旅程卡片「攻略檔案庫與網友連結」工具列，方便集中收藏 PTT/部落格/朋友推薦連結並標註來源。
  - 新增 `PUT /api/v1/trips/:id/segments/:sid/menu` 與餐廳詳情互動式菜單儀表板：支援 AI 解析菜單照片/連結或手動加菜，提供 `+`/`-` 點餐數量預選、同行者姓名標註、金額小計，以及高對比大字「🗣️ 給店員看 (Show Waiter)」現場出示模式；唯讀分享頁 (`shareTripHtml`) 同步展示預選餐點與非機票類附件。
- **Markdown 與列印 PDF 匯出**：
  - 新增 `GET /api/v1/trips/:id/export`（`?format=markdown|json`）與前端一鍵複製／下載 `.md` 及 `@media print` 旅遊手冊列印另存 PDF 功能，並同步更新 `llms.txt`、`llms-full.txt` 與 `SKILL.md`。

## [2.11.0] - 2026-12-29

### Added / GPX 登山軌跡整合與路程時間解析 (GPX Hiking Integration & Route Time Analysis)
- **全新細項類別 `hike` 登山健行與 GPX 解析引擎 ([travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html))**：
  - 支援直接拖曳或上傳 `.gpx` 檔案（支援 `<trk>` 多段軌跡 `<trkseg>`、`<rte>` 路線與 `<wpt>` 路標），可在新增旅程時快速建檔、在單一細項表單匯入，或於旅程明細工具列透過「🥾 匯入 GPX」一次批次匯入多條路線。
  - 自動計算里程（Haversine）、3 公尺遲滯濾波去噪之累計爬升/下降、最低/最高海拔、起終點落差與路線型態（環狀 O 型 / A ➔ B 路線），並採用 Douglas-Peucker 演算法精簡軌跡點位以保持雲端 KV 與離線快取輕量化。
- **雙軌路程時間解析與分段 ETA 計算**：
  - **實測軌跡（含 `<time>` 時間戳記）**：自動依目標時區換算起登與結束時刻，精準拆解移動時間、休息/停留時間、移動均速與爬升率（m/h）。
  - **規劃路線（無時間戳記）**：採用 **DIN 33466 山岳步行公式** 計算標準步行耗時，並提供 `0.75x 健腳`、`1.0x 標準`、`1.25x 重裝`、`1.5x 悠閒` 腳程倍率與自訂起登時間，即時動態換算所有 `<wpt>` 路標或自動里程/最高點節點之分段爬升、分段耗時、累計耗時與預計抵達時間 (ETA)，且支援一鍵套用至行程時刻表。
- **互動式軌跡地圖、海拔高度剖面圖與分享相容 ([travel-app.html](file:///home/antigravity/tbdavid2019/888travel/travel-app.html), [worker.js](file:///home/antigravity/tbdavid2019/888travel/worker.js))**：
  - 細項詳情視窗內建零依賴 Web Mercator 路線地圖（支援切換 OSM 街道 / OpenTopoMap 等高線 / 純淨向量底圖）與互動式海拔剖面圖，滑動或觸控剖面圖時可同步連動地圖標點並即時顯示里程、海拔、坡度百分比與耗時。
  - 支援一鍵匯出 `.gpx` 檔案、一鍵導航至登山口座標；後端 `worker.js` 新增 `sanitizeGpxPayload` 安全校驗，並在唯讀分享頁 (`shareTripHtml`)、ICS 日曆說明、AI 行程特助上下文與 Agent API 規格（`llms.txt`、`llms-full.txt`、`SKILL.md`）全面支援 `hike` 與 GPX 摘要。

## [2.10.1] - 2026-12-29

### Added / GitHub Actions Cloudflare Workers 自動部署工作流
- **CI/CD 自動部署 ([.github/workflows/deploy-worker.yml](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/.github/workflows/deploy-worker.yml))**：
  - 新增 `Deploy Cloudflare Worker` GitHub Action：每次推送到 `main` 分支（或手動觸發 `workflow_dispatch`）時自動執行語法編譯與鏡像檔案一致校驗（`cmp`），並透過 `cloudflare/wrangler-action@v3` 自動部署至 Cloudflare Workers。
  - 更新 [README.md](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/README.md) 補充 `CLOUDFLARE_API_TOKEN` GitHub Secret 設定說明。

## [2.10.0] - 2026-12-29

### Added / Multi-Token Agent API Keys (多組獨立 Agent API 金鑰管理)
- **多組獨立 Agent Token 後端與安全性 (`worker.js`)**：
  - 新增 `GET /settings/agent-keys`、`POST /settings/agent-keys`、`PUT /settings/agent-keys/:id` 與 `DELETE /settings/agent-keys/:id`，每個外部 AI Agent（如 Claude、OpenCode、Codex、Cursor）皆可配發獨立標籤名稱的 Bearer Token。
  - 金鑰雜湊索引採用 `agent_tok_hash:<sha256>`，管理面板清單（`user_agent_tok:<uid>:<tid>`）不保存明文金鑰；撤銷時永久保留 revoked tombstone 並寫入不可逆之單調遞增 `agent_tok_revoked:<tid>` / `agent_tok_revoked_before:<uid>`，保留對 `/settings/agent-key` 單鍵輪替與舊版金鑰的相容清除。
- **Agent 金鑰多筆管理介面 (`travel-app.html`, `public/app.html`)**：
  - 「設定 → Agent API」支援輸入名稱（`#agentKeyNameInput`）、新增金鑰（`#agentKeyGen`）、建立時一次性顯示明文並於複製/切換後清空（`#keyOneTimeBox`）、金鑰清單個別改名/撤銷（`#agentKeysList`），以及一鍵全部撤銷（`#agentKeyRevoke`）；通用系統提示詞改用 `<YOUR_AGENT_API_KEY>` 佔位符以避免誤複製。

### Security & Hardening / Passkey、同步與離線快取強化
- **WebAuthn Passkey 與工作階段防護 (`worker.js`, `travel-app.html`)**：
  - Passkey 索引全面改採 `user_pk:<uid>:<credId>`、`passkey_owner:<credId>` 與 `passkey_revoked_before:<credId>`，登入驗證強制檢核 `userVerification: "required"` 與 `purpose === "login"`、限制挑戰重放快取大小並支援註冊冪等重試；區分 `sessionTagged` 與 `user_legacy_cutoff` `[min, max]` 區間避免誤踢舊版密碼/OTP 工作階段，且僅在確定非重試之 4xx 錯誤（排除 `409` 與 `already used`）時呼叫 `signalUnknownCredential`。
- **雲端同步與未定草稿邊界修正 (`worker.js`, `travel-app.html`)**：
  - `runSync` 改於外部 Gmail / Google Calendar 請求完成後對最新儲存庫重新 Rebase 合併，保留同步期間使用者編輯與新建立行程的 `calEventId`，並尊重 `/gmail/rescan`（`seenResetAt`）與 `/plans/reset`（`plansResetAt`），同時限制 `unfiled` 清單上限為 20 筆。
  - `/plans/reset` 與 `/gcal/test` 補齊 `usr_admin` 管理員權限檢查；`PUT /api/v1/trips/:id` 清空行程日期時先轉換既有細項為相對天數；修正手動跨夜退房時間、整數 `day`/`endDay` 驗證、Copilot 提案去重及草稿渲染天數上限（90 天）。
- **Service Worker 快取邊界收緊 (`sw.js`, `public/sw.js`)**：
  - 升級快取命名空間至 `travel-v8`，僅允許靜態殼與 `/screenshots/*` 寫入快取且排入 `e.waitUntil(...)`；離線時僅針對 `navigate` 請求回退 `/app`，非頁面靜態資源不再誤回傳 HTML。

## [2.9.0] - 2026-12-29

### Added / Passkey 無密碼登入與管理功能 (WebAuthn Passkeys Support)
- **WebAuthn Passkey 後端驗證與憑證管理 (`worker.js`)**：
  - 新增 `/auth/passkeys/login/options` 與 `/auth/passkeys/login/verify` 端點，支援可發現憑證（Discoverable Credentials）免輸入帳號快速登入，並以 Web Crypto API (`crypto.subtle`) 進行 CBOR/COSE 公鑰與簽章驗證（支援 `EdDSA` / `ES256` / `RS256`）及防重放計數器檢核。
  - 新增 `/auth/passkeys/register/options`、`/auth/passkeys/register/verify`、`GET /auth/passkeys`、`PUT /auth/passkeys/:id`、`DELETE /auth/passkeys/:id` 與 `PUT /auth/passkeys/profile` 端點，支援 AAGUID 識別與多組裝置 Passkey 管理。
- **前端 Passkey 登入、Conditional UI 與 Signal API 同步 (`travel-app.html`)**：
  - 登入視窗支援 **Conditional UI**（`autocomplete="username webauthn"`）自動填入建議與「**使用 Passkey 快速登入**」按鈕，並於伺服器回傳 `404` 時透過 `PublicKeyCredential.signalUnknownCredential` 通知密碼管理員清除孤立憑證。
  - 「設定 → 一般偏好」新增 **Passkey 通行金鑰管理面板**，提供建立、顯示建立/最近使用時間、重新命名、刪除及更新帳號顯示名稱，並透過 `signalAllAcceptedCredentials` / `signalCurrentUserDetails` 與瀏覽器密碼管理員保持同步。

### Added / 時間未定多天數草稿版本與一鍵排定出發日期 (Undecided Multi-Day Draft Versions & 1-Click Date Locking)
- **時間未定 · 先排天數版本 (`dateUndecided` / `days` / `versionTag`)**：
  - 新增「時間未定」頁籤與行程建立/編輯切換模式，無需先填寫出發與回程日期，即可使用天數滑桿（1–30 天，或自由輸入至 90 天）建立「2 天版」、「3 天版」等多天數草稿行程。
  - 時間未定行程內的細項規劃支援按 **Day 1、Day 2、Day 3...** 相對天數分組與時段 (`startTime` / `endTime` / `endDay`) 編排，並可從任一天數區塊直接點擊新增細項。
  - 支援已定日期與時間未定之間的無損雙向切換（切換為時間未定時自動保留既有細項的相對第幾天與時段）。
- **一鍵複製天數版本 (Clone as Another Duration Version)**：
  - 旅程卡片新增「📋 複製版本」功能，可快速由 2 天版複製出 3 天版（或反之），自動保留既有 Day 1/Day 2 細項並安全調整跨天邊界。
- **一鍵決定出發日期 (`openSetDatesModal` & `POST /api/v1/trips/:id/set-dates`)**：
  - 時間未定草稿卡片提供「📅 決定出發日期」主按鈕，選取實際出發日（可微調回程日）後，自動計算結束日並將所有 `Day 1 ~ Day N` 細項（含時段與跨天住宿）自動換算為真實日曆日期，隨即轉入「即將出發」清單。
- **AI 行程特助、分享與後端 API 全面相容**：
  - AI 行程特助 (`dispatchAiChat` 與 `applyProposal`) 針對時間未定行程改用 `day` / `startTime` / `endTime` 提案格式，一鍵套用自動歸入對應天數。
  - 旅伴唯讀分享頁面 (`shareTripHtml`)、JSON 匯出/匯入 (`doImport`) 與 `/api/v1/trips` RESTful API 完整支援時間未定行程與相對天數細項；`Google Calendar / ICS` 自動安全略過未定草稿。
  - 完整更新 [travel-app.html](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/travel-app.html)、[worker.js](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/worker.js)、[public/app.html](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/public/app.html) 與文件規範。

## [2.8.1] - 2026-10-08

### Enhanced & Typography / 全站字型升級：JetBrains Mono 與 Google Fonts Noto Sans TC (Unified Typography with JetBrains Mono & Noto Sans TC)
- **核心字型全面統一 (Unified Typography System)**：
  - 英文、數字、程式碼、時間軸與標題全面切換為工程美學極致的 **JetBrains Mono**。
  - 繁體中文全站引入 Google Fonts 原生託管之 **Noto Sans TC (思源黑體)**，徹底擺脫系統本機字型差異，確保跨平台（macOS、iOS、Windows、Android）漢字渲染精準、筆畫飽滿一致。
  - 完整更新 [travel-app.html](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/travel-app.html)、[website/index.html](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/website/index.html)、[favicon.svg](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/favicon.svg) 以及 [public/](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/public/) 下所有鏡像發行檔案。
  - 嚴格遵守 Canonical Mirror Rule，通過語法編譯與字節校驗測試。

## [2.8.0] - 2026-10-08

### Added & Architecture / 多租戶架構與可配置自主註冊開關 (Multi-Tenant Architecture & Configurable Registration)
- **多租戶資料隔離與自動平滑遷移 (Tenant Partitioning & Zero-Downtime Auto-Migration)**：
  - 核心儲存庫全面由單一 `store` 升級為依用戶 UID 分區的獨立空間 `store:<uid>`，徹底隔離各用戶之旅程、細項與追蹤資料。
  - 後端初始化自動偵測既有單租戶資料，無痛自動升格遷移為首位最高管理員 (`usr_admin`)，現有所有旅程、細項與設定 100% 完整保留。
- **動態工作階段安全防護 (Dynamic 30-Day Session Tokens)**：
  - 揚棄靜態密碼雜湊 Cookie，全面升級為動態生成之隨機工作階段金鑰 `session:<token>`，具備 30 天滾動生命週期 (TTL)。
  - 登出時立即於伺服器端銷毀 Session，並連帶清除本機對應用戶之快取資料。
- **管理員自主註冊開關與租戶目錄 (Admin Registration Toggle & Tenant Directory)**：
  - 最高管理員專屬「🛡️ 系統管理 (Admin)」設定面板，提供「開放訪客自主註冊」即時開關 (`POST /admin/config`)。
  - 關閉註冊時，訪客註冊請求即由伺服器端嚴格回傳 HTTP 403 阻擋，前端介面自動切換至註冊關閉提示卡。
  - 管理面板即時列出已註冊租戶清單（包含 UID、電子信箱、角色、註冊時間與狀態）。
- **主機 AI 算力防護與嚴格 BYOK 機制 (Host Quota Defense & Strict BYOK)**：
  - 預設關閉共享 AI 算力池 (`shared_ai_pool: false`)，各租戶必須自行填寫個人 API Key (BYOK) 才能調用 AI 隨行特助，徹底防止主機帳單被意外耗盡。
  - 管理員亦可視需求彈性開放共享主機 AI 算力池。
- **雙軌認證介面與 OTP 速率防護 (Tabbed Auth Modal & Resend Rate Limiting)**：
  - 認證彈窗全新改版為頁籤切換之「登入」與「註冊」雙軌介面，支援密碼與 Resend OTP 雙軌認證。
  - 寄送 OTP 導入 60 秒冷卻倒數與每小時次數上限速率限制，並支援 Cloudflare Turnstile 機器人驗證。
- **Codex Code Review 安全加固與邊界隔離 (Codex Review Hardening & Isolation)**：
  - **租戶專屬 Agent API Key**：租戶與管理員的 Agent Bearer Token 全面拆分獨立命名空間 (`user:<uid>:agent_key` 與 `agent_token:<token>`)，外部 Agent 調用嚴格限定在該租戶分區。
  - **管理員專屬端點權限收斂**：`/sync`、`/api/v1/sync`、`/backups`、`/settings/google`、`/settings/resend`、`/settings/places` 等全域與 Google/Gmail 同步操作嚴格限縮最高管理員 (`usr_admin`)，租戶無法越權觸發全域同步。
  - **設定面板非管理員空指針防護**：全數按鈕事件綁定加上 `isAdmin` 與元素存在防護，徹底排除非管理員開啟設定時的 DOM null 異常。

## [2.7.0] - 2026-10-08

### Enhanced & Design / 官網特色全幅視覺 Bento Grid 震撼登場 (Visual Bento Showcase Gallery)
- **全面取代純文字清單 (Visual Bento Showcase Upgrade)**：
  - 徹底揚棄傳統文字階梯，在 [travel.david888.com](https://travel.david888.com/) 重磅推出六大視覺 Bento 卡片矩陣，直接嵌入應用程式真實高清 UI 截圖（High-DPI Screenshots）：
    1. 🤖 **AI 隨行特助 · 雙軌容錯 (Dual-Track AI Copilot)**：展示右側 Copilot 抽屜、自動備援徽章、即時天氣感知與一鍵排入時間軸按鈕。
    2. ⚡ **19 個 Agent RESTful 端點 (Agent-Ready API)**：展示 Agent 設定彈窗、一次性 Bearer Token 生成及標準 `skill.md` / `llms.txt`。
    3. ✈️ **旅程情報卡 · 主備案互換 (Trip Detail & Fallback Swap)**：展示航班、飯店憑證、即時天氣警示與 Plan B 備案方案一鍵互換。
    4. 📅 **365 天年度行事曆與離家統計 (365-Day Calendar & ICS Feed)**：展示全年視覺化日曆區塊、2026 離家天數統計與私有加密 ICS 訂閱串流。
    5. 🌍 **足跡世界地圖 (Been There Map & Flight Arcs)**：展示全球互動地圖、自動起降航線弧線與終生里程統計。
    6. 🔐 **100% 個人雲端私有託管 (Cloudflare KV & Resend OTP Gate)**：展示雙重身分守門、Resend 信箱 OTP 動態碼與每週自動快照。
  - **底部全功能生態導覽 (Ecosystem Parity Ribbon)**：追加 Google 日曆雙向同步、+trip 郵件自動解析、4:5 Instagram 限動分享卡、離線 PWA 本地快取與多時區時差鐘等核心能力標籤。
  - **極致響應式體驗 (Responsive & CJK Craft)**：遵循 Impeccable 工藝標準，支援桌面 12 欄不對稱 Bento 排版與行動端全寬自適應，且繁體中文與英文雙語全面同步。

## [2.6.9] - 2026-10-08

### Enhanced & Design / 官方展示首頁全新登場：AI 隨行特助與 Agent 調用 (Showcase Landing Page Upgrade)
- **展示網頁重磅升級 (Official Showcase Landing Page Upgrade)**：
  - 在官方首頁 [travel.david888.com](https://travel.david888.com/) 正式追加兩大核心能力展示專題：
    1. **翡翠綠「AI 隨行特助」專題面板**：展示抽屜式對話、在地雨天備案與即時品酒推薦，醒目標示「🔄 雙軌自動容錯備援 (Dual-Track Failover)」與「⚡ 1.2s Context Slimming」，並提供一鍵排入備案展示按鈕。
    2. **尊爵深黑 / 寶石藍「AI 代理人原生支援 (Agent-Ready)」終端展示面板**：展示 `POST /api/v1/trips` Bearer 授權調用代碼、19 大 RESTful 端點支援、主流 AI 工具支援清單（Claude Code、Cursor、ChatGPT、Antigravity），並直連 `/skill.md` 規範。
  - **核心特色清單全面煥新 (Feature Word Ladder)**：將特色階梯全面擴充至 10 大項目，納入雙軌 AI Copilot、19 個 Agent 端點、skill.md / llms.txt、Resend OTP 驗證等亮點。
  - **全站雙語字典同步 (Full Bilingual i18n)**：繁體中文與 English 語系全面同步新面板文案。

## [2.6.8] - 2026-10-07

### Changed & Infrastructure / 官方儲存庫正式更名為 888travel (Repository Renamed to 888travel)
- **GitHub 儲存庫正式更名 (GitHub Repository Renamed)**：
  - 儲存庫由 `tbdavid2019/travel-roamradar` 正式更名為 **`tbdavid2019/888travel`**。
  - GitHub Pages 部署站點自動同步更新至：`https://tbdavid2019.github.io/888travel/`。
  - 啟用 GitHub Pages `build_type: workflow` 機制，修復先前尚未啟用 Pages 導致之 Actions 部署失敗問題。
  - 同步更新 `README.md` 醒目置入官方正式站點 (`https://travel.david888.com/`)、Web App 入口、AI 旅程特助 (Copilot) 與 Agent API 完整功能規格，並更新一鍵部署按鈕連結與 Git Clone 指令。

## [2.6.7] - 2026-10-07

### Added & Enhanced / AI 雙軌備援模型機制與對話容錯防護 (Automatic LLM Fallback Model & Fault Tolerance)
- **全面支援 AI 雙軌備援機制 (Automatic Multi-Model Fallback System)**：
  - **後端無縫容錯調度 (Automatic Seamless Failover)**：在 `worker.js` 的 `dispatchAiChat` 與郵件智慧解析 `extractSegments` 中導入雙軌自動切換架構。當主要模型（如 `qwen/qwen3.8-27b`）遇到速率限制 (HTTP 429)、思考長度溢出 (`finish_reason === "length"` 空回覆)、模型文字重複退化 (`REPETITION_DEGENERATION`) 或伺服器異常時，系統會立即於背景無感切換至備援模型（預設為超大參數量且表現穩定的 `openai/gpt-oss-120b`），確保對話與行程規劃不中斷。
  - **設定介面支援自訂備援模型 (Configurable Fallback Model in Settings)**：在「⚙️ 設定 ➔ 🤖 AI 模型」分頁中新增「🔄 自動備援模型 (Fallback Model)」下拉選單與自訂輸入框，具備各大提供者推薦清單（Groq: `openai/gpt-oss-120b`、Gemini: `gemini-2.0-flash`、OpenAI: `gpt-4o-mini`、Anthropic: `claude-3-5-haiku-latest`），並儲存於 Cloudflare KV `llm_config`。
  - **直覺安心的前端備援徽章 (Visual Fallback Badge in Copilot)**：當對話成功透過備援模型挽回時，聊天抽屜中會以珊瑚橘精緻徽章標示 `🔄 已自動啟用備援模型: openai/gpt-oss-120b`，提供清晰透明的反饋。
  - **短 TTL 快取改善 (In-Memory Config Cache with 15s TTL)**：Worker 中的 `getLLMConfig` 採用 15 秒短生命週期快取，既確保每秒高並發時的高效能，又能在使用者修改設定後於 15 秒內全球即時生效。
  - **API 與狀態端點同步 (RESTful API & Status Sync)**：`GET /api/v1/status`、`GET /settings` 及 `POST /settings/llm` 全面支援 `fallbackModel` 欄位。

## [2.6.6] - 2026-10-07

### Enhanced & Fixed / 旅程備註 Markdown 排版與 AI 特助思考對話強化 (Markdown Notes & AI Copilot Resilience)
- **全面支援旅程備註 Markdown 排版與超連結 (Full Markdown & Linkification for Trip Notes)**：
  - **結構化排版 (Structured Markdown)**：原備註直接以純文字輸出，重構後全面支援標題（`#`、`##`、`###`）、粗體（`**`）、斜體（`*`）、無序與有序清單、引言、程式碼區塊及 Markdown 表格。
  - **自動超連結解析 (Auto Linkification)**：文字中所有 `https://...` 網址自動轉化為高雅且具備外連提示箭頭的跳轉連結（`md-link`），解決長串外部資料來源網址無法點擊的問題。
  - **智慧長篇備註摺疊 (Collapsible Notes Container)**：超過 280 字元的詳細規劃說明自動收納於具備底部柔和漸層的優雅容器中，並提供「📖 展開完整備註說明 / ▲ 收合」切換按鈕，兼顧首頁簡潔俐落與完整資訊查閱。
- **徹底修復 AI 特助講不出話（空白氣泡）問題 (Fix Empty Bubble & Infinite Reasoning Loop)**：
  - **根因修復**：先前使用者選擇之 Groq 實驗性模型 `openai/gpt-oss-20b` 具備深度思考機制，且未經修剪的龐大旅程備註與細項造成 Prompt 高達 6,000+ Tokens，導致該模型在 8k 上下文限制下耗盡所有 Token 陷入思考迴圈，未產出任何 `content`（字數為 0）便遭中斷，前端因而渲染出空白對話泡泡。
  - **上下文智能修剪 (Context Slimming)**：於後端 `dispatchAiChat` 智慧過濾 `t.notes` 中重複的網址清單並精煉文字，將 Context 消耗由 6,000+ Tokens 大幅降至 ~500 Tokens，釋放出超過 7,500+ Tokens 充裕回覆空間。
  - **後端空白防禦 (Empty Reply Guard)**：後端偵測到 `finish_reason === "length"` 且文字為空時，主動攔截並返回明確指引，前端亦全面杜絕空白氣泡渲染。
  - **Groq 推薦模型升級 (Optimized Groq Presets)**：優先配置極速、高品質繁體中文的 `qwen/qwen3.8-27b`（Qwen 27B），特助對話延遲縮短至 1~2 秒且不再卡住。
  - **同步升級特助對話 Markdown 表格渲染**：AI 特助產出之雨天備案表格與建議景點全面套用結構化 HTML 表格與清單樣式。

## [2.6.5] - 2026-10-07

### Fixed / 徹底修復細項行程 ISO 日期時間解析與排版 (Fix ISO Datetime Parsing & Eliminate `NaN日` Bug)
- **全面支援 ISO 8601 日期時間解析 (Full ISO 8601 Datetime Parsing Resilience)**：
  - 核心修復：原 `parse(iso)` 函式僅以 `-` 進行字串切割並將第三段強轉數字，當遇到外部 Agent 或 API 傳入的標準 ISO 8601 時間字串（如 `2026-10-11T07:00`）時，`+"11T07:00"` 產生 `NaN`，導致前端全數誤判為 `Invalid Date` 並渲染為 **`NaN日 – NaN日`**。
  - 重構為正規表達式安全提取年、月、日、時、分、秒，無縫兼容 `YYYY-MM-DD`、`YYYY-MM-DDTHH:mm`、`YYYY-MM-DD HH:mm` 與完整 ISO UTC 時間戳。
- **高質感時段區間排版工藝 (Impeccable Itinerary Time-Range Formatting)**：
  - 新增 `fmtSegRange(start, end)` 排版函式：
    - 同日跨時段：呈現清晰緊湊的 **`10月11日 07:00 – 11:00`**（英文：`11 Oct 07:00 – 11:00`）。
    - 跨日長程：呈現 **`10月11日 14:00 – 10月13日 11:00`**。
    - 單日活動：呈現 **`10月11日 07:00`**。
    - 純日期無時間：維持簡潔 **`10月11日 – 10月12日`** 或 **`10月11日`**。
  - 同步將時間軸、規劃項目詳情彈窗（Plan Modal）、AI 助理建議卡片全面換裝為此優雅排版。
- **細項表單完整支援時間欄位（雙軌日期 + 時間輸入）(Dual Date & Time Inputs in Plan Form)**：
  - 徹底解決使用者在介面上無法填寫與編輯具體時間的痛點。
  - 將原本單一的 `<input type="date">` 升級為響應式日期與時間群組：
    - 開始時間 / 日期：`[日期選擇器 📅]` + `[時間選擇器 🕒 (選填)]`。
    - 結束時間 / 日期：`[日期選擇器 📅]` + `[時間選擇器 🕒 (選填)]`。
    - 避免瀏覽器原生 `<input type="date">` 在接收到帶 `T` 的字串時因 HTML5 規格驗證失敗而將值清空的缺陷。
    - 智慧推斷：若使用者僅填寫結束時間而留空結束日期，自動承襲開始日期（例：同日 07:00 至 11:00 只需填一次日期）。
- **行程時間排序核心全面校準 (Aligned segSortKey Engine)**：
  - 前後端（`travel-app.html` 與 `worker.js`）同步更新 `segSortKey`：優先判定 `start` 內之原生時分，次要備援自 `note` 備註提取，徹底根除雙重時間後綴（如 `...T07:00T12:00`），精準實現行程按真實時刻由早至晚流暢排列。

## [2.6.4] - 2026-10-07

### Changed / 品牌名稱全面統一為 888travel (Unify Brand Name to 888travel)
- **品牌英文識別全面定案為 888travel (Official Brand Name 888travel)**：
  - 徹底淘汰過去過渡時期殘留的 `RoamRadar` 與 `888RoamTravel`，全站中英文品牌識別正式統一為 **「888漫步旅遊 · 888travel」**（英文簡稱 **`888travel`**）。
  - 與正式網域 `travel.david888.com` 及 888 生態系（888box, 888a2a）命名體系達成 100% 協調與一致性。
  - 同步更新範圍：
    - **應用程式端**：HTML `<title>`、頂部導航、頁尾品牌徽章、iCalendar `PRODID`（`PRODID:-//888travel//EN`）、Resend 寄件者預設地址（`888travel <onboarding@resend.dev>`）、AI Copilot 歡迎語與說明、Agent API 提示詞模版。
    - **行銷官網與 PWA**：`website/index.html` 與 `public/index.html` 標題、Meta 標籤、OpenGraph、Twitter Card、JSON-LD Schema，以及 `manifest.webmanifest` 的 `name` 與 `short_name`。
    - **後端 Worker 與 API**：`/api/v1/status` 回傳 `service: "888travel"` 與 `version: "2.6.4"`，OTP 登入信件範本與測試信主旨全面更新。
    - **AI Discovery 規範**：`llms.txt`、`llms-full.txt` 與 `SKILL.md`（技能名稱升級為 `888travel-planner`）。
    - 銘謝聲明中完整保留對 Giovanni Brees / RoamRadar 原型架構的誠摯致謝。

## [2.6.3] - 2026-10-07

### Enhanced / 介面排版、圖標工藝與全光譜 Agent API 跨世代升級
- **中英文雙軌字階排版工藝與嚴格漢字底線 (Impeccable Bilingual Typography & CJK Quality Floor)**：
  - **根本區分中英文字形尺度 (Separated Chinese vs English Font Scales)**：中英文字體特性本質迥異。英文採大字懷與單純筆形，12px–13px 仍具備高度可辨識性；而繁體中文方塊字結構繁複、平均 15–30 道交叉筆畫，在螢幕次像素抗鋸齒下極易產生筆畫黏連成墨團。
  - **全域漢字嚴格底線 (CJK Hard Floor 13.5px–15px)**：
    - 徽章 / 標籤 / 類別膠囊 / 統計副標 / 日曆星期：全面提升至 `13.5px`–`14px`（字重 `700`，字距 `0.02em`），徹底拔除中文 12px 模糊反模式。
    - 次要資訊 / 旅程細項備註 / 地址 / 提示：提升至 `14.5px`–`15px`（行高 `1.65`）。
    - 按鈕 / 表單標籤 / 分頁切換：規範為 `15px`–`15.5px`（字重 `600`–`700`，最低高度 `42px`）。
    - 表單輸入框：鎖定 `16px`（徹底根除 iOS Safari 點擊聚焦縮放）。
    - 區塊標題與彈窗標題：`16.5px`–`22px`。
  - **行動端 RWD 閱讀保證 (Mobile CJK Immunity)**：在手機小螢幕下嚴格保護中文文字不低於 14.5px，按鈕點擊熱區維持 42px，徹底解決「切換中文太小、手機排版失衡」的痛點。
- **零依賴 Lucide SVG 圖標系統全面置換 (Zero-Dependency Lucide SVG Icon Registry)**：
  - 提取 50+ 個官方 Lucide Stroke SVG 圖標，全面取代傳統 Emoji 圖形反模式。
  - 頂部工具列、5 大主導航分頁、旅程操作卡、細項行程、設定 5 大分頁、AI 抽屜、頁尾全面換裝統一筆畫與質感的現代向量圖標。
- **修復獨立規範文件 UTF-8 編碼與 MIME 協商 (Fix UTF-8 Charset & MIME for Discovery Docs)**：
  - 徹底解決瀏覽器直接打開 `/llms.txt`、`/llms-full.txt` 與 `/skill.md` 時因缺少 `charset=utf-8` 標頭而導致繁體中文被誤判為 Big5 亂碼的物理問題。
  - 將獨立端點轉交由 Worker 動態處理並嚴格注入 `Content-Type: text/plain; charset=utf-8` 與 `Cache-Control: public, max-age=0, must-revalidate`，同時支援 `HEAD` 探測與動態 Origin 網域名稱代換。
  - 配置 `public/_headers` 確保所有靜態資源與 MIME 類型均附帶 UTF-8 編碼保護。
- **全光譜外部 AI Agent RESTful API 完整覆蓋 (Full-Spectrum Agent API 19 Endpoints)**：
  - 全面擴充 `/api/v1/*` 端點，100% 覆蓋 RoamRadar 所有中樞能力：
    1. `GET /api/v1/status`：實例健康狀態、旅程統計、整合服務開通狀態。
    2. `GET`, `POST`, `PUT`, `DELETE /api/v1/trips`：多日旅程完整 CRUD。
    3. `POST`, `PUT`, `DELETE /api/v1/trips/:id/segments`：7 大類別細項行程單項與高效批次操作。
    4. `POST /api/v1/trips/:id/segments/:sid/swap-fallback`：一鍵備案切換 API，隨時將主方案與備案互換。
    5. `POST /api/v1/places/search` & `POST /api/v1/places/details`：真實 Google Places 餐廳與景點探勘、營業時間與地圖直連。
    6. `GET`, `POST`, `DELETE /api/v1/wishes`：願望清單與機票雷達追蹤。
    7. `POST /api/v1/sync`：即時觸發 Google Calendar 與 Gmail 雲端背景同步。
    8. `GET /api/v1/backups` & `GET /api/v1/export`：雲端每週快照清單與全量 JSON 匯出備份。
    9. `POST /api/v1/copilot/chat`：供外部 Agent 直接調用內建旅行特助與情境脈絡對話。
  - 同步全面升級動態與靜態規範文件：`/llms.txt`、`/llms-full.txt`、`/skill.md`。

---

## [2.6.2] - 2026-10-07

### Enhanced / 介面與架構重大升級
- **模組化分頁式設定面板 (Modular Tabbed Settings Modal)**：
  - **徹底告別無限制向下捲動 (Endless Scroll Eliminated)**：將原本冗長混雜的單一設定清單，重構為頂部切換之 5 大聚焦分頁：
    1. **`👤 一般偏好 (General)`**：語言切換、預設出發基地、常駐基地時區、度量單位、Worker 雲端同步網址、工作階段登出。
    2. **`🤖 AI 模型 (AI Model)`**：內建 Copilot 對話助理與郵件智慧解析之 LLM 提供者、Base URL、模型選擇（即時抓取有效清單）、API 金鑰。
    3. **`⚡ Agent API`**：專屬外部 AI Agent（Claude Code、Antigravity、Cursor、ChatGPT 等）規劃之 RESTful API 控制台。
    4. **`🔄 同步服務 (Sync & Services)`**：Google Calendar & Gmail OAuth 連線整合、Google Places API 查詢設定、Resend OTP 郵件發送服務。
    5. **`💾 備份與資料 (Backup & Data)`**：JSON 旅程匯出/匯入、日曆訂閱網址 (ICS)、雲端自動快照 (Snapshots)、危險資料清除區。
  - **行動端 RWD 深度適配**：分頁列支援平滑橫向滾動與觸控吸附，各分頁內容高度適中，大幅提升手機與各螢幕尺寸操作舒適度。
- **高標準 API 金鑰單次顯示安全架構 (Strict One-Time Key Display Architecture)**：
  - **金鑰明文只顯示一次**：遵從現代安全標準（如同 OpenAI、Stripe、GitHub），在使用者點擊「產生 / 重新產生金鑰」時，系統即時彈出醒目高對比之專屬保存面板（提示「僅顯示這一次」並提供「📋 一鍵複製金鑰」與「✓ 我已妥善保存」）。
  - **後端唯讀永久遮罩保護**：`GET /settings/agent-key` 端點不再回傳明文金鑰，改為唯讀遮罩（如 `rr_agent_...****`），前端徹底移除「👁️ 顯示」按鈕。若金鑰忘記或遺失，必須主動「重新產生金鑰」。
- **獨立動態規格網址與頁尾常駐入口 (Standalone Canonical URLs & Footer Integration)**：
  - **獨立 URL 端點**：外部 AI Agent 規範（`/llms.txt`、`/skill.md`、`/llms-full.txt`）完全獨立運作，後端動態綁定伺服器實際網域，隨未來 API 擴充與演進實時更新，免去手動貼附靜態大檔案的落後作法。
  - **App 與官網頁尾常駐導覽 (Footer Integration)**：
    - 主應用程式底部新增質感頁尾（`.app-footer`），常駐提供 `🤖 llms.txt` · `📄 skill.md` · `📚 Agent API` 獨立外連。
    - 官網 Landing Page (`website/index.html`) 頁尾同步追加機器可讀規範索引與 Agent API 入口。
  - **動態系統提示詞同步更新**：一鍵複製的 Agent 系統提示詞改為直接引導 AI Agent 動態讀取 live standalone URLs，確保外部 Agent 永遠獲取最新端點與呼叫協議。

---

## [2.6.1] - 2026-10-07

### Enhanced / 介面與字體全面升級
- **Impeccable 中文字體工藝規範與最小字號底線 (CJK Chinese Typography Standard & 12px Hard Floor)**：
  - **嚴格中文字號底線 (12px Hard Floor)**：依據漢字筆畫複雜度（方塊字密實度）規範，全面廢除 9px–11px 之微型文字，將所有徽章、標籤、狀態膠囊、統計副標、日期格式全數提升至絕對底線 `12px`（搭配 `padding: 3px 9px` 與 `line-height: 1.35`），杜絕抗鋸齒造成的筆畫黏連模糊。
  - **清晰層次字階系統 (Type Scale Hierarchy)**：
    - 次要資訊 / 元資料 / 備註：升級至 `13px`–`14px`（行高 `1.55`–`1.65`），顯著提升長時間閱讀舒適度。
    - 按鈕 / 分頁導航 / 區塊標題：規範為 `14px`–`15px`（字重 `600`–`700`，點擊目標 `min-height >= 38px–40px`）。
    - 內文 / 筆記 / AI 對話氣泡：統一為 `15px`–`16px`（行高 `1.6`–`1.65`）。
  - **漢字字距與行高修復**：中文字體 (`html[lang*="zh"]`) 全面解除負字距設定（`letter-spacing: 0`），標題行高提升至 `1.25`，解決筆畫橫向穿插與頂部被裁切之反模式。
  - **WCAG AA 對比度強化**：全域次要文字顏色 `--muted` 自 `#736B5E` 深化為 `#635B4E`（在 `#ECE7DC` 米紙底色下達 5.03:1 對比度，中文環境為 `#5E5648` 達 5.87:1），通過 WCAG 2.1 AA 標準。
- **行動端 RWD 深度優化 (Mobile RWD & iOS Immunity)**：
  - **防範 iOS Safari 強制縮放**：針對行動端表單元件（`.field input`、`select`、`textarea`、`#s_llm_model`、`.copilot-input`）全面鎖定 `font-size: 16px`，徹底根絕 iPhone 點擊輸入框時畫面被非預期放大的破壞性體驗。
  - **導航標籤防縮放**：在 `@media (max-width: 760px)` 環境下，保持分頁標籤 `14px`，並搭配原生水平滑動捲軸，避免縮減為 13px 導致辨識困難。
  - **觸控熱區擴大**：卡片輔助按鈕（`.card-acts .mini`）最低高度擴增至 `38px`，字體設定為 `13.5px`，提升單手操作點擊命中率。
  - **官網 Landing Page 同步升級**：`website/index.html` 同步對齊中文字體排版標準，標籤文字最低 `12px`，維持品牌全網體驗一致。

---

## [2.6.0] - 2026-10-07

### Added / 新增功能
- **應用程式內建 AI 行程特助 (In-App AI Copilot Chat Drawer)**：
  - **響應式對話抽屜與底板**：桌面端右側滑出抽屜（`width: 440px`），手機端原生 `85dvh` 底板，全面支援 `overscroll-behavior: contain` 滾動鎖定與 `env(safe-area-inset-bottom)` 安全邊界。
  - **頂部導航與旅程卡片雙入口**：頂部導航列提供「✨ AI 助理」，旅程卡片操作區提供「✨ AI 規劃」，點擊自動綁定當前旅程情境。
  - **情境脈絡精簡注入 (Context Slicing & TPM Protection)**：後端自動擷取當前旅程日期、地點與已排細項，濃縮為一行式結構化標記 (`[{start}] {type}: {name} ({note}) [地點: {address}] [備案: {fallback}]`)，大幅節省 Token 並避免 Groq / 快取模型的速率超限。
  - **多模型後端閘道 (`POST /ai/chat`)**：支援 Anthropic 原生 System Prompt 與 OpenAI 相容規範（Gemini, Groq, DeepSeek, OpenAI），提供 `NO_LLM_KEY` (400) 與 `RATE_LIMITED` (429) 標準錯誤碼。
  - **結構化提案卡片與一鍵套用 (Structured Proposal Cards & 1-Click Apply)**：
    - AI Assistant 在對話中輸出 `:::proposal` 結構化區塊，前端容錯解析程式碼標籤與結尾逗號，渲染為高對比互動卡片。
    - 支援 7 大行程類別與備案預覽（`fallback`）。
    - 點擊「✓ 確認套用至行程」自動標記 `source: "manual"`（遵守手動不可侵犯法則），寫入雲端 KV 並立即更新時間軸與列表，提案卡片即時鎖定並防範重複點擊。
  - **極致嚴格防護**：全對話文字與欄位經 `esc()` 消毒預防 XSS 漏洞；未配置金鑰時提供單鍵直達「設定」面板之指引卡片。

---

## [2.5.0] - 2026-10-07

### Added / 新增功能
- **AI Agent 程式化介面與專屬權限架構 (RESTful Agent API & Bearer Authentication)**：
  - **RESTful `/api/v1` 端點**：推出專為外部 AI 代理（Claude Code、Antigravity、Cursor、Windsurf、ChatGPT Custom GPT 等）量身打造的標準 RESTful API，全面支援 `GET`、`POST`、`PUT`、`DELETE` 操作與 CORS 跨來源存取。
  - **獨立 Agent API Key (`rr_agent_...`)**：採用專屬且具隨機高熵的 Bearer Token，與管理者帳號密碼完全隔離，可隨時自設定面板產生、重新簽發或單鍵撤銷，兼顧極致便利與防禦深度。
  - **旅程全生命週期 CRUD (`/api/v1/trips`)**：外部 Agent 可列出全部旅程（包含摘要統計、時區及細項計數）、查詢單趟旅程、建立新旅程、更新目的時區與說明，以及完整刪除旅程。
  - **細項原子與高吞吐批次規劃 (`/api/v1/trips/:id/segments`)**：
    - 支援單筆新增與高效批次陣列傳入（單一 HTTP 請求即可寫入整趟多日行程，大幅節省 LLM Token 與往返延遲）。
    - 支援修改細項與單鍵安全刪除，內建自動墓碑記憶（Tombstoning in `store.deletedSegs`），杜絕後續背景同步復活。
  - **手動資料不可侵犯守護 (The Manual Invariant Protection)**：
    - 所有透過 Agent API 新增或變更的項目皆強制鎖定 `source: "manual"`，背景 Google Calendar 與 Gmail 同步引擎絕對無法覆寫或抹除 Agent 與人類精心規劃的行程。
  - **全 7 大類別與替代備案全面連動**：完整涵蓋 `flight`、`hotel`、`restaurant`、`rail`、`car`、`ride`、`other`，並原生支援 `fallback` 備案物件注入。

- **機器可讀規格與標準 Agent Skill 匯出 (`llms.txt`, `llms-full.txt`, `SKILL.md`)**：
  - **標準 `llms.txt` 與 `llms-full.txt`**：於根路徑公開提供符合 llmstxt.org 標準之規範清單與完整 API 參考手冊，供網路爬蟲與 AI 客戶端零門檻探索。
  - **標準 Agent Skill 規格 (`SKILL.md`)**：依現代 Coding Agent 規範產出含 YAML Frontmatter、工具定義、資料格式與最佳實踐之技能檔，支援 `GET /skill.md` 公開檢索。

- **設定面板全新「AI Agent 開發與整合」專區 (In-App AI Agent Integration Hub)**：
  - **API 金鑰管理**：提供「產生 / 重新產生金鑰」、「顯示/隱藏密碼遮罩」、「一鍵複製金鑰」與「撤銷金鑰」完整控制面板，狀態一目了然。
  - **一鍵複製動態系統提示詞 (Copy Dynamic Agent System Prompt)**：一鍵複製已預先自動填入**當前 instance 伺服器網址**與**有效 Bearer Token**的完整 Prompt，直接貼給任何 LLM 即可瞬間學會操作 RoamRadar 為人類規劃旅遊！
  - **SKILL.md 下載與複製**：提供「複製 SKILL.md」與「下載 SKILL.md」按鈕，方便隨時匯入本地專案或分享給協作團隊。

---

## [2.4.1] - 2026-10-07

### Enhanced / 介面與功能全面優化
- **細項規劃 7 大類別整體視覺一致性與動態情境表單 (Comprehensive 7-Category Design & Dynamic Form Placeholders)**：
  - **統一圖標選單**：為所有規劃類別全面補齊專屬 Emoji 圖標（✈️ 航班、🏨 飯店 / 住宿、🍽️ 餐廳 / 美食、🚗 租車自駕、🚕 接駁 / 叫車、🚆 鐵路 / 高鐵、📌 景點 / 其他項目），徹底告別單一項目突兀的不對稱感。
  - **動態情境欄位與範例提示**：在下拉選單切換類別時，名稱、地點/路線、細節備註、預訂代號、備案欄位（名稱/地址/備註）與 Google 查詢按鈕文字即時聯動切換為專屬情境範例（例如選擇航班時提示機場/航廈與機票代碼，選擇租車時提示取車門市與 ETC 保險等）。
  - **時間軸與詳情卡片統一標籤**：旅程時間軸及詳情卡片中的類別標籤全面對齊 Emoji 視覺，強化行程一覽時的辨識度。
  - **Google Places 狀態即時穿透與快取**：Worker 端 `/auth/status` 公開端點直接回傳 `googlePlacesConfigured` 布林狀態，前端於本機持久化快取，確保在任何頁面載入與登入狀態下皆能零延遲偵測 Places API 並解鎖按鈕。


### Added / 新增功能
- **Google Places API 景點/餐廳評分與營業時間查詢 (Google Places Integration with Conditional Visibility)**：
  - **環境變數與金鑰支援**：支援 Cloudflare Worker Secrets / 環境變數 `GOOGLE_PLACES_API_KEY`，亦可直接於「設定」彈窗中的專屬區塊輸入並安全加密存入 Worker KV。
  - **嚴格條件式隱藏規範**：**若未設定 API Key，細項編輯表單中的 Google Places 查詢功能與按鈕將完全自動隱藏**；設定後則自動解鎖「📍 Google 查詢景點/餐廳評價與營業時間」功能。
  - **即時檢索與一鍵套用**：支援 Text Search 查詢全球餐廳、咖啡廳、景點，即時取得星級評分（⭐ Rating）、評論數（Reviews）、當前營業狀態（🟢 營業中 / 🔴 休息中）與格式化地址，並可選擇一鍵套用至「主要行程」或「備用替代方案」。
  - **金鑰連線測試**：設定彈窗中提供「測試 Places 查詢」連線診斷按鈕，即時回傳檢索結果以驗證 Google Cloud 權限與 API 開通狀況。

- **旅程彈性備案系統與一鍵切換機制 (Travel Fallback Plan & One-Click Switch)**：
  - **細項規劃備案摺疊卡 (`+ 備用替代方案`)**：
    - 在細項規劃表單中內建醒目的 `+ 備用替代方案 (Fallback Plan)` 摺疊展開卡，專為旅行中客滿、突發休業、趕不上行程或氣候變因設計。
    - 支援填寫備案名稱、備案地點/地址與備案備註（如營業時間、備用電話、免排隊備註等）。
  - **時間軸備案狀態徽章**：
    - 行程列表中若該細項已設定備案，自動呈現 `💡 備案已就緒` 優雅徽章與次要提示線（`↳ 備案: 名稱 · 地址`），讓旅人隨時一目了然、安心出行。
  - **細項詳情專屬備案卡片與一鍵切換 (`🔄 切換為主要行程`)**：
    - 點開規劃詳情即呈現獨立的高對比「💡 替代備案方案」卡片，提供「🗺️ 導航至備案」即時地圖導航。
    - 旅途中一旦遇上餐廳客滿或未營業，點擊 **`🔄 切換為主要行程`**，系統將以毫秒級速度**將備案與主行程原位互換**（原主行程退為備案），並即時同步至雲端 KV，解決真實旅行中最棘手的即興改期痛點。

- **第一公民「餐廳美食」細項類別 (First-Class Restaurant Plan Support)**：
  - 將 `restaurant`（🍽️ 餐廳 / 美食）正式加入細項規劃首選類型，賦予代表性活力暖色系與色彩層次（`--restaurant: #FF5A35`）。
  - 自動於郵件 AI 解析、行事曆智慧識別中支援各類知名美食關鍵字（`cafe`、`bistro`、`ramen`、`sushi`、`michelin`、`tabelog` 等）。

---

## [2.3.0] - 2026-10-06

### Added / 新增功能
- **全方位時區支援與即時目的地時差鐘 (Comprehensive Timezone & Jet Lag Support)**：
  - **本人出發地時區 (Home Base Timezone)**：
    - 「設定」彈窗新增常駐出發地時區設定（`homeTz`），預設自動偵測瀏覽器時區（如 `Asia/Taipei`），亦可從主流國際時區選單手動切換，並自動同步至 Worker 端。
    - 出發地預設由作者原版的葡萄牙波爾圖（`OPO`）在地化校正為台灣台北（`TPE`）。
  - **目的地時區自動解析 (Destination Timezone Auto-Resolution)**：
    - 結合 Open-Meteo Geocoding 即時回傳之地理時區與內建全球主要機場 `IATA_TZ` 快速對照表，自動為全球目的地精準判斷 IANA 標準時區代碼（如 `Asia/Tokyo`、`Europe/Paris`、`America/New_York`）。
    - 旅程編輯表單新增「目的地時區」欄位，支援使用者自訂或留空自動解析。
  - **卡片即時時區鐘與時差標籤 (Live Destination Clock & Jet Lag Chips)**：
    - 旅程卡片頂部資訊列新增即時時差徽章：例如 `🕒 18:45 (Tokyo · 快 1 小時)`、`🕒 11:45 (Paris · 慢 6 小時)`、`🕒 17:45 (Taipei · 無時差)`，帶有完整 UTC Offset 與雙向時區對比提示。
    - 旅程進行中（Live Travelling）時，提供最直接的當地即時鐘顯示。
  - **日曆訂閱 (ICS) 時區相容**：
    - 匯出之 ICS 訂閱 feed 與個別行程全面注入 `X-WR-TIMEZONE` 與事件時區宣告，防止外部日曆 App 匯入時產生跨日位移。
- **原生模型下拉選單與雙向同步 (Native LLM Model Select Dropdown & Two-Way Sync)**：
  - 全面揚棄跨平台相容性不佳的 `<datalist>`，改以標準原生 `<select id="s_llm_model_select">` 下拉選單搭配微調輸入框 `<input id="s_llm_model">`。
  - 點擊「🔍 取得可用模型清單」後，完整展開所有 API 回傳之有效模型清單（如 Groq 12 個模型全數可見可選），點選任一項目即自動填入模型 ID。
  - 支援 `✏️ 手動自訂輸入…` 與輸入框雙向即時聯動，並內建主流提供者常用模型推薦預設（Gemini、OpenAI、Groq、DeepSeek、Anthropic）。
  - 通過 Codex Code Review 嚴格審查，具備無死鎖事件同步、XSS 轉義防護與無障礙 `aria-label` 標籤支援。

- **全新品牌視覺圖示 (888 Travel Brand Icons)**：
  - 全站圖示改版為活力珊瑚橘底（`#FF5A35` 漸層）搭配純白粗體「888 Travel」微軟圓角（Squircle）設計。
  - 同步重繪並生成包含 `favicon.svg`、`favicon.ico`、`favicon-32x32.png`、`favicon-16x16.png`、`icon-180.png`、`icon-192.png`、`icon-512.png` 之全套高清 PWA 與桌面/手機 Favicon 資源。

### Changed / 改善與優化
- **官網頁尾作者標註與致敬更新 (Author Attribution & Credit)**：
  - 官網（Landing Page）頁尾正式更新為 **`Created with ❤️ for travel, by david888.com（修改於 Giovanni Brees）`**（英文版：`adapted from Giovanni Brees`），同時保留原作者連結致敬，明確標示 `david888.com` 為目前維護與分支修改者。
- **免跳轉 GitHub，直連 App 體驗 (Direct App Access CTAs)**：
  - 首頁底部巨型按鈕、頂部導航列與 Hero 區塊的行動呼籲（CTA）全面改為 **「直接開啟 888漫步旅遊」** / **「立即開啟 888漫步旅遊」**，直接連結進入 `https://travel.david888.com/app`，不再引導前往 GitHub 倉庫，為一般使用者帶來更即時純粹的 Web App 入口體驗。
- **線上生產環境域名切換至 travel.david888.com (Production Domain Configuration)**：
  - 正式將官方生產環境網址切換為 **`https://travel.david888.com`**，並同步至 `wrangler.toml` 的自訂網域宣告（`routes`）與 Cloudflare 邊緣路由。
  - 官網所有 `canonical`、`og:url`、`og:image`、`twitter:url`、`twitter:image` 以及 JSON-LD Structured Data 全面切換至 `https://travel.david888.com`，達成最佳 SEO 權重與社群卡片體驗。
- **網站地圖與搜尋引擎標註校正**：
  - `sitemap.xml` 與 `robots.txt` 域名更新為 `https://travel.david888.com`，結構化資料（JSON-LD）亦加入 `david888.com` 作者標記。
- **清理提供者選單名稱 (Sanitized Provider Dropdown)**：
  - 徹底移除選單標籤中寫死的具體模型名稱（如不再標註已變動或廢棄的 `(GPT-4o mini)`、`(極速 Llama 3.3)` 等），改採純粹提供者品牌名稱。
  - Worker 端後備預設模型全面升級為主流活躍版本，並增強 API 呼叫失敗時的詳細錯誤日誌，提升除錯透明度。

---

## [2.2.0] - 2026-10-06

### Added / 新增功能
- **全方位品牌重塑 (Rebranding to 888漫步旅遊 · 888RoamTravel)**：
  - 繁體中文正式名稱定名為 **「888漫步旅遊」**，英文名稱定名為 **「888RoamTravel」**。
  - 全面更新於 PWA Manifest、Web App 導覽列與動態標題、形象官網、ICS 日曆訂閱名稱（`X-WR-CALNAME`）與所有文件。
- **多模型與 OpenAI 相容 LLM 智慧郵件解析 (Universal LLM Provider Expansion)**：
  - 突破原先僅支援 Anthropic 單一廠商的限制，全面支援任何 OpenAI 相容端點（OpenAI-Compatible Base URL）：
    - **Google Gemini**（透過官方 OpenAI 相容端點 `https://generativelanguage.googleapis.com/v1beta/openai`，搭配 `gemini-2.0-flash`）
    - **OpenAI**（`gpt-4o-mini` 等）
    - **Groq**（極速推論 `llama-3.3-70b-versatile`）
    - **DeepSeek**（`deepseek-chat` 高 CP 值模型）
    - **Anthropic Claude**（原生 Messages API，預設 `claude-haiku-4-5`）
    - **自訂端點 (Custom)**（支援 Ollama、LocalAI、OpenRouter 等自建或第三方推論服務）
  - 「設定」彈窗內建提供者選單，切換時自動帶入推薦之 Base URL 與模型名稱；亦可透過 Worker 環境變數（`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_PROVIDER`）無介面靜態配置。
- **Resend API 郵件寄送服務整合 (Resend API Integration)**：
  - 支援串接 [Resend](https://resend.com) API（`RESEND_API_KEY`、`RESEND_FROM`），具備伺服器端寄送與發送測試信驗證功能。
  - 「設定」視窗可即時設定 API Key 與寄件者地址，並提供「發送測試郵件」一鍵連線驗證。
- **信箱一次性驗證碼登入 (Email OTP Login)**：
  - 登入畫面提供「密碼登入」與「信箱驗證碼 (OTP)」雙模式切換。
  - 支援發送 6 位數數字安全驗證碼至管理員信箱，具備 10 分鐘有效期限（TTL 600s）、60 秒防刷重發冷卻計時器與 5 次錯誤防暴力嘗試防護。
  - 驗證成功後無縫派發等同密碼認證之 30 天 HttpOnly Session Cookie 與 X-Auth Token。

### Changed / 改善與優化
- **中英文字級與字體工藝調教 (CJK Typography & Impeccable Craft)**：
  - 針對中文字元筆劃繁複且為全形方塊字之特性進行深度排版校準：
    - 徹底移除直接套用英文字元之寬鬆字距（如 `.22em` / `.32em`），繁體中文統一校準為自然且緊湊的 `0.02em ~ 0.05em`。
    - 提升所有標籤、徽章（Badges）、規劃類型、月份日期之最小字級至 12px ~ 13px，杜絕中文字元糊成一團的反模式。
    - 調整漢語標題行高（`line-height: 1.15 ~ 1.25`）與文字行高（`1.6 ~ 1.7`），徹底防止中文字元破音字、上下筆劃被裁切之問題。
    - 自適配響應式標題字級，避免中文字元在手機狹小螢幕上溢出。
- **後端安全與 CORS 標頭放行**：
  - Worker CORS 標頭全面補齊 `X-Auth`，確保跨域或 API 呼叫順暢無阻。

---

## [2.1.0] - 2026-10-06

### Added / 新增功能
- **全站多語系支援 (Full i18n Support)**：
  - **Web App (`travel-app.html` & `public/app.html`)**：
    - 頂部導覽列新增 `🌐 繁體中文 / EN` 快速切換按鈕，切換時即時更新介面，無需重新整理頁面。
    - 「設定」彈窗內新增「語言 (Language)」下拉選單，與頂部按鈕狀態雙向同步。
    - 使用者語系偏好自動持久化於 `localStorage`（鍵名：`travel:lang`）。
    - 完整繁體中文化所有核心視圖：旅程卡片（即將啟程 / 歷史回憶 / 足跡地圖 / 時間軸 / 行事曆）、新增/編輯規劃細項、想去的目的地、更換相片、社群分享卡片（Instagram 限時動態 9:16 卡片與年度回顧 Wrapped）、登入驗證牆、完整使用指南（Help）。
    - Google 行事曆、Gmail 同步與 Anthropic AI 郵件解析連線診斷、雲端自動快照（一鍵還原）及 ICS 日曆訂閱引導全數支援雙語。
  - **形象首頁 (`website/index.html` & `public/index.html`)**：
    - 頂部導覽列新增語系切換器與快速「開啟 App」按鈕。
    - 結構化雙語字典 `DICT`，完整涵蓋 Hero 區塊、四大核心亮點卡片、互動式旅程卡片預覽、三步驟自架部屬指引、使用者評價及頁尾版權聲明。
    - 點擊切換時以微動態即時置換 DOM 文案，並與 App 端共享語言設定。
  - **PWA 安裝清單 (`manifest.webmanifest` & `public/manifest.webmanifest`)**：
    - 應用程式名稱在地化為 `RoamRadar 旅遊雷達`，並補齊雙語應用說明。
  - **AI 代理人協同規範 (`AGENTS.md`)**：
    - 建立跨 AI 代理人（Antigravity, Cursor, Claude Code, Copilot 等）通用的工程架構手冊、資料模型不變式（Invariant Rules）、鏡像同步守則與語意規範。

### Changed / 改善與優化
- **文件全面升級與重構 (Documentation Revamp)**：
  - 大幅重寫 [`README.md`](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/README.md)，採用繁體中文優先排版，補齊完整產品特色表格、快速部署按鈕（A/B 方案）、手機 PWA 安裝指南、專案架構說明、鏡像原則與常見問答。
- **字型與排版優化 (Typography & Font Stack)**：
  - 遵循 `impeccable` 設計規範，補齊 `-apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", "Heiti TC", "Microsoft JhengHei"` 字型備援，確保在 macOS、iOS、Windows 與 Android 各裝置上皆具備高度清晰與舒適的繁體中文字級閱讀體驗。
- **在地化日期格式**：
  - 日期區間格式化依據語系動態適配（例如中文呈現 `2026年 9月15日 – 9月18日`）。
- **鏡像同步 (Mirror Compliance)**：
  - 嚴格遵守專案發布規範，將根目錄原始碼無縫同步至 `public/` 目錄。
- **獨立儲存庫建立 (Standalone Repository)**：
  - 移除上游 Fork 網絡綁定，正式建立為獨立原創儲存庫。

### Removed / 移除檔案
- **清理舊版專用指令檔**：
  - 刪除 `CLAUDE.md`，由現代化、跨平台的通用規範 [`AGENTS.md`](file:///Users/david/Documents/git/tbdavid2019/travel-roamradar/AGENTS.md) 全面接替。

### Compatibility / 相容性保證
- **後端資料結構完整相容**：
  - 保留所有底層列舉值與儲存結構（`type: "flight" | "hotel" | "car" | "ride" | "rail" | "other"`、`source: "manual" | "calendar" | "gmail"`），完全相容 Cloudflare Worker 雲端同步、KV 儲存、ICS Feed 匯出與 JSON 備份還原。

### Acknowledgments / 致謝
- 誠摯感謝原作者 **[Giovanni Brees](https://www.giovannibrees.com)** 開源打造出優雅強大的 RoamRadar 個人旅遊中樞！

---

## [2.0.0] - 2026-07-24

### Added
- Rebranded project to RoamRadar.
- Public, self-hostable travel hub without private network dependencies.
- Cloudflare Workers + KV single-tenant architecture.
- Automatic booking ingestion from Google Calendar and Gmail (via Anthropic Claude Haiku).
- Forward-any-email (+trip) parsing pipeline.
- Interactive timeline, year-in-review calendar, and "been-there" world map.
- Story-ready 9:16 social share cards and yearly Wrapped stats.
- Weekly automated snapshot backups with one-tap restore.
