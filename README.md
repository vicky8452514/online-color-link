# Color Link Online

**English** | [繁體中文](#繁體中文)

A two-player online color-linking puzzle game, with a single-player mode against the computer: 10x10 board, turn timer, proof-phase path validation and real-time room sync.

🎮 **Play online:** https://vicky8452514.github.io/online-color-link/

## 📢 Changelog

### 2026-12-14
- 🌐 Online random matchmaking: find an opponent with one click
- ✨ After 60 seconds without one, choose to play the computer or keep waiting
- ✨ Pick a board category when enough players are online
- ✨ Leaving a matchmaking game ends it right away
- 🎨 English is now the default language; switch to Chinese any time
- ✨ When the computer proves you wrong, its solution is drawn on the board before the rematch dialog

### 2026-12-13
- 🤖 Single-player mode: play the computer at Easy, Normal or Hard
- ✨ The computer only plays moves it can prove, calls "impossible" on unsolvable boards and draws its own proof when challenged
- ✨ Its thinking runs in the background, so the board stays responsive

### 2026-12-12
- 🚀 Live release on GitHub Pages with online 2-player battles (Firebase real-time sync)
- ✨ Added a starter draw animation
- ✨ Added category-based board pickers
- 🎨 UI: timer and players block moved above the board
- 🎨 UI: new light theme in mint green, lime yellow, glacier blue and milk white

### 2026-12-11
- ✨ Added 36 boards and random-board modes
- ✨ Two-player PVP room battles

## 🗺️ Coming Soon

- 🏆 Match records and leaderboard, with optional Google or Facebook sign-in (you can still play anonymously)
- More boards and polish based on player feedback

## Run locally

**Requires:** Node.js 22+

1. Install dependencies: `npm install`
2. Start the dev server: `npm run dev`
3. Run unit tests: `npm run test:unit`

Without Firebase configured (see `.env.example`), the app uses a built-in local relay so you can test multiplayer across two browser tabs.

---

<a id="繁體中文"></a>

# Color Link Online（繁體中文）

[English](#color-link-online) | **繁體中文**

雙人線上連色策略益智遊戲，也能單人挑戰電腦：10x10 棋盤、回合計時、證明階段路徑驗證與即時房間同步。

🎮 **線上遊玩：** https://vicky8452514.github.io/online-color-link/

## 📢 更新紀錄

### 2026-12-14
- 🌐 線上隨機配對：一鍵尋找對手
- ✨ 等待 60 秒仍沒有對手時，可選擇改打電腦或繼續等待
- ✨ 上線人數夠多時，可選擇棋盤類別
- ✨ 離開配對對局時，該局立即結束
- 🎨 預設語言改為英文，可隨時切換中文
- ✨ 宣告無解而電腦證明成功時，先在棋盤上畫出解答，再由您打開再戰視窗

### 2026-12-13
- 🤖 單人模式：與電腦對戰，可選簡單、普通、困難三種難度
- ✨ 電腦只下能證明有解的棋，遇到無解盤面會宣告無解，被宣告時也會自己畫出證明
- ✨ 電腦在背景思考，棋盤操作不會卡住

### 2026-12-12
- 🚀 正式上線（GitHub Pages），支援雙人線上對戰（Firebase 即時同步）
- ✨ 新增開局抽籤動畫
- ✨ 新增依分類選擇棋盤
- 🎨 調整介面：計時與玩家資訊移到棋盤上方
- 🎨 全新亮色主題：薄荷綠、青檸黃、冰川藍、乳白

### 2026-12-11
- ✨ 新增 36 種棋盤與隨機棋盤模式
- ✨ 雙人 PVP 房間對戰

## 🗺️ 即將推出

- 🏆 戰績與排行榜（可選擇用 Google 或 Facebook 登入，不登入仍可遊玩）
- 依玩家回饋增加更多棋盤與優化

## 本機執行

**需求：** Node.js 22 以上

1. 安裝相依套件：`npm install`
2. 啟動開發伺服器：`npm run dev`
3. 單元測試：`npm run test:unit`

開發時若未設定 Firebase（見 `.env.example`），會使用內建的本機中繼，可在兩個瀏覽器分頁測試連線。
