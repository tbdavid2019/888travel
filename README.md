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
  <img src="docs/screenshots/focus-budget-hero.png" alt="888漫步旅遊 Focus Mode Hero — 即時換算台幣、現金預留、小費提醒、雙時區與天氣預報" width="840">
</p>

---

## 🧭 介面預覽 (Showcase)

| 首頁樞紐總覽 × 統計膠囊 | 單趟聚焦 Hero × 匯率與小費提醒 | 唯讀分享交錯時間軸 × 雨天備案試算 |
|:---:|:---:|:---:|
| ![888漫步旅遊 首頁總覽](docs/screenshots/home-overview.png) | ![單趟聚焦 Hero 與單日整趟預算](docs/screenshots/focus-budget-hero.png) | ![唯讀分享時間軸與即時天氣預算](docs/screenshots/share-timeline-budget.png) |

| 規劃型預算 × 19國幣別與僅收現金 | 10 套角色情境裝備與行李清單 | 年度行事曆與離家天數 |
|:---:|:---:|:---:|
| ![每人預算人數自動計算與僅收現金設定](docs/screenshots/budget-cashonly-modal.png) | ![10 套角色與活動情境打包清單](docs/screenshots/packing-presets.png) | ![年度行事曆總覽與日程統計](docs/screenshots/calendar-view.png) |

| 足跡世界地圖 (Been There) | 雲端雙軌 AI 與 Agent REST API |
|:---:|:---:|
| ![已造訪國家點亮與里程足跡地圖](docs/screenshots/been-there-map.png) | **35+ Agent RESTful Endpoints** · `/llms.txt` · `/skill.md` · 雙模型容錯 AI 特助 + **Cloudflare KV $0 私有自託管** |

---

## ✨ 為什麼選擇 888travel？(貼心細節全覽)

不同於「排完就放生」或「把旅遊當會計記帳」的工具，**888travel** 專注於上山健行、出國自駕與家庭同行時真正會救命的每個細節：

| 模組 | 為真實旅人打磨的貼心設計 |
|---|---|
| 🔀 **無限多路線平行規劃與重疊翻卡** | 支援 **晴天 (`sunny`) / 雨天 (`rain`) / 自訂備案（如「雨天休館第3案」「班機停飛延長案」）**，並可透過 `dayRoutes` **單日獨立切換**（D1 晴天、D2 走第3案、D3 延泊），同時間備案自動折疊為 **Stacked Deck 重疊切換卡** 不佔空間。 |
| 💰 **純規劃型預算 · 19 國幣別 × 台幣換算 × 小費** | **不做繁瑣記帳**，無需填已付/未付！依目的地自動偵測當地幣別（19 國選單 + 即時 **台幣 `≈ NT$` 換算**），輸入「每人價格 × 同行人數」即自動累計 **單日小計 + 整趟加總**；即使 `$0` 夜市小吃也能標註 **💵 僅收現金** 彙算應帶現鈔，並依國家顯示 **當地小費文化提醒**。 |
| 🎒 **10 套情境裝備清單 × AI 主動問人設** | 內建 **出國 / 女性 / 自駕租車 / 滑雪 / 登山 / 海島 / 親子 / 嬰幼兒 / 長輩 / 工作攝影** 10 套可勾選清單；透過 AI 特助與 `/skill.md` 約束外接 Agent **主動先詢問旅伴人數、成員身分與特殊活動**，再幫你客製行李與人員設定。 |
| 🥾 **登山 `.gpx` 解析 × 耗力指數 `EP`** | 上傳 `.gpx` 自動經 3m 遲滯濾波扣除 GPS 雜訊，精算總距、爬升、DIN 33466 步程時間、**耗力指數 (`EP`)** 與 **速度指標 (`EP/H`)**；支援為山徑加上 **YouTube / 檔案實景影片 (`videoUrl`)**，更易看懂地形與岔路。 |
| 🌦️ **現場模式 (`/app/today`) × 雨備連動 × 離線包** | 整合 Open-Meteo 7 日天氣預報，下雨自動跳橫幅一鍵切換當日雨備；`/app/today` 提供出發當天大字即時儀表、非破壞性順延時刻 (`+15m/+30m`)、雙時區對照與 **一鍵 PWA 離線打包**（進山區無訊號也能打開完整文字與票券）。 |
| ⏰ **期限雷達 × 護照效期 × `/validate` 體檢** | 首頁集中盯緊 **抽籤日、免費取消、訂金尾款、Check-in** 並整合 `/cal.ics`；自動檢查個人證件（出國前護照未滿 6 個月主動告警）；`/validate` 自動排除不同路線備案的假衝突，精準抓出撞期、GPX 日落摸黑與公休日地雷。 |
| 🍽️ **餐廳菜單匯入 × 預選點餐 × 店員點餐模式** | 把外文菜單匯入片段後先給團員各自勾選 **預選份數**（`qty` / `forWhom`），到餐廳手機一鍵切換特大字 **「店員點餐展示模式」**，跨語言也不怕點錯菜。 |
| 📍 **多導航點 `"OR"` 候選 × 未定行程口袋 × 深層網址** | 同一餐可同時放入多間候選餐廳或將還沒定案的靈感放入 **「📌 未定行程口袋」** 與無日期草稿版（2 天版 / 3 天深度版）；支援 `/app/trip/:id` 直達網址與精準 Google / Apple Maps 雙引擎導航。 |
| 🤝 **唯讀旅伴分享 (`/t/:token`) × 隱私遮罩 / TTL** | 一鍵產生免登入互動交錯時間軸連結，可勾選 **隱藏金額與訂房代號（保留現金提醒）** 與設定有效天數（過期自動 HTTP 410），旅伴也能直接切換雨備並下載離線快取。 |
| 📝 **踩坑實記 Field Logs × 台灣觀光圖資** | 旅程中隨時記錄文字、語音或影片反思提醒未來別再踩坑；國內旅遊按需串接 **交通部觀光署 Open Data (`media.taiwan.net.tw`)** 最新景點介紹與高畫質開放授權風景照，零資料庫膨脹。 |
| 🤖 **雙軌 AI 容錯 + 35+ Agent RESTful API** | 內建雙模型自動容錯 AI 特助，並完整支援 `rr_agent_...` Token、`/llms.txt`（含每次必查版本指令）與 `/skill.md`，讓 Claude / Cursor / Antigravity 直接讀取 PDF/截圖/DOCX/菜單寫入行程，並嚴守 **「手動項目 (`source: manual`) 永遠不遭背景同步覆蓋」**。 |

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
