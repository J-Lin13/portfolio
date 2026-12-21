# 投資總覽（GitHub Pages）

```
index.html            總覽頁（只負責呈現）
data/snapshot.json    資料：試算表的 Apps Script 每次重算後推送覆蓋
apps-script/          試算表的 Apps Script（核心.gs、修正與規則.gs），存這裡只是留版本，網頁不會用到
```

目前的 `data/snapshot.json` 是用 2026-12-15 的試算表匯出檔產生的範例，第一次從試算表推送後就會被換掉。

## 設定步驟

1. **先換 Apps Script**：「核心.gs」和「修正與規則.gs」兩份一起換（順序：核心在前）。
2. 試算表重新整理 → 選單「投資分析 → 一次性設定（名稱、代號、現價、下拉選單）」。
   交易紀錄的買賣別會從 1／-1 換成「買進／賣出」，I、J 欄公式同步改寫。
3. 把這個資料夾發布成 GitHub repo → repo 的 Settings → Pages → Source 選「Deploy from a branch」，Branch 選 `main`、資料夾選 `/ (root)` → Save。
   幾分鐘後網址會是 `https://<帳號>.github.io/<repo名稱>/`。
4. 建 token：GitHub → Settings → Developer settings → Fine-grained tokens →
   Repository access 只選這個 repo，Permissions → Contents 設 **Read and write**，其他都不用。
5. 試算表選單「投資分析 → 設定 GitHub 匯出」：填 `帳號/repo名稱` 和 token。設定完會立刻推一次。

之後每次重算後都會自動推送，內容沒變就不推：

- 平日 17:00～18:00 的每日排程：先更新損益表、抓收盤價，接著在 15 分鐘內的自動重算裡重算並推送，一天一次（拆成兩次執行，避免超過 Google 單次 6 分鐘的上限）
- 編輯交易紀錄等輸入分頁後，約 15 分鐘內自動重算並推送
- 手動執行「重新計算分析」

週末排程不跑，也不會有新 commit。
推送失敗（例如 Google 暫時連不到 GitHub）時，每 15 分鐘的自動檢查會只重推、不重算，最多重試 8 次（約 2 小時），結果記在 System_Log。
Google 偶爾不觸發每日排程；平日過了 18:30 還沒抓當天收盤，每 15 分鐘的自動檢查會自己補跑（一天最多 2 次）。
想手動推一次：「投資分析 → 立即匯出總覽到 GitHub」。

## 隱私

- JSON 只有金額、報酬與持股，**不含**入出金備註（轉帳對象）、交易備註、策略筆記、回測明細的 Notes。
- token 存在 Apps Script 的「指令碼屬性」，不在試算表裡；只能寫這一個 repo。
- 免費帳號的 GitHub Pages 要 public repo：知道網址的人看得到 `data/snapshot.json`。
  頁面有 `noindex`，搜尋引擎不會收錄；右上「隱藏金額」只是畫面遮蔽，不影響 JSON。

## 本機預覽

直接雙擊 index.html 會讀不到 JSON（瀏覽器擋本機檔案），要用伺服器開：

```bash
python3 -m http.server 8000
```

然後開 http://localhost:8000 。

## 資料格式（schema 1）

| 欄位 | 內容 |
|---|---|
| `summary` | 總覽的資產數字（NAV、股票市值、現金、期貨權益、可動用現金、資金水位、曝險、累積已實現） |
| `performance` | 本週、本月、累積 TWR，0050／加權指數對比，最大與目前回撤 |
| `holdings[]` | 持倉與策略每一檔：市值、報酬、停損、出場規則、今日動作；`level` 是 `exit`／`warn`／`hold`／`info` |
| `futures[]` | 期貨未平倉（沒有部位時是空陣列，頁面會隱藏這區） |
| `nav` | 每日 `[日期, NAV, 累積報酬, 0050, 加權指數, 回撤]` |
| `monthly` | 每月 `[年月, 現貨已實現, 期貨已實現, 合計]` |
| `quality` | 交易品質統計與「優先改善」 |
| `recent[]` | 最近 10 筆結束的部位 |

比例一律是小數（0.05 = 5%）。
