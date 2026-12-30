# ✈️ 888漫步旅遊 · 888travel — 個人專屬雲端旅遊行程中樞

> **免費、開源、零建置、100% 自我託管的 AI 原生旅遊規劃中樞。**  
> 運行於你自己的 Cloudflare Workers + KV 免費額度，零主機費、資料隱私全掌握。將機票、住宿、餐飲預選、登山 GPX 軌跡、多路線雨天備案、預算人數與「💵 僅收現金」提醒，整合進即時雙時區與天氣連動的動態時間軸。
>
> *A zero-build, privacy-first personal travel hub running free on your own Cloudflare Workers & KV. Full Traditional Chinese (繁體中文) & English bilingual UI, interactive timeline sharing, GPX Effort Point (EP) analytics, multi-route day switching, and RESTful AI Agent API (`/llms.txt` & `/skill.md`).*

<p align="center">
  <a href="https://travel.david888.com/"><img src="https://img.shields.io/badge/Official%20Site-travel.david888.com-1E40FF?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Official Site"></a>
  <a href="https://travel.david888.com/app"><img src="https://img.shields.io/badge/Live%20App-/app-1B8A57?style=for-the-badge&logo=safari&logoColor=white" alt="Live App"></a>
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tbdavid2019/888travel"><img src="https://img.shields.io/badge/Deploy-Cloudflare%201--Click-F38020?style=for-the-badge&logo=cloudflareworkers&logoColor=white" alt="Deploy to Cloudflare"></a>
</p>

<p align="center">
  <a href="https://travel.david888.com/skill.md"><code>/skill.md</code></a> ·
  <a href="https://travel.david888.com/llms.txt"><code>/llms.txt</code></a> ·
  <a href="https://travel.david888.com/llms-full.txt"><code>/llms-full.txt</code></a> ·
  <a href="CHANGELOG.md"><code>CHANGELOG.md</code></a>
</p>

<p align="center">
  <img src="docs/screenshots/travel-demo.gif" alt="888漫步旅遊 介面展示" width="340">
</p>

---

## 🧭 介面預覽 (Showcase)

| 單趟聚焦 Hero × 預算加總與現金提醒 | 唯讀分享交錯時間軸 × 雨天備案即時試算 | 細項編輯 × 每人計價與僅收現金提醒 |
|:---:|:---:|:---:|
| ![單趟聚焦 Hero 與單日整趟預算](docs/screenshots/focus-budget-hero.png) | ![唯讀分享時間軸與即時天氣預算](docs/screenshots/share-timeline-budget.png) | ![每人預算人數自動計算與僅收現金設定](docs/screenshots/budget-cashonly-modal.png) |

| 年度行事曆與離家天數 | 足跡世界地圖 (Been There) | AI 特助對話抽屜 |
|:---:|:---:|:---:|
| ![年度行事曆統計](docs/screenshots/calendar.png) | ![已造訪國家統計](docs/screenshots/map.png) | ![AI Copilot 智慧助理](docs/screenshots/copilot-drawer.png) |

---

## ✨ 為什麼選擇 888travel？(Core Capabilities)

| 模組 | 核心功能亮點 |
|---|---|
| 🗓️ **多路線平行規劃與疊卡** | 支援無限套路線（`sunny` / `rain` / 自訂備案如「雨天休館第3案」），**單日獨立切換**（`dayRoutes`）與同時間備案**重疊切換卡片（Stacked Deck）**，展開不混雜。 |
| 💰 **預算、當地幣別與小費提醒** | 依目的地自動偵測當地幣別（支援 19 國幣別選單與即時 **台幣 `≈ NT$` 換算**）、同行人數分攤、**單日小計 + 整趟加總**、**💵 僅收現金應帶金額**與各國小費文化提醒。 |
| 🎒 **情境行李與裝備清單** | 支援 **出國 / 女性 / 自駕租車 / 滑雪 / 登山 / 海島 / 親子 / 嬰幼兒 / 長輩 / 工作攝影** 10 套可勾選清單；AI 特助與外部 Agent 也會主動詢問同行人數與身分後幫你客製。 |
| 🥾 **登山 GPX 與耗力指數** | 上傳 `.gpx` 自動解析距離、爬升（3m 遲滯濾波）、DIN 33466 步程時間、**耗力指數 `EP`** 與 **速度指標 `EP/H`**；支援山林實景路線影片（YouTube / 檔案串流）。 |
| 🌦️ **現場模式與雨備連動** | `/app/today` 即時出發模式、交錯/垂直時間軸切換、Open-Meteo 即時天氣偵測雨勢一鍵切雨備、雙時區對照、匯率試算與 **PWA 山區無訊號離線打包**。 |
| ⏰ **期限雷達與可行性體檢** | 集中追蹤抽籤、免費取消、訂金尾款到期與護照＜6 個月效期警告；`/validate` 自動檢查時段重疊、GPX 摸黑風險與 Google Places 營業時間。 |
| 🤝 **唯讀旅伴分享 (`/t/:token`)** | 產生可設定過期天數（TTL）與 **隱私遮罩（隱藏金額與訂房代號，保留僅收現金提醒）** 的互動交錯時間軸連結，旅伴免登入直接看、也能離線打包。 |
| 🤖 **AI 特助 + 外部 Agent API** | 內建雙模型容錯 AI Copilot 抽屜，並提供完整 `/api/v1/*` REST API（`rr_agent_...` Token）與自動發現協議，讓 Claude / Cursor / Antigravity 直接讀寫行程、匯入截圖/PDF/菜單。 |
| 📥 **跨平台免打擾智慧同步** | 支援 Google 日曆與 Gmail `+trip` 確認信解析（全由自由模型/多模型驅動），並嚴守 **「手動項目不可侵犯」** 原則，背景同步絕不覆蓋手動編排。 |

---

## 🚀 3 分鐘免費自架 (Free Self-Host on Cloudflare)

Cloudflare Workers 免費方案每日提供 100,000 次請求與 KV 儲存，個人與家庭使用完全 **$0 主機費**。歡迎先於 **[travel.david888.com](https://travel.david888.com/)** 體驗。

### 方法 A：一鍵部署（最簡單）
1. 點擊上方 **Deploy Cloudflare 1-Click** 按鈕授權 GitHub 與 Cloudflare。
2. 系統自動建立 Worker 與名為 `TRIPS` 的 KV Namespace，完成後取得 `https://888travel.<你的子網域>.workers.dev`。
3. **立即開啟網址註冊首位帳號**（首位註冊者自動成為管理員；支援密碼、Passkey 與 Resend 信箱 OTP 登入）。

### 方法 B：CLI 部署 & GitHub Actions CI/CD
```bash
git clone https://github.com/tbdavid2019/888travel.git
cd 888travel
npm i -g wrangler && wrangler login
wrangler kv namespace create TRIPS   # 將產生的 KV id 填入 wrangler.toml
wrangler deploy
```
> 若已 Fork 倉庫，於 GitHub **Settings → Secrets → Actions** 新增具備 Workers 編輯權限的 `CLOUDFLARE_API_TOKEN`，日後每次推送 `main` 即自動完成語法檢查與發佈（[.github/workflows/deploy-worker.yml](.github/workflows/deploy-worker.yml)）。

<details>
<summary>📱 手機加入主畫面（PWA 安裝）與選配外部 API 金鑰說明</summary>

- **PWA 安裝**：用 iPhone Safari（分享 ➔ 加入主畫面）或 Android Chrome（選單 ➔ 安裝應用程式）開啟 `/app`，即可全螢幕離線使用。
- **選配金鑰（純手動管理無須任何金鑰）**：可在 App 內「設定」視窗隨時連線 **Gemini / OpenAI / Groq / DeepSeek / Claude**（信件解析與 AI Copilot）、**Resend**（免密碼 OTP 驗證碼）與 **Google Places / Calendar**。金鑰僅加密存於個人 KV 或 Worker Secrets。
- **外部 LLM Agent 串接**：至 App「設定 ➔ AI Agent 整合」產生 `rr_agent_...` Token 後複製動態 Prompt，貼給任意支援 HTTP 或 `skill.md` 的 AI 助手即可協同規劃行程。

</details>

---

## 🏗️ 極簡架構與開發規範 (Architecture)

零框架、無打包流程（Vanilla HTML5 / CSS3 / JS + 單一 Cloudflare Worker），詳細開發與 Agent API 規格請見 [AGENTS.md](AGENTS.md) 與 [CHANGELOG.md](CHANGELOG.md)：

```text
├── travel-app.html          # [CANONICAL] 個人行程 PWA 主程式
├── website/index.html       # [CANONICAL] 產品展示著陸頁
├── manifest.webmanifest     # [CANONICAL] PWA 清單
├── sw.js                    # [CANONICAL] Service Worker（離線快取）
├── public/                  # Cloudflare Workers [assets] 發布鏡像目錄
├── worker.js                # 後端 API (/api/v1/*)、驗證、分享頁 (/t/:token) 與排程
└── wrangler.toml            # Cloudflare Workers & Cron 設定
```

> [!IMPORTANT]
> 修改根目錄的 `travel-app.html`、`website/index.html`、`manifest.webmanifest` 或 `sw.js` 後，提交前請務必同步鏡像至 `public/`（`cp travel-app.html public/app.html` 等），否則 CI 與線上版面將無法讀取更新。

---

## 🔒 隱私與開源授權

- **100% 專屬於你**：沒有中心化資料庫、沒有廣告追蹤；所有旅程、機票檔案與 API 金鑰僅存放於你自己的 Cloudflare KV。
- **鳴謝**：感謝 [Giovanni Brees](https://www.giovannibrees.com) 原創開源 RoamRadar 架構；由 [tbdavid2019](https://github.com/tbdavid2019) 持續演進繁體中文工藝、多路線與預算/登山生態系。
- **授權**：[PolyForm Noncommercial 1.0.0](LICENSE)（允許自由運行、修改並用於任何非商業個人用途）。
