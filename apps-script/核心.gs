/**
 * 核心（原 獲利紀錄.gs ＋ 15 個 PA_ 檔，依原本的載入順序合併，程式內容沒有改）
 *
 *   獲利紀錄、PA_Analytics、PA_Cashflows、PA_Config、PA_Dashboard、PA_Episodes、PA_Excursion、PA_Jobs、
 *   PA_MarketData、PA_MarketParsers、PA_Nav、PA_Pipeline、PA_Schema、PA_SheetIO、PA_Transactions、PA_Util
 *
 * 原本的「股票查名.gs」已移除：它的 GETCHINESENAME 本來就被這裡的同名函式蓋掉，沒有作用。
 *
 * 2026-12 修改（只有一處）：updateAllTradingData 的買賣別改用 PA_parseStockSide_，
 * 交易紀錄的買賣別可以是 1／-1，也可以是下拉選單的「買進／賣出」。
 */


/**
 * 1. 當試算表開啟時，自動建立自訂選單
 */
function onOpen() {
  const ui = SpreadsheetApp.getUi();
  ui.createMenu('數據更新')
    .addItem('更新現貨損益', 'updateAllTradingData')
    .addItem('更新期貨損益', 'updateAllFuturesData')
    .addSeparator()
    .addItem('關於此系統', 'showAbout')
    .addToUi();
  if (typeof PA_addMenu_ === 'function') PA_addMenu_(ui);
}

/**
 * 有 UI 時顯示對話框；由時間觸發器執行時沒有 UI（Browser.msgBox 會丟例外），改寫入 Log。
 */
function notify_(title, message) {
  try {
    Browser.msgBox(title, message, Browser.Buttons.OK);
  } catch (e) {
    Logger.log(title + '：' + message);
    if (typeof PA_logLater_ === 'function') PA_logLater_('Legacy', 'INFO', title + '：' + message);
  }
}

/**
 * 2. 核心：更新現貨損益
 *
 * 效能重點：
 * - 0050 歷史價改走 Yahoo Finance API，不再寫入 GOOGLEFINANCE 公式後 sleep 等待。
 * - 股票名稱先從交易紀錄補齊，再對缺漏代碼批次抓取並快取。
 * - 股利資料依股票建立索引，賣出時用區間累計查詢，避免每次重新掃描全表。
 */
function updateAllTradingData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const logSheet = ss.getSheetByName("交易紀錄");
  const unRealizedSheet = ss.getSheetByName("持倉與策略");
  const realizedSheet = ss.getSheetByName("已實現損益");
  const divSheet = ss.getSheetByName("股利紀錄");

  if (!logSheet || !unRealizedSheet || !realizedSheet) {
    notify_("錯誤", "找不到工作表，請檢查名稱是否正確。");
    return;
  }

  const today = new Date();
  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const col = { date: 0, ticker: 1, name: 2, type: 3, qty: 4, price: 5, amt: 6, fee: 7, tax: 8, cashFlow: 9 };
  const unrealizedLayout = {
    currentPriceCol: 6,      // F: 現價
    dailyChangeCol: 7,       // G: 今日漲跌百分比
    marketValueCell: "H2",
    returnPctCol: 12,        
    holdingDaysCol: 13,      
    benchmarkRoiCol: 14,    
    alphaCol: 15,      
    cashLevelLabelCell: "M1",
    cashBalanceLabelCell: "N1",
    cashLevelCell: "M2",
    cashBalanceCell: "N2"
  };

  // --- 1. 讀取必要資料 ---
  const logLastRow = logSheet.getLastRow();
  const values = logLastRow >= 2 ? logSheet.getRange(1, 1, logLastRow, 10).getValues() : [];
  const dividendIndex = buildDividendIndex_(divSheet);

  // --- 2. 0050 價格：使用 API + 快取，避免 GOOGLEFINANCE 重算等待 ---
  const benchmark = fetch0050Benchmark_(today, 1500, tz);
  const current0050 = benchmark.currentPrice;
  if (!current0050) {
    notify_("錯誤", "無法取得 0050 價格，請稍後再試。");
    return;
  }

  // --- 3. 先整理股票代碼與名稱，缺漏名稱批次抓取 ---
  const tickerToName = {};
  const uniqueTickers = {};
  for (let i = 1; i < values.length; i++) {
    const ticker = normalizeTicker_(values[i][col.ticker]);
    if (!ticker) continue;
    uniqueTickers[ticker] = true;
    if (values[i][col.name]) tickerToName[ticker] = values[i][col.name];
  }

  const missingTickers = Object.keys(uniqueTickers).filter(ticker => !tickerToName[ticker]);
  const fetchedNames = fetchChineseNames_(missingTickers);
  missingTickers.forEach(ticker => {
    tickerToName[ticker] = fetchedNames[ticker] || "名稱待定";
  });

  // --- 4. 掃描交易紀錄 ---
  const stockStats = {};
  const realizedRows = [];
  let netTradingCash = 0;

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const ticker = normalizeTicker_(row[col.ticker]);
    if (!ticker) continue;

    const jAmt = Number(row[col.cashFlow]);
    if (!isNaN(jAmt)) netTradingCash += jAmt;

    if (!stockStats[ticker]) {
      stockStats[ticker] = createEmptyStockStats_();
    }

    const type = PA_parseStockSide_(row[col.type]);   // 1／-1 或 買進／賣出
    const qty = Number(row[col.qty]);
    const amt = Math.abs(Number(row[col.amt]));
    const fee = Number(row[col.fee] || 0);
    const tax = Number(row[col.tax] || 0);
    const txDate = new Date(row[col.date]);

    if (!qty || isNaN(qty) || !(txDate instanceof Date) || isNaN(txDate.getTime())) continue;

    const p0050 = getBenchmarkPrice_(txDate, benchmark.priceMap, current0050, tz);

    if (type === 1) {
      const totalOut = amt + fee;
      if (stockStats[ticker].qty === 0) stockStats[ticker].firstBuyDate = txDate;
      stockStats[ticker].qty += qty;
      stockStats[ticker].totalCost += totalOut;
      stockStats[ticker].vShares0050 += totalOut / p0050;
    } else if (type === -1 && stockStats[ticker].qty > 0) {
      const netIn = amt - fee - tax;
      const sellRatio = qty / stockStats[ticker].qty;
      const avgCost = stockStats[ticker].totalCost / stockStats[ticker].qty;
      const cogs = avgCost * qty;

      let periodDividend = 0;
      if (stockStats[ticker].firstBuyDate) {
        const gracePeriodDate = new Date(txDate.getTime() + 45 * 86400000);
        const totalDividendInHolding = getDividendSum_(dividendIndex.byTicker[ticker], stockStats[ticker].firstBuyDate, gracePeriodDate);
        const unallocatedDividend = Math.max(0, totalDividendInHolding - stockStats[ticker].allocatedDividend);
        periodDividend = qty >= stockStats[ticker].qty
          ? unallocatedDividend
          : Math.round(unallocatedDividend * sellRatio);
      }

      const priceProfit = netIn - cogs;
      const totalProfit = priceProfit + periodDividend;
      const holdDays = stockStats[ticker].firstBuyDate
        ? Math.floor((txDate - stockStats[ticker].firstBuyDate) / 86400000)
        : 0;

      realizedRows.push([
        row[col.date],
        "'" + ticker,
        tickerToName[ticker],
        qty,
        row[col.price],
        netIn,
        periodDividend,
        cogs,
        avgCost,
        totalProfit,
        cogs > 0 ? totalProfit / cogs : 0,
        holdDays
      ]);

      stockStats[ticker].totalCost -= cogs;
      stockStats[ticker].vShares0050 -= stockStats[ticker].vShares0050 * sellRatio;
      stockStats[ticker].allocatedDividend += periodDividend;
      stockStats[ticker].qty -= qty;

      if (stockStats[ticker].qty <= 0) {
        stockStats[ticker] = createEmptyStockStats_();
      }
    }
  }

  // --- 5. 寫入未實現損益 ---
  const heldTickers = Object.keys(stockStats).filter(ticker => stockStats[ticker].qty > 0);
  const baseData = [];
  const daysData = [];
  const mData = [];
  const nData = [];

  heldTickers.forEach((ticker, index) => {
    const s = stockStats[ticker];
    const rowNum = index + 5;
    const diffDays = s.firstBuyDate ? Math.max(1, Math.floor((today - s.firstBuyDate) / 86400000)) : 1;
    const name = tickerToName[ticker] || "";

    baseData.push([
      "'" + ticker,
      name,
      s.qty,
      Number(s.totalCost.toFixed(2)),
      Number((s.totalCost / s.qty).toFixed(2))
    ]);
    daysData.push([diffDays]);

    if (ticker === "0050") {
      mData.push(["NA"]);
      nData.push(["NA"]);
    } else {
      let mROI = s.totalCost > 0 ? s.vShares0050 * current0050 / s.totalCost - 1 : 0;
      mROI = isNaN(mROI) || !isFinite(mROI) ? 0 : mROI;
      mData.push([mROI]);
      nData.push([`=((F${rowNum}*C${rowNum}/D${rowNum})-1) - N${rowNum}`]);
    }
  });

  const unRealizedClearRows = Math.max(unRealizedSheet.getLastRow() - 4, 1);
  unRealizedSheet.getRange(5, 1, unRealizedClearRows, 5).clearContent();
  unRealizedSheet.getRange(5, unrealizedLayout.holdingDaysCol, unRealizedClearRows, 3).clearContent();

  if (baseData.length > 0) {
    unRealizedSheet.getRange(5, 1, baseData.length, 5).setValues(baseData);
    unRealizedSheet.getRange(5, unrealizedLayout.holdingDaysCol, daysData.length, 1).setValues(daysData).setNumberFormat("0");
    unRealizedSheet.getRange(5, unrealizedLayout.benchmarkRoiCol, mData.length, 1).setValues(mData).setNumberFormat("0.00%");
    unRealizedSheet.getRange(5, unrealizedLayout.alphaCol, nData.length, 1).setFormulas(nData).setNumberFormat("0.00%");
    setUnrealizedConditionalFormats_(unRealizedSheet, baseData.length, unrealizedLayout);
  }

  // --- 6. 寫入已實現損益與月度統計 ---
  const lastRowRe = realizedSheet.getLastRow();
  if (lastRowRe >= 2) realizedSheet.getRange(2, 1, lastRowRe - 1, 15).clearContent();

  if (realizedRows.length > 0) {
    realizedSheet.getRange("G1").setValue("獲得股利").setFontWeight("bold");
    realizedSheet.getRange(2, 1, realizedRows.length, 12).setValues(realizedRows);

    const monthlyStats = {};
    realizedRows.forEach(row => {
      const txDate = new Date(row[0]);
      const yearMonth = txDate.getFullYear() + "-" + String(txDate.getMonth() + 1).padStart(2, "0");
      if (!monthlyStats[yearMonth]) monthlyStats[yearMonth] = { profit: 0, cost: 0 };
      monthlyStats[yearMonth].profit += row[9];
      monthlyStats[yearMonth].cost += row[7];
    });

    const statsData = Object.keys(monthlyStats)
      .sort()
      .map(ym => [ym, monthlyStats[ym].profit, monthlyStats[ym].cost > 0 ? monthlyStats[ym].profit / monthlyStats[ym].cost : 0]);

    realizedSheet.getRange("M1:O1").setValues([["月份", "當月獲利", "當月報酬率"]]).setFontWeight("bold");
    if (statsData.length > 0) {
      realizedSheet.getRange(2, 13, statsData.length, 3).setValues(statsData);
      realizedSheet.getRange(2, 14, statsData.length, 1).setNumberFormat("#,##0");
      realizedSheet.getRange(2, 15, statsData.length, 1).setNumberFormat("0.00%");
    }

    realizedSheet.getRange(2, 4, realizedRows.length, 7).setNumberFormat("#,##0");
    realizedSheet.getRange(2, 11, realizedRows.length, 1).setNumberFormat("0.00%");
    realizedSheet.getRange(2, 12, realizedRows.length, 1).setNumberFormat('0" 天"');
    realizedSheet.getRange(2, 1, realizedRows.length, 1).setNumberFormat("yyyy/MM/dd");
  }

  // --- 7. 計算資金水位 ---
  const netTransfer = getNetTransfer_(realizedSheet);
  const cashBalance = netTransfer + netTradingCash + dividendIndex.total;
  SpreadsheetApp.flush();
  const marketValue = Number(unRealizedSheet.getRange(unrealizedLayout.marketValueCell).getValue()) || 0;
  const totalEquity = marketValue + cashBalance;

  if (totalEquity > 0) {
    const cashLevel = marketValue / totalEquity;
    unRealizedSheet.getRange(unrealizedLayout.cashLevelLabelCell).setValue("資金水位").setFontWeight("bold");
    unRealizedSheet.getRange(unrealizedLayout.cashBalanceLabelCell).setValue("戶頭餘額").setFontWeight("bold");
    unRealizedSheet.getRange(unrealizedLayout.cashLevelCell)
      .setValue(cashLevel)
      .setNumberFormat("0.00%")
      .setFontWeight("bold")
      .setFontColor(cashLevel > 0.9 ? "#FF0000" : "#000000");
    unRealizedSheet.getRange(unrealizedLayout.cashBalanceCell)
      .setValue(cashBalance)
      .setNumberFormat("#,##0")
      .setFontColor(cashBalance < 0 ? "#FF0000" : "#000000");
  }

  updateCumulativeProfit_(ss);
  SpreadsheetApp.flush();
  notify_("完成", "現貨損益與累積獲利已更新。");
}

function normalizeTicker_(value) {
  const ticker = String(value || "").trim();
  if (!ticker || ticker === "0") return "";
  return ticker.split(".")[0];
}

function createEmptyStockStats_() {
  return {
    qty: 0,
    totalCost: 0,
    firstBuyDate: null,
    vShares0050: 0,
    allocatedDividend: 0
  };
}

function dateKey_(date, tz) {
  return Utilities.formatDate(new Date(date), tz, "yyyy-MM-dd");
}

function fetch0050Benchmark_(today, days, tz) {
  const cache = CacheService.getScriptCache();
  const cacheKey = "benchmark_0050_" + dateKey_(today, tz);
  const cached = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const start = new Date(today.getTime() - days * 86400000);
  const period1 = Math.floor(start.getTime() / 1000);
  const period2 = Math.floor(today.getTime() / 1000);
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/0050.TW?period1=" + period1 + "&period2=" + period2 + "&interval=1d&events=history";

  const result = { priceMap: {}, currentPrice: 0 };

  try {
    const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (response.getResponseCode() >= 300) return result;

    const payload = JSON.parse(response.getContentText());
    const chart = payload.chart && payload.chart.result && payload.chart.result[0];
    if (!chart) return result;

    const timestamps = chart.timestamp || [];
    const closes = chart.indicators && chart.indicators.quote && chart.indicators.quote[0].close || [];

    timestamps.forEach((ts, index) => {
      const close = closes[index];
      if (typeof close === "number") {
        result.priceMap[dateKey_(new Date(ts * 1000), tz)] = close;
        result.currentPrice = close;
      }
    });

    if (chart.meta && typeof chart.meta.regularMarketPrice === "number") {
      result.currentPrice = chart.meta.regularMarketPrice;
    }

    if (result.currentPrice) cache.put(cacheKey, JSON.stringify(result), 21600);
  } catch (e) {}

  return result;
}

function getBenchmarkPrice_(date, priceMap, currentPrice, tz) {
  const d = new Date(date);
  for (let i = 0; i < 4; i++) {
    const key = dateKey_(d, tz);
    if (priceMap[key]) return priceMap[key];
    d.setDate(d.getDate() - 1);
  }
  return currentPrice;
}

function buildDividendIndex_(divSheet) {
  const index = { total: 0, byTicker: {} };
  if (!divSheet) return index;

  const lastRow = divSheet.getLastRow();
  if (lastRow < 2) return index;

  const divValues = divSheet.getRange(1, 1, lastRow, 6).getValues();
  for (let i = 1; i < divValues.length; i++) {
    const date = new Date(divValues[i][0]);
    const ticker = normalizeTicker_(divValues[i][1]);
    const amount = Number(divValues[i][5] || 0);
    if (!ticker || !amount || isNaN(amount) || isNaN(date.getTime())) continue;

    index.total += amount;
    if (!index.byTicker[ticker]) index.byTicker[ticker] = [];
    index.byTicker[ticker].push({ time: date.getTime(), amount: amount });
  }

  Object.keys(index.byTicker).forEach(ticker => {
    let runningTotal = 0;
    index.byTicker[ticker] = index.byTicker[ticker]
      .sort((a, b) => a.time - b.time)
      .map(item => {
        runningTotal += item.amount;
        return { time: item.time, cumulative: runningTotal };
      });
  });

  return index;
}

function getDividendSum_(records, startDate, endDate) {
  if (!records || records.length === 0) return 0;

  const startTime = startDate.getTime();
  const endTime = endDate.getTime();
  const beforeStart = findLastDividendIndex_(records, startTime - 1);
  const beforeEnd = findLastDividendIndex_(records, endTime);
  const startTotal = beforeStart >= 0 ? records[beforeStart].cumulative : 0;
  const endTotal = beforeEnd >= 0 ? records[beforeEnd].cumulative : 0;
  return endTotal - startTotal;
}

function findLastDividendIndex_(records, time) {
  let low = 0;
  let high = records.length - 1;
  let answer = -1;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (records[mid].time <= time) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return answer;
}

function fetchChineseNames_(tickers) {
  const result = {};
  if (!tickers || tickers.length === 0) return result;

  const cache = CacheService.getScriptCache();
  const requests = [];
  const requestTickers = [];

  tickers.forEach(ticker => {
    if (ticker === "0050") {
      result[ticker] = "元大台灣50";
      return;
    }

    const cacheKey = "name_" + ticker;
    const cached = cache.get(cacheKey);
    if (cached) {
      result[ticker] = cached;
    } else {
      requestTickers.push(ticker);
      requests.push({
        url: "https://tw.stock.yahoo.com/quote/" + encodeURIComponent(ticker),
        muteHttpExceptions: true
      });
    }
  });

  if (requests.length === 0) return result;

  try {
    const responses = UrlFetchApp.fetchAll(requests);
    responses.forEach((response, index) => {
      const ticker = requestTickers[index];
      const name = parseYahooStockName_(response.getContentText(), ticker);
      result[ticker] = name;
      cache.put("name_" + ticker, name, 21600);
    });
  } catch (e) {
    requestTickers.forEach(ticker => {
      if (!result[ticker]) result[ticker] = "名稱待定";
    });
  }

  return result;
}

/**
 * 3. 股票名稱抓取
 * 保留自訂函式入口，讓既有儲存格公式仍可使用。
 */
function GETCHINESENAME(code) {
  const ticker = normalizeTicker_(code);
  if (!ticker) return "";
  return fetchChineseNames_([ticker])[ticker] || "名稱待定";
}

function parseYahooStockName_(htmlContent, code) {
  const titleMatch = htmlContent.match(/<title>(.+?)<\/title>/i);
  if (!titleMatch || !titleMatch[1]) return "名稱解析失敗";

  const name = titleMatch[1].split("(")[0].replace(code, "").replace("-", "").trim();
  return name || "名稱解析失敗";
}

function getNetTransfer_(realizedSheet) {
  const lastRow = realizedSheet.getLastRow();
  if (lastRow < 8) return 0;

  // 已實現損益在 F 後新增「獲得股利」後，原 S/X 的入金/出金會右移到 T/Y。
  const transferValues = realizedSheet.getRange(8, 20, lastRow - 7, 6).getValues();
  let netTransfer = 0;

  transferValues.forEach(row => {
    const deposit = Number(row[0]);
    const withdraw = Number(row[5]);
    if (!isNaN(deposit)) netTransfer += deposit;
    if (!isNaN(withdraw)) netTransfer -= withdraw;
  });

  return netTransfer;
}

function setUnrealizedConditionalFormats_(unRealizedSheet, rowCount, layout) {
  const fRange = unRealizedSheet.getRange(5, layout.currentPriceCol, rowCount, 1);
  const dailyChangeRange = unRealizedSheet.getRange(5, layout.dailyChangeCol, rowCount, 1);
  const returnPctRange = unRealizedSheet.getRange(5, layout.returnPctCol, rowCount, 1);
  const alphaRange = unRealizedSheet.getRange(5, layout.alphaCol, rowCount, 1);

  dailyChangeRange.setBackground(null).setFontWeight("normal");

  const rules = [
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=$G5>=9.5").setBackground("#FF0000").setFontColor("#FFFFFF").setBold(true).setRanges([fRange, dailyChangeRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=$G5<=-9.5").setBackground("#008000").setFontColor("#FFFFFF").setBold(true).setRanges([fRange, dailyChangeRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=AND($G5>0, $G5<9.5)").setFontColor("#FF0000").setRanges([fRange, dailyChangeRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0).setFontColor("#FF0000").setRanges([returnPctRange, alphaRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=AND($G5<0, $G5>-9.5)").setFontColor("#008000").setRanges([fRange, dailyChangeRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(0).setFontColor("#008000").setRanges([returnPctRange, alphaRange]).build()
  ];

  unRealizedSheet.setConditionalFormatRules(rules);
}

/**
 * 期貨損益更新：獨立於股票交易紀錄，使用平均成本法。
 *
 * 期貨交易紀錄欄位：
 * A 日期、B 商品代碼、C 契約月份、D 動作、E 口數、F 成交點位、
 * G 每點價值、H 手續費、I 交易稅、J 備註
 *
 * 動作支援：開多、平多、開空、平空。
 */
function updateAllFuturesData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const futuresTradeHeaders = [
    "日期", "商品代碼", "契約月份", "動作", "口數", "成交點位", "每點價值(可空白)", "手續費", "交易稅", "備註"
  ];
  const futuresUnrealizedHeaders = [
    "商品代碼", "契約月份", "方向", "未平倉口數", "平均進場點位", "現價", "每點價值", "未實現損益", "損益點數", "首次進場日"
  ];
  const futuresRealizedHeaders = [
    "平倉日期", "商品代碼", "契約月份", "方向", "平倉口數", "平均進場點位", "平倉點位", "每點價值",
    "毛損益", "手續費", "交易稅", "淨損益", "報酬率", "損益點數", "持有天數",
    "Daily MAE 點數", "Daily MAE 金額", "Daily MFE 點數", "Daily MFE 金額", "MFE Capture Rate", "MAE/MFE Ratio", "MAE/MFE資料來源"
  ];

  const tradeSheet = ensureSheetWithHeaders_(ss, "期貨交易紀錄", futuresTradeHeaders);
  const unrealizedSheet = ensureSheetWithHeaders_(ss, "期貨持倉", futuresUnrealizedHeaders);
  const realizedSheet = ensureSheetWithHeaders_(ss, "期貨已實現損益", futuresRealizedHeaders);

  const existingPrices = readExistingFuturesPrices_(unrealizedSheet);
  const lastRow = tradeSheet.getLastRow();
  const rows = lastRow >= 2 ? tradeSheet.getRange(2, 1, lastRow - 1, futuresTradeHeaders.length).getValues() : [];
  const states = {};
  const realizedRows = [];
  const warnings = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const txDate = new Date(row[0]);
    const product = String(row[1] || "").trim();
    const expiry = String(row[2] || "").trim();
    const action = normalizeFuturesAction_(row[3]);
    const qty = normalizeFuturesQty_(row[4]);
    const price = Number(row[5]);
    const multiplier = resolveFuturesMultiplier_(product, row[6]);
    const fee = Number(row[7] || 0);
    const tax = Number(row[8] || 0);

    if (!product && !expiry && !row[3]) return;
    if (!product || !expiry || !action || !qty || !price || !multiplier || isNaN(txDate.getTime())) {
      warnings.push("第 " + rowNumber + " 列期貨資料不完整或動作不支援，已略過。");
      return;
    }

    const key = futuresKey_(product, expiry);
    if (!states[key]) states[key] = createFuturesState_(product, expiry);
    const state = states[key];

    if (action === "OPEN_LONG") {
      addFuturesPosition_(state.long, qty, price, multiplier, fee, tax, txDate);
    } else if (action === "OPEN_SHORT") {
      addFuturesPosition_(state.short, qty, price, multiplier, fee, tax, txDate);
    } else if (action === "CLOSE_LONG") {
      closeFuturesPosition_(state, "long", qty, price, multiplier, fee, tax, txDate, realizedRows, warnings, rowNumber);
    } else if (action === "CLOSE_SHORT") {
      closeFuturesPosition_(state, "short", qty, price, multiplier, fee, tax, txDate, realizedRows, warnings, rowNumber);
    }
  });

  writeFuturesUnrealized_(unrealizedSheet, states, existingPrices);
  writeFuturesRealized_(realizedSheet, realizedRows, futuresRealizedHeaders.length);
  updateCumulativeProfit_(ss);

  const warningText = warnings.length > 0 ? "\n\n提醒：\n" + warnings.slice(0, 8).join("\n") : "";
  notify_("完成", "期貨損益與累積獲利已更新。" + warningText);
}

function ensureSheetWithHeaders_(ss, sheetName, headers) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) sheet = ss.insertSheet(sheetName);
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold");
  return sheet;
}

function normalizeFuturesAction_(value) {
  const action = String(value || "").trim().toUpperCase();
  const map = {
    "開多": "OPEN_LONG",
    "多單進場": "OPEN_LONG",
    "OPEN_LONG": "OPEN_LONG",
    "平多": "CLOSE_LONG",
    "多單出場": "CLOSE_LONG",
    "CLOSE_LONG": "CLOSE_LONG",
    "開空": "OPEN_SHORT",
    "空單進場": "OPEN_SHORT",
    "OPEN_SHORT": "OPEN_SHORT",
    "平空": "CLOSE_SHORT",
    "空單出場": "CLOSE_SHORT",
    "CLOSE_SHORT": "CLOSE_SHORT"
  };
  return map[action] || "";
}

function normalizeFuturesQty_(value) {
  const qty = Math.abs(Number(value));
  return isNaN(qty) ? 0 : qty;
}

function resolveFuturesMultiplier_(product, inputValue) {
  const manualValue = Number(inputValue);
  if (!isNaN(manualValue) && manualValue > 0) return manualValue;

  const code = String(product || "").trim().toUpperCase();
  const name = String(product || "").trim();

  if (code === "TX" || code.indexOf("TXF") === 0 || (name.indexOf("台指") >= 0 && name.indexOf("小") < 0 && name.indexOf("微") < 0)) {
    return 200;
  }
  if (code.indexOf("MTX") === 0 || name.indexOf("小台") >= 0 || name.indexOf("小型臺指") >= 0 || name.indexOf("小型台指") >= 0) {
    return 50;
  }
  if (code.indexOf("TMF") === 0 || name.indexOf("微台") >= 0 || name.indexOf("微型臺指") >= 0 || name.indexOf("微型台指") >= 0) {
    return 10;
  }

  return 0;
}

function futuresKey_(product, expiry) {
  return String(product).trim() + "|" + String(expiry).trim();
}

function futuresPositionKey_(product, expiry, sideLabel) {
  return futuresKey_(product, expiry) + "|" + sideLabel;
}

function createFuturesState_(product, expiry) {
  return {
    product: product,
    expiry: expiry,
    long: createEmptyFuturesPosition_(),
    short: createEmptyFuturesPosition_()
  };
}

function createEmptyFuturesPosition_() {
  return {
    qty: 0,
    avgPrice: 0,
    multiplier: 0,
    openFee: 0,
    openTax: 0,
    firstDate: null
  };
}

function addFuturesPosition_(position, qty, price, multiplier, fee, tax, txDate) {
  const newQty = position.qty + qty;
  position.avgPrice = newQty > 0 ? ((position.avgPrice * position.qty) + (price * qty)) / newQty : 0;
  position.qty = newQty;
  position.multiplier = multiplier;
  position.openFee += fee;
  position.openTax += tax;
  if (!position.firstDate) position.firstDate = txDate;
}

function closeFuturesPosition_(state, side, qty, price, multiplier, fee, tax, txDate, realizedRows, warnings, rowNumber) {
  const position = state[side];
  if (!position || position.qty <= 0) {
    warnings.push("第 " + rowNumber + " 列沒有可平倉的" + futuresSideLabel_(side) + "部位。");
    return;
  }

  const closeQty = Math.min(qty, position.qty);
  if (qty > position.qty) {
    warnings.push("第 " + rowNumber + " 列平倉口數大於未平倉口數，只以 " + closeQty + " 口計算。");
  }

  const ratio = closeQty / position.qty;
  const allocatedOpenFee = position.openFee * ratio;
  const allocatedOpenTax = position.openTax * ratio;
  const pointDiff = side === "long" ? price - position.avgPrice : position.avgPrice - price;
  const grossProfit = pointDiff * multiplier * closeQty;
  const totalFee = allocatedOpenFee + fee;
  const totalTax = allocatedOpenTax + tax;
  const netProfit = grossProfit - totalFee - totalTax;
  const notionalValue = position.avgPrice * multiplier * closeQty;
  const returnRate = notionalValue > 0 ? netProfit / notionalValue : 0;
  const holdDays = position.firstDate ? Math.floor((txDate - position.firstDate) / 86400000) : 0;

  realizedRows.push([
    txDate,
    state.product,
    state.expiry,
    futuresSideLabel_(side),
    closeQty,
    position.avgPrice,
    price,
    multiplier,
    grossProfit,
    totalFee,
    totalTax,
    netProfit,
    returnRate,
    pointDiff,
    holdDays,
    "",
    "",
    "",
    "",
    "",
    "",
    "N/A（MAE/MFE 請見 TradeEpisodes）"
  ]);

  position.qty -= closeQty;
  position.openFee -= allocatedOpenFee;
  position.openTax -= allocatedOpenTax;

  if (position.qty <= 0) {
    state[side] = createEmptyFuturesPosition_();
  }
}

function futuresSideLabel_(side) {
  return side === "long" ? "多" : "空";
}

function readExistingFuturesPrices_(unrealizedSheet) {
  const lastRow = unrealizedSheet.getLastRow();
  const priceMap = {};
  if (lastRow < 2) return priceMap;

  const headerMap = getHeaderMap_(unrealizedSheet);
  const productCol = headerMap["商品代碼"];
  const expiryCol = headerMap["契約月份"];
  const sideCol = headerMap["方向"];
  const priceCol = headerMap["現價"];
  if ([productCol, expiryCol, sideCol, priceCol].some(value => typeof value !== "number")) return priceMap;

  const values = unrealizedSheet.getRange(2, 1, lastRow - 1, unrealizedSheet.getLastColumn()).getValues();
  values.forEach(row => {
    const product = String(row[productCol] || "").trim();
    const expiry = String(row[expiryCol] || "").trim();
    const side = String(row[sideCol] || "").trim();
    const price = row[priceCol];
    if (product && expiry && side && price !== "") {
      priceMap[futuresPositionKey_(product, expiry, side)] = price;
    }
  });

  return priceMap;
}

function getHeaderMap_(sheet) {
  const lastCol = sheet.getLastColumn();
  const headerMap = {};
  if (lastCol < 1) return headerMap;

  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  headers.forEach((header, index) => {
    const name = String(header || "").trim();
    if (name) headerMap[name] = index;
  });

  return headerMap;
}

function writeFuturesUnrealized_(unrealizedSheet, states, existingPrices) {
  const lastRow = unrealizedSheet.getLastRow();
  if (lastRow >= 2) unrealizedSheet.getRange(2, 1, lastRow - 1, 10).clearContent();

  const rows = [];
  Object.keys(states).sort().forEach(key => {
    const state = states[key];
    appendFuturesUnrealizedRow_(rows, state, "long", existingPrices);
    appendFuturesUnrealizedRow_(rows, state, "short", existingPrices);
  });

  if (rows.length === 0) return;

  unrealizedSheet.getRange(2, 1, rows.length, 10).setValues(rows);
  unrealizedSheet.getRange(2, 4, rows.length, 5).setNumberFormat("#,##0.00");
  unrealizedSheet.getRange(2, 10, rows.length, 1).setNumberFormat("yyyy/MM/dd");
}

function appendFuturesUnrealizedRow_(rows, state, side, existingPrices) {
  const position = state[side];
  if (!position || position.qty <= 0) return;

  const rowNumber = rows.length + 2;
  const sideLabel = futuresSideLabel_(side);
  const currentPrice = existingPrices[futuresPositionKey_(state.product, state.expiry, sideLabel)] || "";
  const unrealizedFormula = side === "long"
    ? `=IF(F${rowNumber}="","NA",(F${rowNumber}-E${rowNumber})*G${rowNumber}*D${rowNumber})`
    : `=IF(F${rowNumber}="","NA",(E${rowNumber}-F${rowNumber})*G${rowNumber}*D${rowNumber})`;
  const pointDiffFormula = side === "long"
    ? `=IF(F${rowNumber}="","NA",F${rowNumber}-E${rowNumber})`
    : `=IF(F${rowNumber}="","NA",E${rowNumber}-F${rowNumber})`;

  rows.push([
    state.product,
    state.expiry,
    sideLabel,
    position.qty,
    position.avgPrice,
    currentPrice,
    position.multiplier,
    unrealizedFormula,
    pointDiffFormula,
    position.firstDate
  ]);
}

function writeFuturesRealized_(realizedSheet, realizedRows, realizedColCount) {
  const lastRow = realizedSheet.getLastRow();
  const colCount = realizedColCount || realizedSheet.getLastColumn();
  if (lastRow >= 2) realizedSheet.getRange(2, 1, lastRow - 1, colCount).clearContent();
  if (realizedRows.length === 0) return;

  realizedSheet.getRange(2, 1, realizedRows.length, colCount).setValues(realizedRows);
  realizedSheet.getRange(2, 1, realizedRows.length, 1).setNumberFormat("yyyy/MM/dd");
  realizedSheet.getRange(2, 5, realizedRows.length, 8).setNumberFormat("#,##0.00");
  realizedSheet.getRange(2, 13, realizedRows.length, 1).setNumberFormat("0.00%");
  realizedSheet.getRange(2, 14, realizedRows.length, 1).setNumberFormat("#,##0.00");
  realizedSheet.getRange(2, 15, realizedRows.length, 1).setNumberFormat('0" 天"');
  realizedSheet.getRange(2, 16, realizedRows.length, 4).setNumberFormat("#,##0.00");
  realizedSheet.getRange(2, 20, realizedRows.length, 2).setNumberFormat("0.00%");
}

function updateCumulativeProfitData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  updateCumulativeProfit_(ss);
  Browser.msgBox("完成", "累積獲利已更新。", Browser.Buttons.OK);
}

function updateCumulativeProfit_(ss) {
  const summarySheet = ss.getSheetByName("月度績效") || ss.insertSheet("月度績效");
  const stockStats = readStockMonthlyProfitStats_(ss.getSheetByName("已實現損益"), ss);
  const futuresStats = readFuturesMonthlyProfitStats_(ss.getSheetByName("期貨已實現損益"), ss);
  const headers = [
    "年度", "月份", "年月", "現貨已實現損益", "現貨投入成本", "現貨報酬率",
    "期貨已實現損益", "期貨名目價值", "期貨報酬率", "合計已實現損益", "累積已實現損益", "綜合報酬率(名目)"
  ];
  const startCol = 14; // N 欄，保留左側既有累積獲利規劃區。
  const clearRows = Math.max(summarySheet.getLastRow() - 1, 1);

  summarySheet.getRange(1, startCol, 1, headers.length).setValues([headers]).setFontWeight("bold");
  summarySheet.getRange(2, startCol, clearRows, headers.length).clearContent();

  const monthKeys = {};
  Object.keys(stockStats).forEach(key => monthKeys[key] = true);
  Object.keys(futuresStats).forEach(key => monthKeys[key] = true);

  let cumulativeProfit = 0;
  const rows = Object.keys(monthKeys).sort().map(key => {
    const stock = stockStats[key] || { profit: 0, basis: 0 };
    const futures = futuresStats[key] || { profit: 0, basis: 0 };
    const totalProfit = stock.profit + futures.profit;
    const totalBasis = stock.basis + futures.basis;
    cumulativeProfit += totalProfit;

    const parts = key.split("-");
    return [
      Number(parts[0]),
      Number(parts[1]),
      key,
      stock.profit,
      stock.basis,
      stock.basis > 0 ? stock.profit / stock.basis : "",
      futures.profit,
      futures.basis,
      futures.basis > 0 ? futures.profit / futures.basis : "",
      totalProfit,
      cumulativeProfit,
      totalBasis > 0 ? totalProfit / totalBasis : ""
    ];
  });

  if (rows.length === 0) return;

  summarySheet.getRange(2, startCol, rows.length, headers.length).setValues(rows);
  summarySheet.getRange(2, startCol, rows.length, 2).setNumberFormat("0");
  summarySheet.getRange(2, startCol + 3, rows.length, 2).setNumberFormat("#,##0.00");
  summarySheet.getRange(2, startCol + 5, rows.length, 1).setNumberFormat("0.00%");
  summarySheet.getRange(2, startCol + 6, rows.length, 2).setNumberFormat("#,##0.00");
  summarySheet.getRange(2, startCol + 8, rows.length, 1).setNumberFormat("0.00%");
  summarySheet.getRange(2, startCol + 9, rows.length, 2).setNumberFormat("#,##0.00");
  summarySheet.getRange(2, startCol + 11, rows.length, 1).setNumberFormat("0.00%");
}

function readStockMonthlyProfitStats_(realizedSheet, ss) {
  const stats = {};
  if (!realizedSheet) return stats;

  const lastRow = realizedSheet.getLastRow();
  if (lastRow < 2) return stats;

  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const values = realizedSheet.getRange(2, 1, lastRow - 1, 12).getValues();
  values.forEach(row => {
    const txDate = new Date(row[0]);
    if (isNaN(txDate.getTime())) return;

    const key = Utilities.formatDate(txDate, tz, "yyyy-MM");
    if (!stats[key]) stats[key] = { profit: 0, basis: 0 };
    stats[key].profit += Number(row[9] || 0);
    stats[key].basis += Number(row[7] || 0);
  });

  return stats;
}

function readFuturesMonthlyProfitStats_(realizedSheet, ss) {
  const stats = {};
  if (!realizedSheet) return stats;

  const lastRow = realizedSheet.getLastRow();
  if (lastRow < 2) return stats;

  const tz = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  const headerMap = getHeaderMap_(realizedSheet);
  const closeDateCol = headerMap["平倉日期"];
  const qtyCol = headerMap["平倉口數"];
  const avgPriceCol = headerMap["平均進場點位"];
  const multiplierCol = headerMap["每點價值"];
  const netProfitCol = headerMap["淨損益"];
  if ([closeDateCol, qtyCol, avgPriceCol, multiplierCol, netProfitCol].some(value => typeof value !== "number")) return stats;

  const values = realizedSheet.getRange(2, 1, lastRow - 1, realizedSheet.getLastColumn()).getValues();
  values.forEach(row => {
    const txDate = new Date(row[closeDateCol]);
    if (isNaN(txDate.getTime())) return;

    const qty = Math.abs(Number(row[qtyCol] || 0));
    const avgPrice = Math.abs(Number(row[avgPriceCol] || 0));
    const multiplier = Math.abs(Number(row[multiplierCol] || 0));
    const key = Utilities.formatDate(txDate, tz, "yyyy-MM");
    if (!stats[key]) stats[key] = { profit: 0, basis: 0 };
    stats[key].profit += Number(row[netProfitCol] || 0);
    stats[key].basis += avgPrice * multiplier * qty;
  });

  return stats;
}

function showAbout() {
  Browser.msgBox("關於系統", "本工具由 Gemini, Cursor Agent 協作開發。\\n功能：自動查名、Alpha分析、資金水位與月度戰報。", Browser.Buttons.OK);
}

/**
 * Analytics（需求 十七）與 Dashboard 模型（需求 十八）。純計算，輸出物件與二維表格。
 */

function PA_periodTable_(navRows, keyFn) {
  var groups = PA_groupBy_(navRows, function (r) { return keyFn(r['Date']); });
  return groups.keys.map(function (k) {
    var rows = groups.map[k];
    var chain = function (field) {
      var vals = rows.map(function (r) { return r[field]; }).filter(PA_isFiniteNum_);
      if (!vals.length) return null;
      return vals.reduce(function (f, v) { return f * (1 + v); }, 1) - 1;
    };
    var port = chain('Daily Return');
    var etf = chain('0050 Daily Return');
    var idx = chain('TAIEX Daily Return');
    return {
      period: k,
      from: rows[0]['Date'],
      to: rows[rows.length - 1]['Date'],
      pnl: PA_sum_(rows.map(function (r) { return r['Daily P&L']; })),
      externalFlow: PA_sum_(rows.map(function (r) { return r['External Cash Flow']; })),
      endNav: rows[rows.length - 1]['Total Portfolio NAV'],
      portfolio: port,
      etf: etf,
      index: idx,
      excessEtf: port !== null && etf !== null ? port - etf : null,
      excessIndex: port !== null && idx !== null ? port - idx : null
    };
  });
}

function PA_qualityStats_(records, settings) {
  var closed = records.filter(function (r) { return r['Status'] === 'Closed'; });
  var pnl = closed.map(function (r) { return r['Net P&L']; }).filter(PA_isFiniteNum_);
  var wins = pnl.filter(function (v) { return v > 0; });
  var losses = pnl.filter(function (v) { return v < 0; });
  var avgWin = PA_mean_(wins);
  var avgLoss = PA_mean_(losses);
  var floor = settings.captureWinsorFloor;
  var captures = closed.map(function (r) { return r['MFE Capture Rate']; }).filter(PA_isFiniteNum_);
  var winnerCaptures = closed.filter(function (r) { return r['Net P&L'] > 0; }).map(function (r) { return r['MFE Capture Rate']; }).filter(PA_isFiniteNum_);
  var share = function (field, test) {
    var vals = closed.map(function (r) { return r[field]; }).filter(PA_isFiniteNum_);
    if (!vals.length) return null;
    return vals.filter(test).length / vals.length;
  };
  return {
    episodes: closed.length,
    openEpisodes: records.length - closed.length,
    winRate: pnl.length ? wins.length / pnl.length : null,
    avgWin: avgWin,
    avgLoss: avgLoss,
    winLossRatio: avgWin !== null && avgLoss ? avgWin / Math.abs(avgLoss) : null,
    totalNetPnl: PA_sum_(pnl),
    avgMaeAmount: PA_mean_(closed.map(function (r) { return r['MAE Amount']; })),
    avgMaePct: PA_mean_(closed.map(function (r) { return r['MAE %']; })),
    avgMfeAmount: PA_mean_(closed.map(function (r) { return r['MFE Amount']; })),
    avgMfePct: PA_mean_(closed.map(function (r) { return r['MFE %']; })),
    avgCapture: captures.length ? PA_mean_(captures.map(function (v) { return Math.max(floor, v); })) : null,
    medianCapture: PA_median_(captures),
    winnerCapture: PA_mean_(winnerCaptures),
    captureValid: captures.length,
    captureNA: closed.length - captures.length,
    avgEntryEff: PA_mean_(closed.map(function (r) { return r['Entry Efficiency']; })),
    avgExitEff: PA_mean_(closed.map(function (r) { return r['Exit Efficiency']; })),
    avgHoldingDays: PA_mean_(closed.map(function (r) { return r['Holding Days']; })),
    avgPost5Close: PA_mean_(closed.map(function (r) { return r['Post 5D Close Return']; })),
    avgPost10Fav: PA_mean_(closed.map(function (r) { return r['Post 10D Max Favorable']; })),
    earlyEntryShare: share('Entry Efficiency', function (v) { return v > settings.inefficiencyThreshold; }),
    earlyExitShare: share('Exit Efficiency', function (v) { return v > settings.inefficiencyThreshold; }),
    largeMaeShare: share('MAE %', function (v) { return v >= settings.largeMaeThreshold; }),
    postExitRallyShare: share('Post 10D Max Favorable', function (v) { return v >= settings.postExitRallyThreshold; })
  };
}

function PA_behaviorTable_(records, field, label) {
  var closed = records.filter(function (r) { return r['Status'] === 'Closed'; });
  var groups = PA_groupBy_(closed, function (r) { return r[field] ? String(r[field]) : '(未標記)'; });
  return groups.keys.sort().map(function (k) {
    var rows = groups.map[k];
    var pnl = rows.map(function (r) { return r['Net P&L']; }).filter(PA_isFiniteNum_);
    return {
      dimension: label,
      group: k,
      count: rows.length,
      winRate: pnl.length ? pnl.filter(function (v) { return v > 0; }).length / pnl.length : null,
      avgPnl: PA_mean_(pnl),
      avgMaePct: PA_mean_(rows.map(function (r) { return r['MAE %']; })),
      avgMfePct: PA_mean_(rows.map(function (r) { return r['MFE %']; })),
      avgCapture: PA_mean_(rows.map(function (r) { return r['MFE Capture Rate']; }).filter(PA_isFiniteNum_).map(function (v) { return Math.max(-1, v); }))
    };
  });
}

/** navRows, episodeRecords（TradeEpisodes 物件） → analytics 物件 */
function PA_buildAnalytics_(navRows, episodeRecords, settings) {
  var last = navRows.length ? navRows[navRows.length - 1] : null;
  var dd = PA_drawdownStats_(navRows);
  var weekly = PA_periodTable_(navRows, PA_weekKey_);
  var monthly = PA_periodTable_(navRows, PA_monthKey_);
  var perf = {
    asOf: last ? last['Date'] : '',
    currentNav: last ? last['Total Portfolio NAV'] : null,
    weekReturn: weekly.length ? weekly[weekly.length - 1].portfolio : null,
    weekPnl: weekly.length ? weekly[weekly.length - 1].pnl : null,
    monthReturn: monthly.length ? monthly[monthly.length - 1].portfolio : null,
    monthPnl: monthly.length ? monthly[monthly.length - 1].pnl : null,
    cumulativeReturn: last ? last['Cumulative Return'] : null,
    cumulativePnl: PA_sum_(navRows.map(function (r) { return r['Daily P&L']; })),
    etfCumulative: last ? last['0050 Cumulative Return'] : null,
    indexCumulative: last ? last['TAIEX Cumulative Return'] : null,
    startDate: navRows.length ? navRows[0]['Date'] : '',
    drawdown: dd
  };
  perf.excessEtf = perf.cumulativeReturn !== null && perf.etfCumulative !== null ? perf.cumulativeReturn - perf.etfCumulative : null;
  perf.excessIndex = perf.cumulativeReturn !== null && perf.indexCumulative !== null ? perf.cumulativeReturn - perf.indexCumulative : null;
  var quality = PA_qualityStats_(episodeRecords, settings);
  var behavior = []
    .concat(PA_behaviorTable_(episodeRecords, 'Entry Type', 'Entry Type'))
    .concat(PA_behaviorTable_(episodeRecords, 'Exit Type', 'Exit Type'))
    .concat(PA_behaviorTable_(episodeRecords, 'Market Regime', 'Market Regime'))
    .concat(PA_behaviorTable_(episodeRecords, 'Asset Type', 'Asset Type'))
    .concat(PA_behaviorTable_(episodeRecords, 'Thesis/Theme', 'Thesis/Theme'));
  return { performance: perf, weekly: weekly, monthly: monthly, quality: quality, behavior: behavior };
}

function PA_verdict_(quality) {
  var e = quality.avgEntryEff;
  var x = quality.avgExitEff;
  if (!PA_isFiniteNum_(e) || !PA_isFiniteNum_(x)) return '資料不足';
  if (Math.abs(e - x) < 0.05) return 'Entry 與 Exit 差不多（差距 < 5%）';
  return e > x ? 'Entry 較需要改善（進場位置離區間低點較遠）' : 'Exit 較需要改善（出場位置離區間高點較遠）';
}

/** Analytics 物件 → 寫入 Analytics 分頁的二維陣列（每列等寬）。格式代碼：pct / money / num / text。 */
function PA_renderAnalyticsGrid_(a) {
  var W = 10;
  var grid = [];
  var formats = [];
  var row = function (cells, fmt) {
    var r = cells.slice();
    while (r.length < W) r.push('');
    grid.push(r.map(function (v) { return v === null || v === undefined || (typeof v === 'number' && !isFinite(v)) ? '' : v; }));
    var f = (fmt || []).slice();
    while (f.length < W) f.push('');
    formats.push(f);
  };
  var p = a.performance;
  var q = a.quality;
  row(['Performance', 'As of ' + p.asOf]);
  row(['指標', '數值']);
  row(['Current NAV', p.currentNav], ['', 'money']);
  row(['本週報酬 (WTD)', p.weekReturn], ['', 'pct']);
  row(['本週損益', p.weekPnl], ['', 'money']);
  row(['本月報酬 (MTD)', p.monthReturn], ['', 'pct']);
  row(['本月損益', p.monthPnl], ['', 'money']);
  row(['累積報酬 (TWR, 自 ' + p.startDate + ')', p.cumulativeReturn], ['', 'pct']);
  row(['累積投資損益', p.cumulativePnl], ['', 'money']);
  row(['0050 累積報酬（含息）', p.etfCumulative], ['', 'pct']);
  row(['TAIEX 累積報酬（價格指數）', p.indexCumulative], ['', 'pct']);
  row(['Excess vs 0050', p.excessEtf], ['', 'pct']);
  row(['Excess vs TAIEX', p.excessIndex], ['', 'pct']);
  row(['Max Drawdown', p.drawdown.maxDrawdown], ['', 'pct']);
  row(['MDD Peak / Trough / Recovery', p.drawdown.peakDate, p.drawdown.troughDate, p.drawdown.recoveryDate || '(尚未恢復)']);
  row(['Current Drawdown', p.drawdown.currentDrawdown], ['', 'pct']);
  row([]);
  row(['Trade Quality（已結束 episodes）']);
  row(['指標', '數值', '說明']);
  row(['Episodes', q.episodes, '持有中 ' + q.openEpisodes + ' 個不計入']);
  row(['Win Rate', q.winRate], ['', 'pct']);
  row(['Avg Win', q.avgWin], ['', 'money']);
  row(['Avg Loss', q.avgLoss], ['', 'money']);
  row(['Avg Win/Loss Ratio', q.winLossRatio], ['', 'num']);
  row(['Total Net P&L', q.totalNetPnl], ['', 'money']);
  row(['Avg MAE', q.avgMaeAmount, q.avgMaePct, 'NT$ / % of entry'], ['', 'money', 'pct']);
  row(['Avg MFE', q.avgMfeAmount, q.avgMfePct, 'NT$ / % of entry'], ['', 'money', 'pct']);
  row(['Avg MFE Capture', q.avgCapture, '負值下限 -100%；有效 ' + q.captureValid + ' 筆、N/A ' + q.captureNA + ' 筆'], ['', 'pct']);
  row(['Median MFE Capture', q.medianCapture], ['', 'pct']);
  row(['Avg Capture（僅獲利 episode）', q.winnerCapture], ['', 'pct']);
  row(['Avg Entry Efficiency', q.avgEntryEff, '越低越好'], ['', 'pct']);
  row(['Avg Exit Efficiency', q.avgExitEff, '越低越好'], ['', 'pct']);
  row(['Avg Holding Days', q.avgHoldingDays], ['', 'num']);
  row(['Avg Post-exit 5D Close Return', q.avgPost5Close, '正值 = 出場後仍朝原方向走'], ['', 'pct']);
  row(['Avg Post-exit 10D Max Favorable', q.avgPost10Fav], ['', 'pct']);
  row(['太早進場比例 (Entry Eff > 門檻)', q.earlyEntryShare], ['', 'pct']);
  row(['太早出場比例 (Exit Eff > 門檻)', q.earlyExitShare], ['', 'pct']);
  row(['承受過大回撤比例 (MAE% ≥ 門檻)', q.largeMaeShare], ['', 'pct']);
  row(['賣後續漲比例 (Post 10D Max Fav ≥ 門檻)', q.postExitRallyShare], ['', 'pct']);
  row(['判斷', PA_verdict_(q)]);
  row([]);
  row(['Behavior（依標籤分組，已結束 episodes）']);
  row(['Dimension', 'Group', 'Count', 'Win Rate', 'Avg P&L', 'Avg MAE %', 'Avg MFE %', 'Avg Capture']);
  a.behavior.forEach(function (b) {
    row([b.dimension, b.group, b.count, b.winRate, b.avgPnl, b.avgMaePct, b.avgMfePct, b.avgCapture], ['', '', 'num', 'pct', 'money', 'pct', 'pct', 'pct']);
  });
  row([]);
  row(['Monthly']);
  row(['Month', 'From', 'To', 'P&L', 'External Flow', 'Portfolio', '0050', 'TAIEX', 'Excess vs 0050', 'Excess vs TAIEX']);
  a.monthly.slice().reverse().forEach(function (m) {
    row([m.period, m.from, m.to, m.pnl, m.externalFlow, m.portfolio, m.etf, m.index, m.excessEtf, m.excessIndex], ['', '', '', 'money', 'money', 'pct', 'pct', 'pct', 'pct', 'pct']);
  });
  row([]);
  row(['Weekly（最近 26 週）']);
  row(['Week Of', 'From', 'To', 'P&L', 'External Flow', 'Portfolio', '0050', 'TAIEX', 'Excess vs 0050', 'Excess vs TAIEX']);
  a.weekly.slice(-26).reverse().forEach(function (w) {
    row([w.period, w.from, w.to, w.pnl, w.externalFlow, w.portfolio, w.etf, w.index, w.excessEtf, w.excessIndex], ['', '', '', 'money', 'money', 'pct', 'pct', 'pct', 'pct', 'pct']);
  });
  return { values: grid, formats: formats };
}

/** Dashboard 卡片 */
function PA_dashboardCards_(a) {
  var p = a.performance;
  var q = a.quality;
  return [
    ['Current NAV', p.currentNav, 'money'],
    ['本週報酬 / 損益', p.weekReturn, 'pct', p.weekPnl, 'money'],
    ['本月報酬 / 損益', p.monthReturn, 'pct', p.monthPnl, 'money'],
    ['累積報酬 (TWR)', p.cumulativeReturn, 'pct'],
    ['0050 累積（含息）/ 超額', p.etfCumulative, 'pct', p.excessEtf, 'pct'],
    ['TAIEX 累積 / 超額', p.indexCumulative, 'pct', p.excessIndex, 'pct'],
    ['Max Drawdown / 目前', p.drawdown.maxDrawdown, 'pct', p.drawdown.currentDrawdown, 'pct'],
    ['Avg MAE / MFE (NT$)', q.avgMaeAmount, 'money', q.avgMfeAmount, 'money'],
    ['Avg MFE Capture', q.avgCapture, 'pct'],
    ['Avg Entry / Exit Efficiency（越低越好）', q.avgEntryEff, 'pct', q.avgExitEff, 'pct'],
    ['跑贏 0050？', p.excessEtf === null ? '資料不足' : (p.excessEtf >= 0 ? '是' : '否'), 'text'],
    ['跑贏 TAIEX？', p.excessIndex === null ? '資料不足' : (p.excessIndex >= 0 ? '是' : '否'), 'text'],
    ['Entry 還是 Exit 要改善？', PA_verdict_(q), 'text']
  ];
}


/**
 * 現金流：`Cashflows` 是新的入出金輸入頁（使用者回覆 Q5）。
 * 初始化時由 `已實現損益!Q:Z` 舊帳種子匯入（舊帳不動）。
 *
 * 帳戶模型（使用者回覆 Q2、Q3）：
 * - Stock   = 股票交割戶（舊帳全部在此帳戶）
 * - Futures = 期貨保證金帳戶
 * Transfer 只用一列表示：Amount 以 Account 的角度記正負，Counter Account 得到相反金額，
 * 對整個投資組合是內部移轉（External = 0）。
 * 其他出金（轉永豐、轉國泰…）離開投資組合 → External Withdrawal。
 */

function PA_cashflowSourceKey_(date, direction, amount, ordinal) {
  return 'L|' + date + '|' + direction + '|' + amount + '|' + ordinal;
}

/**
 * legacyRows: [{ row, date, deposit, withdrawal, note }]（已依試算表讀出，未排序）
 * 回傳 Cashflows 物件陣列（尚未寫入）。
 */
function PA_seedCashflowsFromLegacy_(legacyRows, tz, keyword) {
  var futuresWord = keyword || '期貨';
  var ordinals = {};
  var out = [];
  legacyRows.forEach(function (r) {
    var date = PA_dateKey_(r.date, tz);
    if (!date) return;
    var note = String(r.note || '').trim();
    [['in', PA_num_(r.deposit)], ['out', PA_num_(r.withdrawal)]].forEach(function (pair) {
      var dir = pair[0];
      var amt = pair[1];
      if (!(amt > 0)) return;
      var ordKey = date + '|' + dir + '|' + amt;
      ordinals[ordKey] = (ordinals[ordKey] || 0) + 1;
      var rec = {
        'Date': date,
        'Type': dir === 'in' ? 'Deposit' : 'Withdrawal',
        'Amount': dir === 'in' ? amt : -amt,
        'Account': PA_ACCOUNT.STOCK,
        'Counter Account': '',
        'Description': note,
        'Is External': true,
        'Source': PA_LEGACY_SHEET.REALIZED + '!' + r.row,
        'Source Key': PA_cashflowSourceKey_(date, dir, amt, ordinals[ordKey])
      };
      if (note.indexOf(futuresWord) >= 0) {
        rec['Type'] = 'Transfer';
        rec['Counter Account'] = PA_ACCOUNT.FUTURES;
        rec['Is External'] = false;
        rec['Description'] = note + (dir === 'out' ? '（股票戶 → 期貨戶）' : '（期貨戶 → 股票戶）');
      } else if (dir === 'in' && note === '出金') {
        // 舊帳在股票戶「入金」列寫「出金」：推定為期貨戶出金轉回股票戶（使用者回覆：期貨淨投入 = 95,000 − 20,000）。
        rec['Type'] = 'Transfer';
        rec['Counter Account'] = PA_ACCOUNT.FUTURES;
        rec['Is External'] = false;
        rec['Description'] = '出金（推定：期貨戶 → 股票戶，可修改）';
      }
      out.push(rec);
    });
  });
  out.sort(function (a, b) { return a['Date'] < b['Date'] ? -1 : a['Date'] > b['Date'] ? 1 : 0; });
  return out;
}

function PA_normalizeCashflowType_(value) {
  var s = String(value || '').trim();
  var map = {
    'deposit': 'Deposit', '入金': 'Deposit', '轉入': 'Deposit',
    'withdrawal': 'Withdrawal', '出金': 'Withdrawal', '轉出': 'Withdrawal',
    'dividend': 'Dividend', '股利': 'Dividend', '股息': 'Dividend',
    'interest': 'Interest', '利息': 'Interest',
    'transfer': 'Transfer', '互轉': 'Transfer', '轉帳': 'Transfer', '內部移轉': 'Transfer',
    'other': 'Other', '其他': 'Other'
  };
  return map[s.toLowerCase()] || map[s] || '';
}

function PA_normalizeAccount_(value) {
  var s = String(value || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'futures' || s.indexOf('期貨') >= 0) return PA_ACCOUNT.FUTURES;
  if (s === 'stock' || s.indexOf('股票') >= 0 || s.indexOf('證券') >= 0 || s.indexOf('現貨') >= 0) return PA_ACCOUNT.STOCK;
  if (s === 'external' || s.indexOf('外部') >= 0) return 'External';
  return value;
}

/**
 * Cashflows 分頁物件 → 標準現金流：
 * { date, type, amount, account, counterAccount, isExternal, stockEffect, futuresEffect, externalAmount, description, row }
 * dividendIndex: { 'date|amount': true }，用來略過與 股利紀錄 重複的 Dividend 列。
 */
function PA_normalizeCashflows_(records, tz, dividendIndex, log) {
  var out = [];
  records.forEach(function (rec) {
    var date = PA_dateKey_(rec['Date'], tz);
    var type = PA_normalizeCashflowType_(rec['Type']);
    var raw = PA_num_(rec['Amount']);
    if (!date || !type || isNaN(raw) || raw === 0) {
      if (rec['Date'] || rec['Amount']) log.push({ level: 'WARN', message: 'Cashflows 第 ' + rec._row + ' 列無法辨識（日期/類型/金額），已略過', detail: JSON.stringify([rec['Date'], rec['Type'], rec['Amount']]) });
      return;
    }
    var account = PA_normalizeAccount_(rec['Account']) || PA_ACCOUNT.STOCK;
    var counter = PA_normalizeAccount_(rec['Counter Account']);
    var amount = raw;
    if (type === 'Deposit') amount = Math.abs(raw);
    if (type === 'Withdrawal') amount = -Math.abs(raw);
    if (type === 'Dividend' && dividendIndex && dividendIndex[date + '|' + Math.abs(raw)]) {
      log.push({ level: 'INFO', message: 'Cashflows 第 ' + rec._row + ' 列 Dividend 與股利紀錄重複，已略過（股利以股利紀錄為準）', detail: date + ' ' + raw });
      return;
    }
    var flow = {
      date: date, type: type, amount: amount, account: account, counterAccount: counter,
      description: String(rec['Description'] || ''), row: rec._row,
      stockEffect: 0, futuresEffect: 0, externalAmount: 0, isExternal: false
    };
    var apply = function (acct, value) {
      if (acct === PA_ACCOUNT.STOCK) flow.stockEffect += value;
      else if (acct === PA_ACCOUNT.FUTURES) flow.futuresEffect += value;
    };
    apply(account, amount);
    if (type === 'Transfer') {
      if (counter === PA_ACCOUNT.STOCK || counter === PA_ACCOUNT.FUTURES) {
        if (counter === account) log.push({ level: 'WARN', message: 'Cashflows 第 ' + rec._row + ' 列 Transfer 的 Account 與 Counter Account 相同', detail: account });
        apply(counter, -amount);
      } else {
        flow.isExternal = true;
        flow.externalAmount = amount;
        log.push({ level: 'WARN', message: 'Cashflows 第 ' + rec._row + ' 列 Transfer 未填 Counter Account，視為外部現金流', detail: date + ' ' + amount });
      }
    } else if (type === 'Deposit' || type === 'Withdrawal') {
      flow.isExternal = true;
      flow.externalAmount = amount;
    }
    out.push(flow);
  });
  out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  return out;
}

/** 新種子列中，Source Key 尚未存在於 Cashflows 的才加入（可重複執行同步舊帳）。 */
function PA_newSeedRows_(seedRows, existingRecords) {
  var existing = {};
  existingRecords.forEach(function (r) { if (r['Source Key']) existing[String(r['Source Key'])] = true; });
  return seedRows.filter(function (r) { return !existing[r['Source Key']]; });
}


/**
 * Portfolio Analytics & Trade Review System (PA)
 * 設定與常數。
 *
 * 命名規則：所有 PA 檔案只宣告 `PA_` 前綴的全域名稱。Apps Script 的所有 .gs 檔共用同一個
 * 全域命名空間，若宣告與 Code.gs 同名的函式會直接覆蓋既有函式。
 * 頂層只放常數，不呼叫其他檔案的函式（Apps Script 依檔案順序執行頂層程式碼）。
 */
var PA_VERSION = '1.0.0';

var PA_SHEET = {
  CONFIG: 'Config',
  CASHFLOWS: 'Cashflows',
  MARKET: 'MarketData_Daily',
  POSITIONS: 'Positions',
  EPISODES: 'TradeEpisodes',
  NAV: 'NAV_History',
  ANALYTICS: 'Analytics',
  DASHBOARD: 'Dashboard',
  LOG: 'System_Log',
  TAGS: '_EpisodeTags'
};

var PA_LEGACY_SHEET = {
  STOCK_TRADES: '交易紀錄',
  FUTURES_TRADES: '期貨交易紀錄',
  DIVIDENDS: '股利紀錄',
  REALIZED: '已實現損益',
  UNREALIZED: '未實現損益',
  FUTURES_UNREALIZED: '期貨未實現損益'
};

/** 以表頭名稱找欄位；第一個符合的別名勝出。使用者不需要改欄名。 */
var PA_HEADER_ALIASES = {
  stockTrades: {
    date: ['日期', 'Trade Date', '成交日期'],
    time: ['Trade Time', '成交時間', '時間'],
    symbol: ['代號', '股票代號', 'Symbol'],
    name: ['商品', '股票名稱', 'Name'],
    side: ['買賣別', 'Side'],
    qty: ['成交股數', 'Quantity', '股數'],
    price: ['成交價格', 'Price'],
    amount: ['成交金額', 'Amount'],
    fee: ['手續費', 'Fees'],
    tax: ['稅金', 'Taxes', '交易稅'],
    netCash: ['淨進出金額', 'Net Cash'],
    notes: ['備註', 'Notes']
  },
  futuresTrades: {
    date: ['日期', 'Trade Date'],
    time: ['Trade Time', '成交時間'],
    product: ['商品代碼', 'Symbol'],
    contractMonth: ['契約月份', 'Contract Month'],
    action: ['動作', 'Action'],
    qty: ['口數', 'Quantity'],
    price: ['成交點位', 'Price'],
    pointValue: ['每點價值(可空白)', '每點價值', 'Point Value'],
    fee: ['手續費', 'Fees'],
    tax: ['交易稅', 'Taxes'],
    notes: ['備註', 'Notes'],
    isRollover: ['Is Rollover', '是否轉倉'],
    rolloverGroup: ['Rollover Group ID', '轉倉群組']
  },
  dividends: {
    date: ['日期', 'Date'],
    symbol: ['股票代碼', '代號', 'Symbol'],
    name: ['股票名稱', 'Name'],
    amount: ['總金額', 'Amount'],
    notes: ['備註', 'Notes']
  },
  cashflows: {
    date: ['Date', '日期'],
    type: ['Type', '類型'],
    amount: ['Amount', '金額'],
    account: ['Account', '帳戶'],
    counterAccount: ['Counter Account', '對方帳戶'],
    description: ['Description', '說明', '備註'],
    isExternal: ['Is External', '外部現金流'],
    source: ['Source', '來源'],
    sourceKey: ['Source Key']
  },
  futuresUnrealized: {
    product: ['商品代碼'],
    contractMonth: ['契約月份'],
    side: ['方向'],
    qty: ['未平倉口數'],
    avgPrice: ['平均進場點位'],
    price: ['現價']
  },
  stockUnrealized: {
    symbol: ['股票代號'],
    qty: ['持有股數'],
    avgCost: ['平均成本']
  }
};

/** 券商商品代碼 → TAIFEX 商品代碼。依序比對（微台、小台要在大台之前）。 */
var PA_FUTURES_PRODUCTS = [
  { code: 'TMF', name: '微型臺指期貨', pointValue: 10, patterns: [/^FITMN/i, /^TMF/i, /微型?[台臺]指|微台/] },
  { code: 'MTX', name: '小型臺指期貨', pointValue: 50, patterns: [/^FIMTX/i, /^MTX/i, /小[台臺]|小型[台臺]指/] },
  { code: 'TX', name: '臺股期貨', pointValue: 200, patterns: [/^FITX/i, /^TXF/i, /^TX$/i, /大[台臺]|[台臺]指期|[台臺]股期貨/] }
];

var PA_BENCHMARK = { ETF: '0050', INDEX: 'TAIEX' };

var PA_ACCOUNT = { STOCK: 'Stock', FUTURES: 'Futures' };

var PA_CASHFLOW_TYPES = ['Deposit', 'Withdrawal', 'Dividend', 'Interest', 'Transfer', 'Other'];

var PA_TAG_OPTIONS = {
  entryType: ['Left', 'Right', 'Pullback', 'Breakout', 'Re-entry', 'Other'],
  exitType: ['Target', 'Trailing Stop', 'Thesis Break', 'Technical Break', 'Risk Reduction', 'Liquidity Need', 'Fear / Discretionary', 'Rollover', 'Other'],
  marketRegime: ['Bull', 'Sideways', 'Bear', 'High Volatility', 'Event-driven'],
  thesis: ['Index', 'Cooling', 'ABF', 'PCB', 'AI Power', 'Biotech', 'Semiconductor', 'Other']
};

/** Config 分頁的預設值（Key, Value, 說明）。使用者可在 Config 分頁修改。 */
var PA_DEFAULT_SETTINGS = [
  ['NAV Start Date', '', 'NAV 起算日（空白 = 第一筆現金流或交易日）'],
  ['Rollover Note Keyword', '轉倉', '備註含此字且結構吻合時視為轉倉'],
  ['MFE Min Ratio', 0.003, 'MFE 小於進場價 × 此比例時，Capture 顯示 N/A（MFE Too Small）'],
  ['Capture Winsor Floor', -1, 'Analytics 平均 Capture 時負值下限'],
  ['Post Exit Days', '1,3,5,10', 'Post-exit 觀察的交易日數'],
  ['Dividend Grace Days', 45, '賣出後幾天內入帳的股利仍歸屬該 episode（與既有已實現損益一致）'],
  ['Large MAE Threshold', 0.08, 'MAE% 超過此值視為承受過大回撤'],
  ['Post Exit Rally Threshold', 0.05, '出場後 10 日最大有利漲幅超過此值視為賣太早'],
  ['Inefficiency Threshold', 0.5, 'Entry/Exit Efficiency 高於此值視為太早進場/出場'],
  ['Stock History Source', 'TWSE', 'TWSE（官方，失敗時改用 Yahoo）或 Yahoo'],
  ['Fetch Delay Ms', 1200, '連續呼叫 TWSE/TPEx 之間的間隔（避免被暫時封鎖）'],
  ['Refresh Legacy Sheets Daily', true, '每日更新時是否一併執行既有「更新現貨損益 / 更新期貨損益」'],
  ['Daily Update Hour', 17, '每日更新觸發的小時（試算表時區）'],
  ['Legacy Ledger Start Row', 8, '已實現損益 入出金帳起始列（與既有 getNetTransfer_ 相同）'],
  ['Legacy Ledger Date Col', 'Q', '入出金帳：日期欄'],
  ['Legacy Ledger In Col', 'T', '入出金帳：轉入欄'],
  ['Legacy Ledger Out Col', 'Y', '入出金帳：轉出欄'],
  ['Legacy Ledger Note Col', 'Z', '入出金帳：備註欄']
];

var PA_SYMBOL_HEADERS = ['Symbol', 'Name', 'Market', 'Asset Type', 'Yahoo Symbol', 'Notes'];

var PA_HEADERS = {
  cashflows: ['Date', 'Type', 'Amount', 'Account', 'Counter Account', 'Description', 'Is External', 'Source', 'Source Key'],
  market: ['Date', 'Symbol', 'Asset Type', 'Contract Month', 'Open', 'High', 'Low', 'Close', 'Settlement', 'Adjusted Close', 'Volume', 'Data Source', 'Retrieved At', 'Quality'],
  positions: ['As Of', 'Symbol', 'Name', 'Asset Type', 'Contract Month', 'Direction', 'Quantity', 'Average Cost', 'Current Price', 'Price Date', 'Market Value', 'Unrealized P&L', 'Price Source', 'Data Quality', 'Legacy Check'],
  episodes: [
    'Episode ID', 'Asset Type', 'Symbol', 'Name', 'Direction', 'Status', 'Contracts', 'Rollover Count', 'Rollover Group IDs',
    'Start Date', 'End Date', 'First Entry Date', 'Last Exit Date', 'Holding Days', 'Trading Days',
    'Entries', 'Exits', 'Max Position Size', 'Total Quantity Traded', 'Average Entry Price', 'Average Exit Price', 'Point Value',
    'Realized P&L', 'Fees', 'Taxes', 'Dividends', 'Net P&L', 'Unrealized P&L', 'Return %',
    'Episode High', 'Episode Low', 'MAE Points', 'MAE %', 'MAE Amount', 'MFE Points', 'MFE %', 'MFE Amount', 'MAE/MFE Method',
    'MFE Capture Rate', 'Capture Note', 'Entry Efficiency', 'Exit Efficiency',
    'Post 1D Close Return', 'Post 3D Close Return', 'Post 5D Close Return', 'Post 10D Close Return',
    'Post 1D Max Favorable', 'Post 3D Max Favorable', 'Post 5D Max Favorable', 'Post 10D Max Favorable',
    'Data Precision', 'MAE/MFE Precision', 'Confidence', 'Data Quality', 'Source',
    'Entry Type', 'Exit Type', 'Market Regime', 'Thesis/Theme', 'Notes'
  ],
  nav: [
    'Date', 'Cash', 'Stock Market Value', 'Futures Unrealized P&L', 'Futures Margin Balance', 'Total Portfolio NAV',
    'External Cash Flow', 'Internal Transfer', 'Daily P&L', 'Daily Return', 'Weekly Return', 'Monthly Return', 'Cumulative Return', 'TWR Index',
    '0050 Daily Return', '0050 Cumulative Return', 'TAIEX Daily Return', 'TAIEX Cumulative Return', 'Drawdown', 'Data Quality'
  ],
  log: ['Timestamp', 'Job', 'Level', 'Message', 'Detail'],
  tags: ['Episode ID', 'Entry Type', 'Exit Type', 'Market Regime', 'Thesis/Theme', 'Notes', 'Last Seen', 'Status']
};

var PA_TAG_FIELDS = ['Entry Type', 'Exit Type', 'Market Regime', 'Thesis/Theme', 'Notes'];


/**
 * Analytics 與 Dashboard 分頁輸出（Apps Script 服務層）。
 * 內容由 PA_renderAnalyticsGrid_ / PA_dashboardCards_（純函式，可測）產生，這裡只負責寫入與圖表。
 */

function PA_patternFor_(code, value) {
  if (code && PA_FORMAT[code]) return PA_FORMAT[code];
  if (typeof value === 'number') return '#,##0.##';
  return '@';
}

function PA_writeAnalytics_(analytics) {
  var sheet = PA_ensureSheet_(PA_SHEET.ANALYTICS, null);
  var grid = PA_renderAnalyticsGrid_(analytics);
  sheet.clear();
  if (!grid.values.length) return;
  var width = grid.values[0].length;
  var range = sheet.getRange(1, 1, grid.values.length, width);
  var patterns = grid.values.map(function (row, r) {
    return row.map(function (v, c) { return PA_patternFor_(grid.formats[r][c], v); });
  });
  range.setNumberFormats(patterns);
  range.setValues(grid.values);
  grid.values.forEach(function (row, r) {
    var isSection = row[0] && row.slice(1).every(function (v) { return v === ''; }) || (r === 0);
    var isHeader = row[0] === '指標' || row[0] === 'Dimension' || row[0] === 'Month' || row[0] === 'Week Of';
    if (isSection && !isHeader) sheet.getRange(r + 1, 1, 1, width).setFontWeight('bold').setFontSize(12).setBackground('#e8f0fe');
    if (isHeader) sheet.getRange(r + 1, 1, 1, width).setFontWeight('bold').setBackground('#f1f3f4');
  });
  sheet.setColumnWidth(1, 300);
  sheet.setFrozenRows(1);
}

/**
 * Dashboard：
 * - 左側卡片（A:D）：重點數字
 * - 右側（F 欄起）：累積報酬比較圖、回撤圖、最近 episodes
 * - 圖表資料放在 Z 欄之後（隱藏欄），每次重算重寫
 */
function PA_writeDashboard_(analytics, navRows, result) {
  var sheet = PA_ensureSheet_(PA_SHEET.DASHBOARD, null);
  sheet.getCharts().forEach(function (c) { sheet.removeChart(c); });
  sheet.clear();
  var p = analytics.performance;
  sheet.getRange('A1').setValue('Portfolio Dashboard').setFontSize(18).setFontWeight('bold');
  sheet.getRange('A2').setValue('資料日期 ' + (p.asOf || '—') + '｜更新於 ' + PA_nowText_() + '｜報酬為時間加權（TWR），入金/出金不影響報酬率')
    .setFontColor('#5f6368');

  var cards = PA_dashboardCards_(analytics);
  var rows = [['指標', '數值', '', '']];
  var fmts = [['@', '@', '@', '@']];
  cards.forEach(function (c) {
    var v1 = c[1] === null || c[1] === undefined || (typeof c[1] === 'number' && !isFinite(c[1])) ? '—' : c[1];
    var v2 = c.length > 3 ? (c[3] === null || c[3] === undefined || (typeof c[3] === 'number' && !isFinite(c[3])) ? '—' : c[3]) : '';
    rows.push([c[0], v1, v2, '']);
    fmts.push(['@', typeof v1 === 'number' ? PA_patternFor_(c[2], v1) : '@', typeof v2 === 'number' ? PA_patternFor_(c[4], v2) : '@', '@']);
  });
  var cardRange = sheet.getRange(4, 1, rows.length, 4);
  cardRange.setNumberFormats(fmts);
  cardRange.setValues(rows);
  sheet.getRange(4, 1, 1, 4).setFontWeight('bold').setBackground('#f1f3f4');
  sheet.getRange(5, 2, rows.length - 1, 2).setFontSize(12).setFontWeight('bold').setHorizontalAlignment('right');
  sheet.setColumnWidth(1, 260);
  sheet.setColumnWidths(2, 2, 130);

  var dataCol = 27; // AA
  if (navRows.length) {
    var chartRows = [['Date', 'Portfolio', '0050', 'TAIEX', 'Drawdown']].concat(navRows.map(function (r) {
      return [r['Date'], PA_numOrBlank_(r['Cumulative Return']), PA_numOrBlank_(r['0050 Cumulative Return']), PA_numOrBlank_(r['TAIEX Cumulative Return']), PA_numOrBlank_(r['Drawdown'])];
    }));
    var dataRange = sheet.getRange(1, dataCol, chartRows.length, 5);
    dataRange.setValues(chartRows);
    sheet.getRange(2, dataCol, chartRows.length - 1, 1).setNumberFormat(PA_FORMAT.date);
    sheet.getRange(2, dataCol + 1, chartRows.length - 1, 4).setNumberFormat(PA_FORMAT.pct);

    var lineChart = sheet.newChart()
      .setChartType(Charts.ChartType.LINE)
      .addRange(sheet.getRange(1, dataCol, chartRows.length, 4))
      .setNumHeaders(1)
      .setPosition(4, 6, 0, 0)
      .setOption('title', '累積報酬：Portfolio vs 0050（含息） vs TAIEX')
      .setOption('vAxis.format', 'percent')
      .setOption('legend', { position: 'bottom' })
      .setOption('width', 760)
      .setOption('height', 340)
      .setOption('series', { 0: { color: '#1a73e8', lineWidth: 3 }, 1: { color: '#34a853' }, 2: { color: '#9aa0a6' } })
      .build();
    sheet.insertChart(lineChart);

    var ddChart = sheet.newChart()
      .setChartType(Charts.ChartType.AREA)
      .addRange(sheet.getRange(1, dataCol, chartRows.length, 1))
      .addRange(sheet.getRange(1, dataCol + 4, chartRows.length, 1))
      .setNumHeaders(1)
      .setPosition(22, 6, 0, 0)
      .setOption('title', 'Drawdown（以 TWR 指數計）')
      .setOption('vAxis.format', 'percent')
      .setOption('legend', { position: 'none' })
      .setOption('width', 760)
      .setOption('height', 240)
      .setOption('series', { 0: { color: '#d93025' } })
      .build();
    sheet.insertChart(ddChart);
    sheet.hideColumns(dataCol, 5);
  } else {
    sheet.getRange(4, 6).setValue('尚無 NAV 資料：請先執行「補抓歷史市場資料」（需要 TAIEX 交易日曆與股價）。').setFontColor('#d93025');
  }

  var recent = (result.episodeRecords || []).filter(function (r) { return r['Status'] === 'Closed'; })
    .sort(function (a, b) { return a['Last Exit Date'] < b['Last Exit Date'] ? 1 : -1; })
    .slice(0, 10);
  var startRow = Math.max(rows.length + 6, 20);
  sheet.getRange(startRow, 1).setValue('最近結束的 10 個 Episodes').setFontWeight('bold').setFontSize(12);
  var head = ['Episode ID', 'Net P&L', 'MFE Capture', 'Exit Efficiency'];
  var body = recent.map(function (r) {
    return [
      r['Episode ID'], PA_numOrBlank_(r['Net P&L']),
      PA_isFiniteNum_(r['MFE Capture Rate']) ? r['MFE Capture Rate'] : (r['Capture Note'] || 'N/A'),
      PA_isFiniteNum_(r['Exit Efficiency']) ? r['Exit Efficiency'] : 'N/A'
    ];
  });
  var table = [head].concat(body);
  var tFmt = table.map(function (row, i) {
    if (i === 0) return ['@', '@', '@', '@'];
    return ['@', PA_FORMAT.money, typeof row[2] === 'number' ? PA_FORMAT.pct : '@', typeof row[3] === 'number' ? PA_FORMAT.pct : '@'];
  });
  var tRange = sheet.getRange(startRow + 1, 1, table.length, 4);
  tRange.setNumberFormats(tFmt);
  tRange.setValues(table);
  sheet.getRange(startRow + 1, 1, 1, 4).setFontWeight('bold').setBackground('#f1f3f4');
  sheet.setFrozenRows(2);
}

function PA_numOrBlank_(v) {
  return typeof v === 'number' && isFinite(v) ? v : '';
}


/**
 * Trade Episode 切分（需求 四.5、五）。
 *
 * Episode = 同一資產、同一標的族、同一方向的淨部位從 0 → 非 0 開始，回到 0 結束。
 * 股票以代號為標的族；期貨以 TAIFEX 商品（例 TMF）為標的族並「跨契約月份合計」，
 * 因此轉倉（舊月平倉 + 新月建倉）只要被確認，就不會切斷 episode。
 *
 * 轉倉確認規則（保守）：
 *   1. 手動 `Rollover Group ID` → 合併（Is Rollover = FALSE 可否決）。
 *   2. 同日、同商品、同方向、舊月平倉與較遠月建倉「等量」，且各腿備註含「轉倉」或 Is Rollover = TRUE → 合併。
 *   3. 只有結構吻合、沒有備註/旗標 → 不合併，標記 Possible Rollover 供使用者確認。
 */

function PA_detectRollovers_(futTrades, settings, log) {
  var keyword = settings.rolloverKeyword || '轉倉';
  var groups = {};
  var possible = [];
  var active = futTrades.filter(function (t) { return !t.excluded; });
  var flaggedLeg = function (t) { return t.isRollover === true || t.notes.indexOf(keyword) >= 0; };

  active.forEach(function (t) {
    if (t.rolloverGroup && t.isRollover !== false) {
      var gid = 'M-' + t.rolloverGroup;
      if (!groups[gid]) groups[gid] = { id: gid, legs: [], reason: 'Manual Group' };
      groups[gid].legs.push(t);
    }
  });

  var buckets = PA_groupBy_(active.filter(function (t) { return !t.rolloverGroup; }), function (t) {
    return t.date + '|' + t.symbol + '|' + t.direction;
  });
  buckets.keys.forEach(function (k) {
    var legs = buckets.map[k];
    var closes = legs.filter(function (t) { return !t.isOpen; });
    var opens = legs.filter(function (t) { return t.isOpen; });
    if (!closes.length || !opens.length) {
      legs.filter(flaggedLeg).forEach(function (t) {
        log.push({ level: 'WARN', message: '期貨交易紀錄 第 ' + t.row + ' 列標示轉倉，但同日找不到對應的另一腿，未合併', detail: k });
      });
      return;
    }
    var maxOpen = opens.reduce(function (m, t) { return t.contractMonth > m ? t.contractMonth : m; }, '');
    var minClose = closes.reduce(function (m, t) { return !m || t.contractMonth < m ? t.contractMonth : m; }, '');
    var rc = closes.filter(function (t) { return t.contractMonth < maxOpen; });
    var ro = opens.filter(function (t) { return t.contractMonth > minClose; });
    var qtyClose = rc.reduce(function (s, t) { return s + t.qty; }, 0);
    var qtyOpen = ro.reduce(function (s, t) { return s + t.qty; }, 0);
    var maxRc = rc.reduce(function (m, t) { return t.contractMonth > m ? t.contractMonth : m; }, '');
    var minRo = ro.reduce(function (m, t) { return !m || t.contractMonth < m ? t.contractMonth : m; }, '');
    var structural = rc.length > 0 && ro.length > 0 && maxRc < minRo && Math.abs(qtyClose - qtyOpen) < 1e-9;
    var sel = rc.concat(ro);
    var vetoed = sel.some(function (t) { return t.isRollover === false; });
    var allFlagged = sel.length > 0 && sel.every(flaggedLeg);
    var anyFlagged = legs.some(flaggedLeg);
    var parts = k.split('|');
    if (structural && allFlagged && !vetoed) {
      var gid2 = 'R-' + parts[0].replace(/-/g, '') + '-' + parts[1] + '-' + (parts[2] === 'long' ? 'L' : 'S');
      var explicit = sel.every(function (t) { return t.isRollover === true; });
      groups[gid2] = { id: gid2, legs: sel, reason: explicit ? 'Flag+Structure' : 'Note+Structure' };
    } else if (structural && !vetoed) {
      possible.push({ date: parts[0], symbol: parts[1], direction: parts[2], rows: sel.map(function (t) { return t.row; }) });
      sel.forEach(function (t) { t.quality.push('Possible Rollover'); });
      log.push({ level: 'INFO', message: '期貨 ' + parts[0] + ' 結構像轉倉（Possible Rollover）但未標示，未合併；如為轉倉請在 Is Rollover 填 TRUE', detail: 'rows ' + sel.map(function (t) { return t.row; }).join(',') });
    } else if (anyFlagged) {
      log.push({ level: 'WARN', message: '期貨 ' + parts[0] + ' 備註為轉倉但不符合「舊月平倉 + 遠月等量建倉」，未合併', detail: 'rows ' + legs.map(function (t) { return t.row; }).join(',') });
    }
  });

  Object.keys(groups).forEach(function (gid) {
    var g = groups[gid];
    var closes = g.legs.filter(function (t) { return !t.isOpen; });
    var opens = g.legs.filter(function (t) { return t.isOpen; });
    if (!closes.length || !opens.length) {
      log.push({ level: 'WARN', message: '轉倉群組 ' + gid + ' 缺少平倉或建倉腿，未合併', detail: g.legs.map(function (t) { return t.row; }).join(',') });
      delete groups[gid];
      return;
    }
    var vwap = function (arr) {
      var q = arr.reduce(function (s, t) { return s + t.qty; }, 0);
      return arr.reduce(function (s, t) { return s + t.qty * t.price; }, 0) / q;
    };
    g.date = closes[closes.length - 1].date;
    g.symbol = g.legs[0].symbol;
    g.direction = g.legs[0].direction;
    g.fromMonth = closes.reduce(function (m, t) { return t.contractMonth > m ? t.contractMonth : m; }, '');
    g.toMonth = opens.reduce(function (m, t) { return !m || t.contractMonth < m ? t.contractMonth : m; }, '');
    g.qty = closes.reduce(function (s, t) { return s + t.qty; }, 0);
    g.closeAvg = vwap(closes);
    g.openAvg = vwap(opens);
    g.spread = g.openAvg - g.closeAvg;
    g.legs.forEach(function (t) { t.rolloverGroupId = gid; t.isRolloverLeg = true; });
  });
  return { groups: groups, possible: possible };
}

function PA_episodeKey_(t) {
  return (t.assetClass === 'Futures' ? 'F|' : 'S|') + t.symbol + '|' + t.direction;
}

function PA_tradeQty_(t) {
  return t.effectiveQty !== undefined ? t.effectiveQty : t.qty;
}

/**
 * 將交易套用到 lots（每個契約月份一組平均成本；股票只有一組）。回傳 { realized, closeQty }。
 * 與 episode 切分、MAE/MFE 日路徑、NAV 共用，確保三者算法一致。
 */
function PA_applyTradeToLots_(lots, t) {
  var q = PA_tradeQty_(t);
  var cm = t.contractMonth || '';
  var lot = lots[cm] || (lots[cm] = { qty: 0, cost: 0 });
  var sign = t.direction === 'long' ? 1 : -1;
  if (t.isOpen) {
    lot.cost = (lot.cost * lot.qty + t.price * q) / (lot.qty + q);
    lot.qty += q;
    return { realized: 0, closeQty: 0, openQty: q };
  }
  var closeQty = Math.min(q, lot.qty);
  var realized = (t.price - lot.cost) * closeQty * t.pointValue * sign;
  lot.qty -= closeQty;
  if (lot.qty <= 1e-9) { lot.qty = 0; lot.cost = 0; }
  return { realized: realized, closeQty: closeQty, requested: q, openQty: 0 };
}

function PA_lotsQty_(lots) {
  return Object.keys(lots).reduce(function (s, k) { return s + lots[k].qty; }, 0);
}

function PA_cloneLots_(lots) {
  var out = {};
  Object.keys(lots).forEach(function (k) { out[k] = { qty: lots[k].qty, cost: lots[k].cost }; });
  return out;
}

function PA_buildDividendLookup_(dividends) {
  var by = {};
  dividends.forEach(function (d) {
    if (!by[d.symbol]) by[d.symbol] = [];
    by[d.symbol].push(d);
  });
  return by;
}

function PA_dividendSum_(list, fromKey, toKey) {
  if (!list) return 0;
  return list.reduce(function (s, d) { return d.date >= fromKey && d.date <= toKey ? s + d.amount : s; }, 0);
}

/**
 * trades: 已正規化（股票 + 期貨），rollovers: PA_detectRollovers_ 結果。
 * ctx: { dividends, settings, log, asOf }
 */
function PA_buildEpisodes_(trades, rollovers, ctx) {
  var settings = ctx.settings;
  var log = ctx.log;
  var divLookup = PA_buildDividendLookup_(ctx.dividends || []);
  var groups = (rollovers && rollovers.groups) || {};
  var grouped = PA_groupBy_(PA_sortTrades_(trades.filter(function (t) { return !t.excluded; }).slice()), PA_episodeKey_);
  var episodes = [];

  grouped.keys.forEach(function (key) {
    var list = grouped.map[key];
    var ep = null;
    var lots = {};
    var div = null;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      var pos = PA_lotsQty_(lots);
      if (!t.isOpen && (!ep || pos <= 1e-9)) {
        t.quality.push('No position to close');
        log.push({ level: 'WARN', message: t.source + ' 第 ' + t.row + ' 列沒有可平倉的部位，已略過', detail: t.date + ' ' + t.symbol });
        continue;
      }
      if (!ep) {
        ep = PA_newEpisode_(t);
        lots = {};
        div = { firstBuy: t.date, allocated: 0 };
      }
      ep.trades.push(t);
      ep.fees += t.fee;
      ep.taxes += t.tax;
      if (!t.isOpen && t.assetClass === 'Stock') {
        var grace = PA_addDays_(t.date, settings.dividendGraceDays);
        var total = PA_dividendSum_(divLookup[t.symbol], div.firstBuy, grace);
        var unallocated = Math.max(0, total - div.allocated);
        var period = t.qty >= pos ? unallocated : Math.round(unallocated * (t.qty / pos));
        ep.dividends += period;
        div.allocated += period;
      }
      var res = PA_applyTradeToLots_(lots, t);
      if (!t.isOpen && res.closeQty < res.requested - 1e-9) {
        t.quality.push('Close exceeds contract position');
        log.push({ level: 'WARN', message: t.source + ' 第 ' + t.row + ' 列平倉 ' + res.requested + ' 大於該月份未平倉 ' + res.closeQty + '，以後者計算', detail: t.date });
      }
      ep.realizedPnl += res.realized;
      if (!t.isRolloverLeg) {
        if (t.isOpen) ep.entries.push({ date: t.date, qty: res.openQty, price: t.price, contractMonth: t.contractMonth, uid: t.uid });
        else if (res.closeQty > 0) ep.exits.push({ date: t.date, qty: res.closeQty, price: t.price, contractMonth: t.contractMonth, uid: t.uid });
      }
      var newPos = PA_lotsQty_(lots);
      ep.maxPosition = Math.max(ep.maxPosition, newPos);
      var exposure = Object.keys(lots).reduce(function (s, k) { return s + lots[k].qty * lots[k].cost * t.pointValue; }, 0);
      ep.maxExposure = Math.max(ep.maxExposure, exposure);
      if (newPos <= 1e-9) {
        if (t.isRolloverLeg && PA_hasLaterRolloverOpen_(list, i, t.rolloverGroupId)) continue;
        PA_finalizeEpisode_(ep, 'Closed', groups, {}, divLookup, div, ctx);
        episodes.push(ep);
        ep = null;
      }
    }
    if (ep) {
      PA_finalizeEpisode_(ep, 'Open', groups, lots, divLookup, div, ctx);
      episodes.push(ep);
    }
  });

  PA_assignEpisodeIds_(episodes);
  return episodes;
}

function PA_hasLaterRolloverOpen_(list, index, gid) {
  for (var j = index + 1; j < list.length; j++) {
    if (list[j].rolloverGroupId === gid && list[j].isOpen) return true;
  }
  return false;
}

function PA_newEpisode_(t) {
  return {
    id: '',
    assetClass: t.assetClass,
    assetType: t.assetType,
    symbol: t.symbol,
    name: t.name || '',
    direction: t.direction,
    status: '',
    trades: [],
    entries: [],
    exits: [],
    rollovers: [],
    contracts: [],
    pointValue: t.pointValue,
    maxPosition: 0,
    maxExposure: 0,
    realizedPnl: 0,
    fees: 0,
    taxes: 0,
    dividends: 0,
    quality: []
  };
}

function PA_finalizeEpisode_(ep, status, groups, lots, divLookup, div, ctx) {
  ep.status = status;
  ep.openLots = PA_cloneLots_(lots);
  ep.openQty = PA_lotsQty_(lots);
  var first = ep.trades[0];
  var last = ep.trades[ep.trades.length - 1];
  ep.startDate = first.date;
  ep.endDate = status === 'Closed' ? last.date : '';
  ep.firstEntryDate = ep.entries.length ? ep.entries[0].date : first.date;
  ep.lastExitDate = ep.exits.length ? ep.exits[ep.exits.length - 1].date : '';
  if (status === 'Closed' && !ep.lastExitDate) ep.lastExitDate = last.date;
  if (!ep.name) {
    for (var n = 0; n < ep.trades.length; n++) if (ep.trades[n].name) { ep.name = ep.trades[n].name; break; }
  }

  var seenGroups = {};
  ep.trades.forEach(function (t) {
    if (t.contractMonth && ep.contracts.indexOf(t.contractMonth) < 0) ep.contracts.push(t.contractMonth);
    if (t.isRolloverLeg && !seenGroups[t.rolloverGroupId] && groups[t.rolloverGroupId]) {
      seenGroups[t.rolloverGroupId] = true;
      var g = groups[t.rolloverGroupId];
      ep.rollovers.push({ id: g.id, date: g.date, fromMonth: g.fromMonth, toMonth: g.toMonth, qty: g.qty, closeAvg: g.closeAvg, openAvg: g.openAvg, spread: g.spread, reason: g.reason });
    }
    t.quality.forEach(function (q) { if (q === 'Possible Rollover' && ep.quality.indexOf(q) < 0) ep.quality.push(q); });
  });
  ep.rollovers.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });

  var adjOf = function (cm) { return PA_rolloverAdjustment_(ep, cm); };
  var wavg = function (arr) {
    var q = arr.reduce(function (s, x) { return s + x.qty; }, 0);
    if (!(q > 0)) return null;
    return arr.reduce(function (s, x) { return s + x.qty * (x.price + adjOf(x.contractMonth)); }, 0) / q;
  };
  ep.avgEntryPrice = wavg(ep.entries);
  ep.avgExitPrice = wavg(ep.exits);
  ep.entryQty = ep.entries.reduce(function (s, x) { return s + x.qty; }, 0);
  ep.exitQty = ep.exits.reduce(function (s, x) { return s + x.qty; }, 0);
  ep.totalQtyTraded = ep.entryQty + ep.exitQty;

  if (status === 'Open' && ep.assetClass === 'Stock' && div) {
    var asOf = ctx.asOf || '9999-12-31';
    var received = PA_dividendSum_(divLookup[ep.symbol], div.firstBuy, asOf);
    ep.dividends += Math.max(0, received - div.allocated);
  }
  ep.netPnl = ep.realizedPnl - ep.fees - ep.taxes + ep.dividends;
}

/** 回推連續價格：某契約月份的價格要加上「之後所有轉倉價差」。最後持有的月份調整為 0。 */
function PA_rolloverAdjustment_(ep, contractMonth) {
  if (!contractMonth || !ep.rollovers.length) return 0;
  return ep.rollovers.reduce(function (s, r) { return r.fromMonth >= contractMonth ? s + r.spread : s; }, 0);
}

function PA_assignEpisodeIds_(episodes) {
  var used = {};
  episodes.slice().sort(function (a, b) {
    return a.firstEntryDate < b.firstEntryDate ? -1 : a.firstEntryDate > b.firstEntryDate ? 1 : 0;
  }).forEach(function (ep) {
    var base = ep.assetClass === 'Futures'
      ? 'F-' + ep.symbol + '-' + (ep.direction === 'long' ? 'L' : 'S') + '-' + ep.firstEntryDate.replace(/-/g, '')
      : 'S-' + ep.symbol + '-' + ep.firstEntryDate.replace(/-/g, '');
    used[base] = (used[base] || 0) + 1;
    ep.id = used[base] > 1 ? base + '-' + used[base] : base;
  });
  return episodes;
}


/**
 * MAE / MFE / MFE Capture / Entry & Exit Efficiency / Post-exit（需求 九 ~ 十四）。
 * 全部是 Daily OHLC 近似：Data Precision = Daily，MAE/MFE Precision = Approximate，不假裝 intraday。
 *
 * - 點數（Points）：依需求公式，以 Average Entry 對 Episode High/Low。
 * - 金額（Amount）：position-aware 日路徑。逐日以「當日 Low/High × 當時部位」估算 episode 累積損益
 *   （已實現 + 未實現），MAE = 路徑最低點的負值，MFE = 路徑最高點。交易日同時評估交易前、交易後部位
 *   （無成交時間，當日極值可能發生在進場前或出場後 → Approximate）。
 * - 期貨轉倉：每個契約月份的部位用自己的 OHLC；Episode High/Low 用回推連續價（PA_rolloverAdjustment_）。
 */

function PA_seriesKey_(assetClass, symbol, contractMonth) {
  return assetClass === 'Futures' ? symbol + '|' + contractMonth : symbol;
}

/** bars: MarketData_Daily 標準物件 → 價格簿 */
function PA_buildPriceBook_(bars) {
  var series = {};
  bars.forEach(function (b) {
    if (!b || !b.date || !b.symbol) return;
    var key = PA_seriesKey_(b.assetType === 'Futures' ? 'Futures' : 'Stock', b.symbol, b.contractMonth);
    if (!series[key]) series[key] = { byDate: {}, dates: [] };
    series[key].byDate[b.date] = b;
  });
  Object.keys(series).forEach(function (k) {
    series[k].dates = Object.keys(series[k].byDate).sort();
  });
  var cal = series[PA_BENCHMARK.INDEX] ? series[PA_BENCHMARK.INDEX].dates.slice() : [];
  return { series: series, calendar: cal };
}

function PA_bar_(book, key, date) {
  var s = book.series[key];
  return s ? s.byDate[date] || null : null;
}

function PA_validBar_(b) {
  return b && PA_isFiniteNum_(b.high) && PA_isFiniteNum_(b.low) && b.high > 0 && b.low > 0 && b.high >= b.low;
}

function PA_lastBarOnOrBefore_(book, key, date) {
  var s = book.series[key];
  if (!s) return null;
  for (var i = s.dates.length - 1; i >= 0; i--) {
    if (s.dates[i] <= date) {
      var b = s.byDate[s.dates[i]];
      if (b && PA_isFiniteNum_(b.close) && b.close > 0) return b;
    }
  }
  return null;
}

/** [from, to] 之間的交易日：TAIEX 日曆 ∪ 該 episode 相關序列的日期。 */
function PA_windowDays_(book, keys, from, to) {
  var set = {};
  book.calendar.forEach(function (d) { if (d >= from && d <= to) set[d] = true; });
  keys.forEach(function (k) {
    var s = book.series[k];
    if (!s) return;
    s.dates.forEach(function (d) { if (d >= from && d <= to) set[d] = true; });
  });
  return Object.keys(set).sort();
}

function PA_episodeSeriesKeys_(ep) {
  if (ep.assetClass === 'Futures') {
    return ep.contracts.map(function (cm) { return PA_seriesKey_('Futures', ep.symbol, cm); });
  }
  return [ep.symbol];
}

function PA_dominantContract_(lots) {
  var best = null;
  Object.keys(lots).forEach(function (cm) {
    if (lots[cm].qty > 1e-9 && (best === null || lots[cm].qty > lots[best].qty || (lots[cm].qty === lots[best].qty && cm > best))) best = cm;
  });
  return best;
}

/**
 * 交易所屬的交易日（日K）：
 * - 交易日期不是交易日（例：週五夜盤跨到週六凌晨、或假日）→ 下一個交易日（與 TAIFEX 歸屬一致）
 * - 期貨若有 Trade Time 且 ≥ 15:00（夜盤）→ 下一個交易日
 */
function PA_tradingDayOf_(t, days) {
  var i = 0;
  while (i < days.length && days[i] < t.date) i++;
  if (i < days.length && days[i] === t.date && t.assetClass === 'Futures') {
    var m = String(t.time || '').match(/(\d{1,2}):(\d{2})/);
    if (m && Number(m[1]) >= 15 && i + 1 < days.length) i++;
  }
  if (i >= days.length) return days.length ? days[days.length - 1] : t.date;
  return days[i];
}

/** 計算單一 episode 的所有 excursion 指標。回傳 metrics 物件（不修改 ep）。 */
function PA_computeEpisodeMetrics_(ep, book, asOf, settings) {
  var sign = ep.direction === 'long' ? 1 : -1;
  var isOpen = ep.status === 'Open';
  var start = ep.firstEntryDate;
  var end = isOpen ? asOf : (ep.lastExitDate || ep.endDate);
  var keys = PA_episodeSeriesKeys_(ep);
  var days = PA_windowDays_(book, keys, start, end);
  var byDate = PA_groupBy_(ep.trades, function (t) { return PA_tradingDayOf_(t, days); }).map;
  var keyOf = function (cm) { return PA_seriesKey_(ep.assetClass, ep.symbol, cm); };
  var pv = ep.pointValue;

  var lots = {};
  var realized = 0;
  var minAdv = 0;
  var maxFav = 0;
  var hi = -Infinity;
  var lo = Infinity;
  var missing = [];
  var used = 0;
  var sources = {};

  days.forEach(function (d) {
    var pre = PA_cloneLots_(lots);
    var realizedPre = realized;
    var dayTrades = byDate[d] || [];
    // 當日只套用進場（尚未出場）的部位：涵蓋當日進出與當日加碼後出場的情況
    var mid = PA_cloneLots_(lots);
    dayTrades.forEach(function (t) { if (t.isOpen) PA_applyTradeToLots_(mid, t); });
    dayTrades.forEach(function (t) { realized += PA_applyTradeToLots_(lots, t).realized; });
    var dayMissing = false;
    var states = [[pre, realizedPre], [lots, realized]];
    if (dayTrades.length) states.push([mid, realizedPre]);
    states.forEach(function (state) {
      var L = state[0];
      var cms = Object.keys(L).filter(function (cm) { return L[cm].qty > 1e-9; });
      if (!cms.length) return;
      var adv = state[1];
      var fav = state[1];
      for (var i = 0; i < cms.length; i++) {
        var b = PA_bar_(book, keyOf(cms[i]), d);
        if (!PA_validBar_(b)) { dayMissing = true; return; }
        var advPx = sign > 0 ? b.low : b.high;
        var favPx = sign > 0 ? b.high : b.low;
        adv += (advPx - L[cms[i]].cost) * L[cms[i]].qty * pv * sign;
        fav += (favPx - L[cms[i]].cost) * L[cms[i]].qty * pv * sign;
      }
      minAdv = Math.min(minAdv, adv);
      maxFav = Math.max(maxFav, fav);
    });
    var cmDay = PA_dominantContract_(lots);
    if (cmDay === null) cmDay = PA_dominantContract_(pre);
    if (cmDay === null) cmDay = PA_dominantContract_(mid);
    if (cmDay !== null) {
      var bar = PA_bar_(book, keyOf(cmDay), d);
      if (PA_validBar_(bar)) {
        var adj = PA_rolloverAdjustment_(ep, cmDay);
        hi = Math.max(hi, bar.high + adj);
        lo = Math.min(lo, bar.low + adj);
        used++;
        if (bar.source) sources[bar.source] = true;
      } else {
        dayMissing = true;
      }
    }
    if (dayMissing) missing.push(d);
  });

  var m = {
    tradingDays: days.length,
    missingDays: missing.length,
    episodeHigh: null, episodeLow: null,
    maePoints: null, maePct: null, maeAmount: null,
    mfePoints: null, mfePct: null, mfeAmount: null,
    capture: null, captureNote: 'Data Missing',
    entryEfficiency: null, exitEfficiency: null,
    unrealizedPnl: 0,
    lastPrice: null, lastPriceDate: '',
    post: {},
    dataPrecision: 'Daily',
    maeMfePrecision: 'N/A',
    confidence: 'Data Missing',
    dataQuality: [],
    source: Object.keys(sources).join(', ')
  };

  if (isOpen) {
    var unreal = 0;
    var priced = true;
    Object.keys(ep.openLots).forEach(function (cm) {
      var L = ep.openLots[cm];
      if (!(L.qty > 0)) return;
      var b = PA_lastBarOnOrBefore_(book, keyOf(cm), asOf);
      if (!b) { priced = false; return; }
      var px = ep.assetClass === 'Futures' && b.settlement > 0 ? b.settlement : b.close;
      unreal += (px - L.cost) * L.qty * pv * sign;
      if (!m.lastPriceDate || b.date > m.lastPriceDate) { m.lastPriceDate = b.date; m.lastPrice = px; }
    });
    m.unrealizedPnl = priced ? unreal : null;
    if (!priced) m.dataQuality.push('No current price');
  }

  if (!used) {
    m.dataQuality.push('Data Missing');
    m.post = PA_emptyPost_(settings, 'Data Missing');
    return m;
  }

  m.episodeHigh = hi;
  m.episodeLow = lo;
  m.maeAmount = Math.max(0, -minAdv);
  m.mfeAmount = Math.max(0, maxFav);
  var avgEntry = ep.avgEntryPrice;
  if (PA_isFiniteNum_(avgEntry) && avgEntry > 0) {
    m.maePoints = sign > 0 ? Math.max(0, avgEntry - lo) : Math.max(0, hi - avgEntry);
    m.mfePoints = sign > 0 ? Math.max(0, hi - avgEntry) : Math.max(0, avgEntry - lo);
    m.maePct = m.maePoints / avgEntry;
    m.mfePct = m.mfePoints / avgEntry;
  }
  m.maeMfePrecision = 'Approximate';

  var exitPx = ep.avgExitPrice;
  if (isOpen) {
    var lastCm = ep.contracts.length ? ep.contracts[ep.contracts.length - 1] : '';
    var lb = PA_lastBarOnOrBefore_(book, keyOf(lastCm), asOf);
    if (lb && ep.openQty > 0) {
      var exitValue = ep.exits.reduce(function (s, x) { return s + x.qty * (x.price + PA_rolloverAdjustment_(ep, x.contractMonth)); }, 0);
      exitPx = (exitValue + ep.openQty * lb.close) / (ep.exitQty + ep.openQty);
    }
  }
  var dataOk = missing.length < days.length;
  var cap = PA_captureRate_(sign, avgEntry, exitPx, m.mfePoints, settings, isOpen, dataOk);
  m.capture = cap.value;
  m.captureNote = cap.note;

  var range = hi - lo;
  if (range > 0 && PA_isFiniteNum_(avgEntry)) {
    m.entryEfficiency = PA_clamp_(sign > 0 ? (avgEntry - lo) / range : (hi - avgEntry) / range, 0, 1);
    if (!isOpen && PA_isFiniteNum_(ep.avgExitPrice)) {
      m.exitEfficiency = PA_clamp_(sign > 0 ? (hi - ep.avgExitPrice) / range : (ep.avgExitPrice - lo) / range, 0, 1);
    }
  } else {
    m.dataQuality.push('High = Low');
  }

  m.post = isOpen ? PA_emptyPost_(settings, 'Open') : PA_postExitMetrics_(ep, book, settings);

  var sameDay = ep.startDate === (ep.endDate || '') && !isOpen;
  if (sameDay) m.dataQuality.push('Same-day');
  if (missing.length) m.dataQuality.push('Partial Data Missing (' + missing.length + '/' + days.length + ')');
  if (sameDay || missing.length || days.length <= 2) m.confidence = 'Low Confidence';
  else m.confidence = 'Medium Confidence';
  if (isOpen) m.dataQuality.push('Open (as of ' + asOf + ')');
  return m;
}

/**
 * MFE Capture Rate（需求 十一；設計說明見 docs/existing-system-analysis.md 8.4）。
 * Realized Favorable Move = 方向 × (Avg Exit − Avg Entry)，Capture = Move / MFE Points。
 * - 資料不足 → N/A（Data Missing）
 * - MFE = 0 → N/A（No Favorable Move）
 * - MFE < 進場價 × MFE Min Ratio → N/A（MFE Too Small，避免極小分母放大）
 * - 曾有浮盈但虧損出場 → 保留負值
 * - 日K 近似造成 > 100% → 截斷為 100%（Clipped）
 */
function PA_captureRate_(sign, avgEntry, exitPx, mfePoints, settings, isOpen, dataOk) {
  if (!dataOk || !PA_isFiniteNum_(avgEntry) || !PA_isFiniteNum_(exitPx)) return { value: null, note: 'Data Missing' };
  if (!(mfePoints > 0)) return { value: null, note: 'No Favorable Move' };
  if (mfePoints < avgEntry * settings.mfeMinRatio) return { value: null, note: 'MFE Too Small' };
  var v = sign * (exitPx - avgEntry) / mfePoints;
  var notes = [];
  if (isOpen) notes.push('Open (Provisional)');
  if (v > 1) { v = 1; notes.push('Clipped'); }
  if (v < 0) notes.push('Negative: 曾有浮盈但以虧損出場');
  return { value: v, note: notes.length ? notes.join('; ') : 'OK' };
}

function PA_emptyPost_(settings, note) {
  var post = { note: note };
  settings.postExitDays.forEach(function (n) { post['close' + n] = null; post['fav' + n] = null; });
  return post;
}

/**
 * Post-exit N 日（以交易日計，不含出場日）：
 * Close Return N = 方向 × (Close(N) / Avg Exit − 1)；Max Favorable N = 期間最有利的 High（空單 Low）。
 * 期貨原月份到期後接續下一個有行情的較遠月份，以日報酬串接避免月份價差跳動。
 */
function PA_postExitMetrics_(ep, book, settings) {
  var sign = ep.direction === 'long' ? 1 : -1;
  var post = PA_emptyPost_(settings, 'OK');
  var exitDate = ep.lastExitDate;
  var lastExits = ep.exits.filter(function (x) { return x.date === exitDate; });
  if (!lastExits.length) { post.note = 'No exit'; return post; }
  var q = lastExits.reduce(function (s, x) { return s + x.qty; }, 0);
  var ref = lastExits.reduce(function (s, x) { return s + x.qty * x.price; }, 0) / q;
  var cm = lastExits[lastExits.length - 1].contractMonth || '';
  var maxN = Math.max.apply(null, settings.postExitDays);

  var keyOf = function (c) { return PA_seriesKey_(ep.assetClass, ep.symbol, c); };
  var candidateKeys = [keyOf(cm)];
  if (ep.assetClass === 'Futures') {
    Object.keys(book.series).forEach(function (k) {
      var parts = k.split('|');
      if (parts.length === 2 && parts[0] === ep.symbol && parts[1] > cm) candidateKeys.push(k);
    });
  }
  var future = PA_windowDays_(book, candidateKeys, PA_addDays_(exitDate, 1), '9999-12-31').slice(0, maxN);
  var key = keyOf(cm);
  var prevClose = ref;
  var prevDate = exitDate;
  var factor = 1;
  var maxHigh = -Infinity;
  var minLow = Infinity;
  var results = [];
  for (var k = 0; k < future.length; k++) {
    var d = future[k];
    var bar = PA_bar_(book, key, d);
    if (!PA_validBar_(bar) && ep.assetClass === 'Futures') {
      var next = candidateKeys.filter(function (ck) { return ck > key; }).sort();
      for (var j = 0; j < next.length; j++) {
        var b2 = PA_bar_(book, next[j], d);
        var p2 = PA_bar_(book, next[j], prevDate);
        if (PA_validBar_(b2) && p2 && p2.close > 0) {
          key = next[j];
          prevClose = p2.close;
          bar = b2;
          break;
        }
      }
    }
    if (!PA_validBar_(bar) || !(bar.close > 0)) break;
    maxHigh = Math.max(maxHigh, factor * bar.high / prevClose);
    minLow = Math.min(minLow, factor * bar.low / prevClose);
    factor = factor * bar.close / prevClose;
    results.push({
      close: sign > 0 ? factor - 1 : 1 - factor,
      fav: sign > 0 ? maxHigh - 1 : 1 - minLow
    });
    prevClose = bar.close;
    prevDate = d;
  }
  settings.postExitDays.forEach(function (n) {
    if (results[n - 1]) {
      post['close' + n] = results[n - 1].close;
      post['fav' + n] = results[n - 1].fav;
    }
  });
  if (results.length < maxN) post.note = 'Pending / Data Missing (' + results.length + '/' + maxN + ' days)';
  return post;
}

/** episode + metrics → TradeEpisodes 一列（物件，key = 表頭）。 */
function PA_episodeToRecord_(ep, m, settings) {
  var r = {};
  var dir = ep.direction === 'long' ? 'Long' : 'Short';
  var holdEnd = ep.status === 'Closed' ? (ep.lastExitDate || ep.endDate) : settings.asOf;
  var unreal = ep.status === 'Open' ? m.unrealizedPnl : 0;
  r['Episode ID'] = ep.id;
  r['Asset Type'] = ep.assetType;
  r['Symbol'] = ep.symbol;
  r['Name'] = ep.name;
  r['Direction'] = dir;
  r['Status'] = ep.status;
  r['Contracts'] = ep.contracts.join(' → ');
  r['Rollover Count'] = ep.rollovers.length;
  r['Rollover Group IDs'] = ep.rollovers.map(function (x) { return x.id; }).join(', ');
  r['Start Date'] = ep.startDate;
  r['End Date'] = ep.endDate;
  r['First Entry Date'] = ep.firstEntryDate;
  r['Last Exit Date'] = ep.lastExitDate;
  r['Holding Days'] = holdEnd ? PA_daysBetween_(ep.firstEntryDate, holdEnd) : '';
  r['Trading Days'] = m.tradingDays;
  r['Entries'] = ep.entries.length;
  r['Exits'] = ep.exits.length;
  r['Max Position Size'] = ep.maxPosition;
  r['Total Quantity Traded'] = ep.totalQtyTraded;
  r['Average Entry Price'] = PA_round_(ep.avgEntryPrice, 4);
  r['Average Exit Price'] = PA_round_(ep.avgExitPrice, 4);
  r['Point Value'] = ep.pointValue;
  r['Realized P&L'] = PA_round_(ep.realizedPnl, 2);
  r['Fees'] = ep.fees;
  r['Taxes'] = ep.taxes;
  r['Dividends'] = ep.dividends;
  r['Net P&L'] = PA_round_(ep.netPnl, 2);
  r['Unrealized P&L'] = PA_round_(unreal, 2);
  r['Return %'] = PA_safeDiv_(ep.netPnl + (PA_isFiniteNum_(unreal) ? unreal : 0), ep.maxExposure);
  r['Episode High'] = m.episodeHigh;
  r['Episode Low'] = m.episodeLow;
  r['MAE Points'] = PA_round_(m.maePoints, 4);
  r['MAE %'] = m.maePct;
  r['MAE Amount'] = PA_round_(m.maeAmount, 2);
  r['MFE Points'] = PA_round_(m.mfePoints, 4);
  r['MFE %'] = m.mfePct;
  r['MFE Amount'] = PA_round_(m.mfeAmount, 2);
  r['MAE/MFE Method'] = 'Points: Avg Entry vs Episode H/L; Amount: position-aware daily path';
  r['MFE Capture Rate'] = m.capture;
  r['Capture Note'] = m.captureNote;
  r['Entry Efficiency'] = m.entryEfficiency;
  r['Exit Efficiency'] = m.exitEfficiency;
  [1, 3, 5, 10].forEach(function (n) {
    r['Post ' + n + 'D Close Return'] = m.post['close' + n];
    r['Post ' + n + 'D Max Favorable'] = m.post['fav' + n];
  });
  r['Data Precision'] = m.dataPrecision;
  r['MAE/MFE Precision'] = m.maeMfePrecision;
  r['Confidence'] = m.confidence;
  var dq = ep.quality.concat(m.dataQuality);
  if (m.post && m.post.note && m.post.note !== 'OK' && m.post.note !== 'Open') dq.push('Post-exit: ' + m.post.note);
  r['Data Quality'] = dq.length ? dq.join('; ') : 'OK';
  r['Source'] = m.source;
  return r;
}


/**
 * 選單、排程與主要工作（Apps Script 服務層）。
 *
 * 公開函式（選單 / 觸發器呼叫，名稱不能以 _ 結尾）：
 *   PA_init, PA_rebuildAnalytics, PA_dailyUpdate, PA_backfillMarketData, PA_backfillContinue,
 *   PA_syncLegacyCashflows, PA_installTriggers, PA_removeTriggers, PA_onEditInstallable, PA_dirtyCheck
 *
 * 所有會寫入的工作都用 LockService 互斥，避免每日更新與編輯觸發同時重算。
 */

var PA_PROP = { DIRTY: 'PA_DIRTY_AT', LAST_REBUILD: 'PA_LAST_REBUILD' };
var PA_WATCHED_SHEETS = ['交易紀錄', '期貨交易紀錄', '股利紀錄', 'Cashflows', 'TradeEpisodes', 'Config'];
var PA_DIRTY_DEBOUNCE_MS = 2 * 60 * 1000;

function PA_addMenu_(ui) {
  ui.createMenu('投資分析')
    .addItem('重新計算分析（不抓資料）', 'PA_rebuildAnalytics')
    .addItem('更新市場資料並重新計算', 'PA_dailyUpdate')
    .addSeparator()
    .addItem('補抓歷史市場資料（首次使用）', 'PA_backfillMarketData')
    .addItem('同步舊入出金帳到 Cashflows', 'PA_syncLegacyCashflows')
    .addSeparator()
    .addItem('初始化 / 修復分頁', 'PA_init')
    .addItem('安裝自動排程', 'PA_installTriggers')
    .addItem('移除自動排程', 'PA_removeTriggers')
    .addToUi();
}

function PA_withLock_(job, fn, waitMs) {
  var lock = LockService.getDocumentLock() || LockService.getScriptLock();
  if (!lock.tryLock(waitMs === undefined ? 30000 : waitMs)) {
    PA_logLater_(job, 'WARN', '另一個工作執行中，本次略過', '');
    PA_flushLog_();
    PA_toast_('另一個更新工作執行中，請稍後再試。');
    return null;
  }
  var t0 = Date.now();
  try {
    var out = fn();
    PA_logLater_(job, 'INFO', '完成（' + Math.round((Date.now() - t0) / 1000) + ' 秒）', '');
    return out;
  } catch (e) {
    PA_logLater_(job, 'ERROR', e.message, e.stack);
    PA_toast_('執行失敗：' + e.message + '（詳見 System_Log）');
    return null;
  } finally {
    try { PA_flushLog_(); } catch (e2) { console.error(e2); }
    lock.releaseLock();
  }
}

/* ---------------- 初始化 ---------------- */

function PA_init() {
  PA_withLock_('Init', function () {
    PA_ensureConfig_();
    PA_ensureSheet_(PA_SHEET.CASHFLOWS, PA_HEADERS.cashflows);
    PA_ensureSheet_(PA_SHEET.MARKET, PA_HEADERS.market);
    PA_ensureSheet_(PA_SHEET.POSITIONS, PA_HEADERS.positions);
    PA_ensureSheet_(PA_SHEET.EPISODES, PA_HEADERS.episodes);
    PA_ensureSheet_(PA_SHEET.NAV, PA_HEADERS.nav);
    PA_ensureSheet_(PA_SHEET.ANALYTICS, null);
    PA_ensureSheet_(PA_SHEET.DASHBOARD, null);
    PA_ensureSheet_(PA_SHEET.LOG, PA_HEADERS.log);
    PA_ensureSheet_(PA_SHEET.TAGS, PA_HEADERS.tags);
    var added = PA_syncLegacyCashflows_();
    PA_applyValidations_();
    PA_logLater_('Init', 'INFO', '初始化完成 v' + PA_VERSION + '；Cashflows 由舊入出金帳新增 ' + added + ' 列', '');
    PA_toast_('初始化完成。下一步：「補抓歷史市場資料（首次使用）」。');
  });
}

/** 舊入出金帳（已實現損益!Q:Z）→ Cashflows。依 Source Key 去重，可重複執行；舊帳不修改。 */
function PA_syncLegacyCashflows_() {
  var settings = PA_loadSettings_({});
  var tz = PA_tz_();
  var ledger = PA_readLegacyLedger_(PA_readValues_(PA_LEGACY_SHEET.REALIZED), settings);
  var seed = PA_seedCashflowsFromLegacy_(ledger, tz, '期貨');
  PA_ensureSheet_(PA_SHEET.CASHFLOWS, PA_HEADERS.cashflows);
  var fresh = PA_newSeedRows_(seed, PA_readTable_(PA_SHEET.CASHFLOWS));
  PA_appendObjects_(PA_SHEET.CASHFLOWS, PA_HEADERS.cashflows, fresh);
  return fresh.length;
}

function PA_syncLegacyCashflows() {
  PA_withLock_('SyncCashflows', function () {
    var n = PA_syncLegacyCashflows_();
    PA_applyValidations_();
    PA_logLater_('SyncCashflows', 'INFO', 'Cashflows 新增 ' + n + ' 列（已存在的 Source Key 不重複加入）', '');
    PA_toast_('Cashflows 新增 ' + n + ' 列。');
    if (n > 0) PA_markDirty_();
  });
}

/* ---------------- 重算 ---------------- */

function PA_rebuildAnalytics() {
  PA_withLock_('Rebuild', function () { PA_rebuild_(); });
}

/** 讀取 → 計算 → 一次寫入所有輸出分頁。 */
function PA_rebuild_() {
  var settings = PA_loadSettings_({ asOf: PA_todayKey_() });
  var raw = PA_readRaw_(settings);
  var result = PA_runPipeline_(raw, settings);
  PA_logEntries_('Rebuild', result.log);

  PA_writeTable_(PA_SHEET.POSITIONS, PA_HEADERS.positions, result.positions, {
    'As Of': 'date', 'Price Date': 'date', 'Quantity': 'num', 'Average Cost': 'price', 'Current Price': 'price',
    'Market Value': 'money', 'Unrealized P&L': 'money', 'Contract Month': 'int'
  });
  var epSheet = PA_writeTable_(PA_SHEET.EPISODES, PA_HEADERS.episodes, result.episodeRecords, PA_episodeColumnFormats_());
  PA_writeTags_(result.episodeRecords, raw.existingTags, result.asOf);
  PA_writeTable_(PA_SHEET.NAV, PA_HEADERS.nav, result.nav.rows, PA_navColumnFormats_());
  PA_writeAnalytics_(result.analytics);
  PA_writeDashboard_(result.analytics, result.nav.rows, result);
  PA_applyValidations_();
  if (epSheet.getFrozenColumns() < 3) epSheet.setFrozenColumns(3);

  var props = PropertiesService.getDocumentProperties();
  props.deleteProperty(PA_PROP.DIRTY);
  props.setProperty(PA_PROP.LAST_REBUILD, PA_nowText_());
  PA_logLater_('Rebuild', 'INFO', 'Episodes ' + result.episodeRecords.length + '、NAV ' + result.nav.rows.length + ' 日、持倉 ' + result.positions.length + ' 筆', '');
  PA_toast_('分析已更新（Episodes ' + result.episodeRecords.length + '、NAV ' + result.nav.rows.length + ' 日）。');
  return result;
}

function PA_episodeColumnFormats_() {
  var f = {};
  ['Start Date', 'End Date', 'First Entry Date', 'Last Exit Date'].forEach(function (h) { f[h] = 'date'; });
  ['Average Entry Price', 'Average Exit Price', 'Episode High', 'Episode Low', 'MAE Points', 'MFE Points'].forEach(function (h) { f[h] = 'price'; });
  ['Realized P&L', 'Fees', 'Taxes', 'Dividends', 'Net P&L', 'Unrealized P&L', 'MAE Amount', 'MFE Amount'].forEach(function (h) { f[h] = 'money'; });
  ['Return %', 'MAE %', 'MFE %', 'MFE Capture Rate', 'Entry Efficiency', 'Exit Efficiency',
    'Post 1D Close Return', 'Post 3D Close Return', 'Post 5D Close Return', 'Post 10D Close Return',
    'Post 1D Max Favorable', 'Post 3D Max Favorable', 'Post 5D Max Favorable', 'Post 10D Max Favorable'].forEach(function (h) { f[h] = 'pct'; });
  return f;
}

function PA_navColumnFormats_() {
  var f = { 'Date': 'date', 'TWR Index': '0.0000' };
  ['Cash', 'Stock Market Value', 'Futures Unrealized P&L', 'Futures Margin Balance', 'Total Portfolio NAV', 'External Cash Flow', 'Internal Transfer', 'Daily P&L'].forEach(function (h) { f[h] = 'money'; });
  ['Daily Return', 'Weekly Return', 'Monthly Return', 'Cumulative Return', '0050 Daily Return', '0050 Cumulative Return', 'TAIEX Daily Return', 'TAIEX Cumulative Return', 'Drawdown'].forEach(function (h) { f[h] = 'pct'; });
  return f;
}

/* ---------------- 每日更新 ---------------- */

/**
 * 每日排程：（可選）既有更新 → 市場資料 → 重算。
 * 由時間觸發器呼叫時 e 有值，才執行既有更新；從選單執行時不跑（既有函式會跳出對話框等待按確定）。
 */
function PA_dailyUpdate(e) {
  var started = Date.now();
  var settings = PA_loadSettings_({ asOf: PA_todayKey_() });
  var weekday = PA_weekday_(settings.asOf);
  if (e && (weekday === 0 || weekday === 6)) return;
  if (e && settings.refreshLegacy) PA_refreshLegacySheets_();
  PA_withLock_('DailyUpdate', function () {
    var budget = Math.max(60 * 1000, 4 * 60 * 1000 - (Date.now() - started));
    var summary = PA_updateMarketData_(settings, { budgetMs: budget });
    if (summary.remaining > 0) {
      PA_scheduleContinuation_();
      PA_logLater_('DailyUpdate', 'INFO', '尚有 ' + summary.remaining + ' 個資料請求，已排程 1 分鐘後續跑', '');
    }
    PA_rebuild_();
  }, 60000);
}

/** 既有「更新現貨損益 / 更新期貨損益」：失敗不影響新系統。 */
function PA_refreshLegacySheets_() {
  var jobs = [
    ['更新現貨損益', typeof updateAllTradingData === 'function' ? updateAllTradingData : null],
    ['更新期貨損益', typeof updateAllFuturesData === 'function' ? updateAllFuturesData : null]
  ];
  jobs.forEach(function (job) {
    if (!job[1]) return;
    try {
      job[1]();
      PA_logLater_('Legacy', 'INFO', job[0] + ' 完成', '');
    } catch (e) {
      PA_logLater_('Legacy', 'WARN', job[0] + ' 失敗（不影響分析系統）', e.message);
    }
  });
  PA_flushLog_();
}

/* ---------------- 歷史補資料（可續跑） ---------------- */

function PA_backfillMarketData() {
  PA_runBackfill_('Backfill');
}

function PA_backfillContinue() {
  PA_deleteTriggersFor_('PA_backfillContinue');
  PA_runBackfill_('BackfillContinue');
}

function PA_runBackfill_(job) {
  PA_withLock_(job, function () {
    var settings = PA_loadSettings_({ asOf: PA_todayKey_() });
    var summary = PA_updateMarketData_(settings, {});
    if (summary.remaining > 0) {
      PA_scheduleContinuation_();
      PA_toast_('已抓取 ' + summary.done + ' 個請求，剩 ' + summary.remaining + ' 個，1 分鐘後自動續跑。');
    } else {
      PA_rebuild_();
      PA_toast_('歷史市場資料補齊並完成重算。');
    }
  }, 60000);
}

function PA_scheduleContinuation_() {
  PA_deleteTriggersFor_('PA_backfillContinue');
  ScriptApp.newTrigger('PA_backfillContinue').timeBased().after(60 * 1000).create();
}

/* ---------------- 編輯觸發 → 延遲重算 ---------------- */

function PA_markDirty_() {
  PropertiesService.getDocumentProperties().setProperty(PA_PROP.DIRTY, String(Date.now()));
}

/** 可安裝的 onEdit：只標記需要重算，實際重算由 PA_dirtyCheck 批次執行（避免每次編輯都重算）。 */
function PA_onEditInstallable(e) {
  try {
    var name = e && e.range ? e.range.getSheet().getName() : '';
    if (PA_WATCHED_SHEETS.indexOf(name) >= 0) PA_markDirty_();
  } catch (err) { console.error(err); }
}

function PA_dirtyCheck() {
  var at = Number(PropertiesService.getDocumentProperties().getProperty(PA_PROP.DIRTY) || 0);
  if (!at || Date.now() - at < PA_DIRTY_DEBOUNCE_MS) return;
  PA_withLock_('AutoRebuild', function () { PA_rebuild_(); }, 1000);
}

/* ---------------- 觸發器 ---------------- */

function PA_deleteTriggersFor_(handler) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === handler) ScriptApp.deleteTrigger(t);
  });
}

/** 只刪除 / 建立 PA_ 開頭的觸發器，不動使用者其他觸發器。 */
function PA_installTriggers() {
  PA_removeTriggers_();
  var settings = PA_loadSettings_({});
  var hour = Math.max(0, Math.min(23, Math.round(settings.dailyHour)));
  ScriptApp.newTrigger('PA_dailyUpdate').timeBased().everyDays(1).atHour(hour).inTimezone(PA_tz_()).create();
  ScriptApp.newTrigger('PA_onEditInstallable').forSpreadsheet(PA_ss_()).onEdit().create();
  ScriptApp.newTrigger('PA_dirtyCheck').timeBased().everyMinutes(15).create();
  PA_logLater_('Triggers', 'INFO', '已安裝：每日 ' + hour + ' 點更新、編輯後 15 分鐘內自動重算', '');
  PA_flushLog_();
  PA_toast_('已安裝自動排程：每日 ' + hour + ':00 更新；編輯交易紀錄後 15 分鐘內自動重算。');
}

function PA_removeTriggers_() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction().indexOf('PA_') === 0) { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

function PA_removeTriggers() {
  var n = PA_removeTriggers_();
  PA_logLater_('Triggers', 'INFO', '已移除 ' + n + ' 個 PA 觸發器', '');
  PA_flushLog_();
  PA_toast_('已移除 ' + n + ' 個自動排程。');
}

/**
 * 市場資料抓取（Apps Script 服務層）。解析器在 PA_MarketParsers.gs（Node 可測）。
 *
 * 資料來源優先順序：
 * - 上市股票 / ETF：TWSE STOCK_DAY（官方）→ 失敗時 Yahoo (.TW)
 * - 上櫃股票：TPEx tradingStock（官方）→ 失敗時 Yahoo (.TWO)
 *   市場別第一次自動判斷（先試 TWSE 再試 TPEx），結果記在 Config 的 Symbol Master。
 * - TAIEX：TWSE MI_5MINS_HIST（加權指數，價格指數）
 * - 0050 還原收盤：Yahoo adjclose（只補 Adjusted Close 欄，OHLC 仍以 TWSE 為準）
 * - 期貨：TAIFEX futDataDown（含夜盤，Big5 CSV）
 *
 * 補資料只抓缺的範圍：過去月份若資料在月底之後抓取過（Retrieved At > 月底）即視為完整，不再重抓。
 * 單次執行有時間預算；未完成時回傳剩餘數量，由 PA_Jobs.gs 安排續跑觸發器（避免 6 分鐘上限）。
 */

var PA_FETCH_BUDGET_MS = 4.5 * 60 * 1000;
var PA_EMPTY_MONTHS_PROP = 'PA_EMPTY_MONTHS';

function PA_fetchText_(url, options) {
  var opts = { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (Google Apps Script; portfolio analytics)' } };
  var charset = null;
  Object.keys(options || {}).forEach(function (k) {
    if (k === 'charset') charset = options[k];
    else opts[k] = options[k];
  });
  for (var attempt = 1; attempt <= 3; attempt++) {
    try {
      var res = UrlFetchApp.fetch(url, opts);
      var code = res.getResponseCode();
      if (code >= 200 && code < 300) return charset ? res.getContentText(charset) : res.getContentText();
      if (code === 404) return '';
    } catch (e) {
      if (attempt === 3) PA_logLater_('MarketData', 'WARN', '連線失敗：' + url.split('?')[0], e.message);
    }
    Utilities.sleep(1000 * attempt);
  }
  return '';
}

function PA_yahooBars_(yahooSymbol, symbol, assetType, from, to) {
  var p1 = Math.floor(new Date(from + 'T00:00:00+08:00').getTime() / 1000);
  var p2 = Math.floor(new Date(PA_addDays_(to, 1) + 'T00:00:00+08:00').getTime() / 1000);
  var url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(yahooSymbol) +
    '?period1=' + p1 + '&period2=' + p2 + '&interval=1d&events=div%7Csplit';
  return PA_parseYahooChart_(PA_fetchText_(url), symbol, assetType);
}

function PA_fetchStockMonth_(req, master, settings) {
  var sym = req.symbol;
  var info = master[sym] || (master[sym] = { name: '', market: '', assetType: PA_stockAssetType_(sym), yahoo: '' });
  var assetType = info.assetType || PA_stockAssetType_(sym);
  var ymd = req.month.replace('-', '') + '01';
  var parsed = { found: false, bars: [] };
  var useYahooOnly = String(settings.stockHistorySource).toLowerCase() === 'yahoo';
  if (!useYahooOnly) {
    if (info.market !== 'TPEx') {
      parsed = PA_parseTwseStockDay_(PA_fetchText_('https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=' + ymd + '&stockNo=' + sym + '&response=json'), sym, assetType);
      Utilities.sleep(settings.fetchDelayMs);
      if (parsed.found && !info.market) info.market = 'TWSE';
    }
    if (!parsed.found && info.market !== 'TWSE') {
      parsed = PA_parseTpexTradingStock_(PA_fetchText_('https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=' + sym + '&date=' + req.month.replace('-', '/') + '/01&id=&response=json'), sym, assetType);
      Utilities.sleep(Math.round(settings.fetchDelayMs / 2));
      if (parsed.found && !info.market) info.market = 'TPEx';
    }
  }
  if (!parsed.found) {
    var from = req.month + '-01';
    var to = PA_monthEnd_(req.month);
    var candidates = info.yahoo ? [info.yahoo] : info.market === 'TPEx' ? [sym + '.TWO'] : info.market === 'TWSE' ? [sym + '.TW'] : [sym + '.TW', sym + '.TWO'];
    for (var i = 0; i < candidates.length && !parsed.found; i++) {
      parsed = PA_yahooBars_(candidates[i], sym, assetType, from, to);
      if (parsed.found) {
        info.yahoo = candidates[i];
        if (!info.market) info.market = /\.TWO$/.test(candidates[i]) ? 'TPEx' : 'TWSE';
        if (!useYahooOnly) PA_logLater_('MarketData', 'INFO', sym + ' ' + req.month + ' 官方來源無資料，改用 Yahoo', candidates[i]);
      }
    }
  }
  return parsed;
}

function PA_fetchFuturesMonth_(req) {
  var from = req.month + '-01';
  var to = PA_monthEnd_(req.month);
  var text = PA_fetchText_('https://www.taifex.com.tw/cht/3/futDataDown', {
    method: 'post',
    payload: {
      down_type: '1', commodity_id: req.symbol, commodity_id2: '',
      queryStartDate: from.replace(/-/g, '/'), queryEndDate: to.replace(/-/g, '/')
    },
    charset: 'Big5'
  });
  return PA_parseTaifexFutCsv_(text, req.symbol);
}

function PA_executeMarketRequest_(req, master, settings) {
  if (req.kind === 'STOCK') return PA_fetchStockMonth_(req, master, settings);
  if (req.kind === 'TAIEX') {
    var parsed = PA_parseTwseTaiex_(PA_fetchText_('https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_HIST?date=' + req.month.replace('-', '') + '01&response=json'));
    Utilities.sleep(settings.fetchDelayMs);
    return parsed;
  }
  if (req.kind === 'FUTURES') return PA_fetchFuturesMonth_(req);
  if (req.kind === 'YAHOO_ADJ') return PA_yahooBars_(PA_BENCHMARK.ETF + '.TW', PA_BENCHMARK.ETF, 'ETF', req.from, req.to);
  return { found: false, bars: [] };
}

/**
 * 過去月份是否已完整：該 key 在該月有資料，且最近一次抓取時間晚於月底。
 * key：股票代號、'TAIEX'、期貨商品代碼（TMF）、'0050#adj'（還原價）。
 */
function PA_buildCoverage_(bars, emptyMonths) {
  var cov = {};
  Object.keys(emptyMonths || {}).forEach(function (k) { cov[k] = emptyMonths[k]; });
  bars.forEach(function (b) {
    var month = b.date.slice(0, 7);
    var retrieved = PA_dateKey_(b.retrievedAt) || '';
    var keys = [b.symbol + '|' + month];
    if (PA_isFiniteNum_(b.adjClose)) keys.push(b.symbol + '#adj|' + month);
    keys.forEach(function (k) {
      if (!cov[k] || retrieved > cov[k]) cov[k] = retrieved;
    });
  });
  return function (key, month) {
    var r = cov[key + '|' + month];
    return !!r && r > PA_monthEnd_(month);
  };
}

/**
 * 更新 MarketData_Daily。opts: { budgetMs, result（可傳入已跑過的 pipeline 結果以取得 episodes） }
 * 回傳 { requests, done, remaining, inserted, updated }
 */
function PA_updateMarketData_(settings, opts) {
  opts = opts || {};
  var started = Date.now();
  var budget = opts.budgetMs || PA_FETCH_BUDGET_MS;
  var tz = PA_tz_();
  var today = settings.asOf || PA_todayKey_();
  var result = opts.result;
  if (!result) {
    var raw = PA_readRaw_(settings);
    raw.marketBars = [];
    result = PA_runPipeline_(raw, settings);
  }
  var existing = [];
  PA_readTable_(PA_SHEET.MARKET).forEach(function (r) {
    var b = PA_recordToBar_(r, tz);
    if (b) existing.push(b);
  });
  var master = PA_readSymbolMaster_();
  result.episodes.forEach(function (ep) {
    if (ep.assetClass !== 'Stock') return;
    var m = master[ep.symbol] || (master[ep.symbol] = { name: '', market: '', assetType: ep.assetType, yahoo: '' });
    if (!m.name && ep.name) m.name = ep.name;
    if (!m.assetType) m.assetType = ep.assetType;
  });
  if (!master[PA_BENCHMARK.ETF]) master[PA_BENCHMARK.ETF] = { name: '元大台灣50', market: 'TWSE', assetType: 'ETF', yahoo: '0050.TW' };

  var navStart = PA_navStartDate_(result, settings);
  var props = PropertiesService.getDocumentProperties();
  var emptyMonths = PA_parseJsonSafe_(props.getProperty(PA_EMPTY_MONTHS_PROP) || '{}') || {};
  var reqs = PA_planMarketRequests_(result.episodes, navStart, today, master, PA_buildCoverage_(existing, emptyMonths));
  var incoming = [];
  var done = 0;
  var failed = [];
  for (var i = 0; i < reqs.length; i++) {
    if (Date.now() - started > budget) break;
    var req = reqs[i];
    var parsed = PA_executeMarketRequest_(req, master, settings);
    done++;
    if (parsed.found) incoming = incoming.concat(parsed.bars);
    else failed.push(req);
  }
  // 掛牌前的月份（申購後尚未上市）所有來源都不會有資料 → 記住，之後不再重抓。
  // 只記「早於該代號第一筆行情」的月份，避免把暫時性連線失敗當成永久沒有資料。
  var firstBar = {};
  existing.concat(incoming).forEach(function (b) {
    if (!firstBar[b.symbol] || b.date < firstBar[b.symbol]) firstBar[b.symbol] = b.date;
  });
  failed.forEach(function (req) {
    if (req.kind === 'STOCK' && firstBar[req.symbol] && PA_monthEnd_(req.month) < firstBar[req.symbol]) {
      emptyMonths[req.symbol + '|' + req.month] = today;
    }
  });
  props.setProperty(PA_EMPTY_MONTHS_PROP, JSON.stringify(emptyMonths));
  failed = failed.map(function (req) { return req.kind + ' ' + req.symbol + ' ' + (req.month || req.from); });
  var retrievedAt = PA_nowText_();
  var merged = PA_mergeBars_(existing, incoming, retrievedAt);
  PA_writeTable_(PA_SHEET.MARKET, PA_HEADERS.market, merged.rows.map(PA_barToRecord_), {
    'Date': 'date', 'Contract Month': 'int', 'Open': 'price', 'High': 'price', 'Low': 'price', 'Close': 'price',
    'Settlement': 'price', 'Adjusted Close': 'price', 'Volume': 'money'
  });
  PA_writeSymbolMaster_(master);
  if (failed.length) PA_logLater_('MarketData', 'WARN', failed.length + ' 個資料請求沒有取得資料（非交易月份、來源暫時無回應或代號錯誤）', failed.slice(0, 30).join('; '));
  var summary = { requests: reqs.length, done: done, remaining: reqs.length - done, inserted: merged.inserted, updated: merged.updated };
  PA_logLater_('MarketData', 'INFO', '市場資料：請求 ' + done + '/' + reqs.length + '，新增 ' + merged.inserted + ' 列、更新 ' + merged.updated + ' 列', JSON.stringify(summary));
  return summary;
}

/**
 * 市場資料解析（純函式，可用實際回應在 Node 測試）與 MarketData_Daily 合併規則。
 *
 * 標準 bar：{ date, symbol, assetType, contractMonth, open, high, low, close, settlement, adjClose, volume, source, quality }
 *
 * 來源（需求 二十，官方優先）：
 * - TWSE 個股日成交（按月）   /rwd/zh/afterTrading/STOCK_DAY
 * - TPEx 上櫃個股日成交（按月） /www/zh-tw/afterTrading/tradingStock
 * - TWSE 加權指數 OHLC（按月）  /rwd/zh/TAIEX/MI_5MINS_HIST
 * - TAIFEX 期貨每日交易行情    /cht/3/futDataDown（CSV、Big5）
 * - Yahoo chart API（既有程式已使用）：0050 Adjusted Close（含分割與配息），以及官方來源失敗時的備援
 */

function PA_parseJsonSafe_(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

function PA_makeBar_(o) {
  return {
    date: o.date, symbol: o.symbol, assetType: o.assetType, contractMonth: o.contractMonth || '',
    open: PA_isFiniteNum_(o.open) ? o.open : null,
    high: PA_isFiniteNum_(o.high) ? o.high : null,
    low: PA_isFiniteNum_(o.low) ? o.low : null,
    close: PA_isFiniteNum_(o.close) ? o.close : null,
    settlement: PA_isFiniteNum_(o.settlement) ? o.settlement : null,
    adjClose: PA_isFiniteNum_(o.adjClose) ? o.adjClose : null,
    volume: PA_isFiniteNum_(o.volume) ? o.volume : null,
    source: o.source, quality: o.quality || ''
  };
}

/** TWSE STOCK_DAY → { found, bars }。stat 非 OK（例：上櫃股票）→ found = false。 */
function PA_parseTwseStockDay_(text, symbol, assetType) {
  var j = PA_parseJsonSafe_(text);
  if (!j || j.stat !== 'OK' || !j.data) return { found: false, bars: [], error: j ? j.stat : 'Invalid JSON' };
  var f = j.fields || [];
  var idx = function (name, fallback) { var i = f.indexOf(name); return i >= 0 ? i : fallback; };
  var iD = idx('日期', 0), iV = idx('成交股數', 1), iO = idx('開盤價', 3), iH = idx('最高價', 4), iL = idx('最低價', 5), iC = idx('收盤價', 6);
  var bars = [];
  j.data.forEach(function (r) {
    var date = PA_dateKey_(r[iD]);
    var close = PA_num_(r[iC]);
    if (!date) return;
    if (isNaN(close)) return;
    bars.push(PA_makeBar_({
      date: date, symbol: symbol, assetType: assetType || PA_stockAssetType_(symbol),
      open: PA_num_(r[iO]), high: PA_num_(r[iH]), low: PA_num_(r[iL]), close: close,
      volume: PA_num_(r[iV]), source: 'TWSE'
    }));
  });
  return { found: true, bars: bars };
}

/** TPEx tradingStock → { found, bars }（成交仟股 × 1000）。 */
function PA_parseTpexTradingStock_(text, symbol, assetType) {
  var j = PA_parseJsonSafe_(text);
  var table = j && j.tables && j.tables[0];
  if (!table || !table.data || !table.data.length) return { found: false, bars: [], error: j ? (j.stat || 'No data') : 'Invalid JSON' };
  var bars = [];
  table.data.forEach(function (r) {
    var date = PA_dateKey_(r[0]);
    var close = PA_num_(r[6]);
    if (!date || isNaN(close)) return;
    var vol = PA_num_(r[1]);
    bars.push(PA_makeBar_({
      date: date, symbol: symbol, assetType: assetType || PA_stockAssetType_(symbol),
      open: PA_num_(r[3]), high: PA_num_(r[4]), low: PA_num_(r[5]), close: close,
      volume: isNaN(vol) ? NaN : vol * 1000, source: 'TPEx'
    }));
  });
  return { found: true, bars: bars };
}

/** TWSE MI_5MINS_HIST（加權指數）→ bars */
function PA_parseTwseTaiex_(text) {
  var j = PA_parseJsonSafe_(text);
  if (!j || j.stat !== 'OK' || !j.data) return { found: false, bars: [], error: j ? j.stat : 'Invalid JSON' };
  var bars = [];
  j.data.forEach(function (r) {
    var date = PA_dateKey_(r[0]);
    var close = PA_num_(r[4]);
    if (!date || isNaN(close)) return;
    bars.push(PA_makeBar_({
      date: date, symbol: PA_BENCHMARK.INDEX, assetType: 'Index',
      open: PA_num_(r[1]), high: PA_num_(r[2]), low: PA_num_(r[3]), close: close, source: 'TWSE'
    }));
  });
  return { found: true, bars: bars };
}

function PA_splitCsvLine_(line) {
  var out = [];
  var cur = '';
  var q = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line.charAt(i);
    if (ch === '"') { q = !q; continue; }
    if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/**
 * TAIFEX futDataDown CSV → 每個「交易日 × 契約月份」一根日K，合併一般與盤後時段（使用者回覆 Q7）。
 * TAIFEX 以交易日標示盤後時段：日期 D 的「盤後」= D 前一晚 15:00 ~ D 05:00 的夜盤。
 *   Open = 夜盤開盤（若有），High/Low = 兩時段極值，Close = 一般時段收盤，Settlement = 一般時段結算價。
 * 週契約（月份含 W）與價差委託（含 /）略過。
 */
function PA_parseTaifexFutCsv_(text, productCode) {
  var lines = String(text || '').split(/\r?\n/).filter(function (l) { return l.trim(); });
  if (lines.length < 2 || lines[0].indexOf('交易日期') < 0) return { found: false, bars: [], error: 'Unexpected TAIFEX response' };
  var header = PA_splitCsvLine_(lines[0]);
  var col = function (name) { return header.indexOf(name); };
  var iDate = col('交易日期'), iC = col('契約'), iM = col('到期月份(週別)'), iO = col('開盤價'), iH = col('最高價'), iL = col('最低價'),
    iCl = col('收盤價'), iV = col('成交量'), iS = col('結算價'), iSess = col('交易時段');
  var acc = {};
  var order = [];
  for (var n = 1; n < lines.length; n++) {
    var r = PA_splitCsvLine_(lines[n]);
    var contract = (r[iC] || '').trim();
    var month = (r[iM] || '').trim();
    if (productCode && contract !== productCode) continue;
    if (!/^\d{6}$/.test(month)) continue;
    var date = PA_dateKey_(r[iDate]);
    if (!date) continue;
    var key = date + '|' + month;
    if (!acc[key]) { acc[key] = { date: date, month: month, regular: null, night: null }; order.push(key); }
    var sess = {
      open: PA_num_(r[iO]), high: PA_num_(r[iH]), low: PA_num_(r[iL]), close: PA_num_(r[iCl]),
      volume: PA_num_(r[iV]), settlement: PA_num_(r[iS])
    };
    if ((r[iSess] || '').indexOf('盤後') >= 0) acc[key].night = sess; else acc[key].regular = sess;
  }
  var bars = [];
  order.forEach(function (k) {
    var a = acc[k];
    var reg = a.regular;
    var night = a.night;
    var parts = [reg, night].filter(function (s) { return s && !isNaN(s.high) && !isNaN(s.low); });
    if (!parts.length) return;
    var close = reg && !isNaN(reg.close) ? reg.close : (night ? night.close : NaN);
    var open = night && !isNaN(night.open) ? night.open : (reg ? reg.open : NaN);
    var settle = reg && reg.settlement > 0 ? reg.settlement : NaN;
    bars.push(PA_makeBar_({
      date: a.date, symbol: productCode || 'TMF', assetType: 'Futures', contractMonth: a.month,
      open: open,
      high: Math.max.apply(null, parts.map(function (s) { return s.high; })),
      low: Math.min.apply(null, parts.map(function (s) { return s.low; })),
      close: close, settlement: settle,
      volume: PA_sum_(parts.map(function (s) { return s.volume; })),
      source: 'TAIFEX', quality: night && reg ? 'Day+Night' : (reg ? 'Day only' : 'Night only')
    }));
  });
  return { found: bars.length > 0, bars: bars };
}

/**
 * Yahoo chart API → bars（含 adjclose）。日期以 meta.gmtoffset 轉台北日期。
 * 注意：Yahoo 的 OHLC 已做分割調整、停牌日會補平盤 bar（volume 0），所以只用於 Adjusted Close 或備援。
 */
function PA_parseYahooChart_(text, symbol, assetType) {
  var j = PA_parseJsonSafe_(text);
  var res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res || !res.timestamp) return { found: false, bars: [], error: (j && j.chart && j.chart.error && j.chart.error.description) || 'No data' };
  var offset = (res.meta && res.meta.gmtoffset) || 28800;
  var q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  var adj = res.indicators && res.indicators.adjclose && res.indicators.adjclose[0] && res.indicators.adjclose[0].adjclose;
  var bars = [];
  res.timestamp.forEach(function (ts, i) {
    var close = q.close ? q.close[i] : null;
    if (typeof close !== 'number') return;
    var d = new Date((ts + offset) * 1000);
    var date = d.getUTCFullYear() + '-' + PA_pad2_(d.getUTCMonth() + 1) + '-' + PA_pad2_(d.getUTCDate());
    var vol = q.volume ? q.volume[i] : null;
    bars.push(PA_makeBar_({
      date: date, symbol: symbol, assetType: assetType,
      open: q.open && q.open[i], high: q.high && q.high[i], low: q.low && q.low[i], close: close,
      adjClose: adj ? adj[i] : null, volume: vol, source: 'Yahoo',
      quality: vol === 0 ? 'No Trade (Yahoo filled)' : ''
    }));
  });
  return { found: bars.length > 0, bars: bars };
}

function PA_barKey_(b) {
  return b.date + '|' + b.symbol + '|' + (b.contractMonth || '');
}

/**
 * 合併新 bars 到既有 MarketData（upsert，不重複同日資料）。
 * - 官方來源（TWSE/TPEx/TAIFEX）覆蓋 OHLC；Yahoo 只補 Adjusted Close，或在沒有官方資料時新增整列。
 * - 新值無效（null）時保留舊值，避免來源失敗覆蓋正確資料。
 */
function PA_mergeBars_(existing, incoming, retrievedAt) {
  var map = {};
  var order = [];
  existing.forEach(function (b) {
    var k = PA_barKey_(b);
    if (!map[k]) order.push(k);
    map[k] = b;
  });
  var inserted = 0;
  var updated = 0;
  var fields = ['open', 'high', 'low', 'close', 'settlement', 'volume'];
  incoming.forEach(function (nb) {
    var k = PA_barKey_(nb);
    var old = map[k];
    if (!old) {
      var copy = PA_makeBar_(nb);
      copy.retrievedAt = retrievedAt;
      map[k] = copy;
      order.push(k);
      inserted++;
      return;
    }
    var changed = false;
    var official = nb.source !== 'Yahoo';
    var oldOfficial = old.source && old.source.indexOf('Yahoo') !== 0;
    if (official || !oldOfficial) {
      fields.forEach(function (f) {
        if (PA_isFiniteNum_(nb[f]) && nb[f] !== old[f]) { old[f] = nb[f]; changed = true; }
      });
      if (nb.quality !== undefined && nb.quality !== old.quality && (official || !oldOfficial)) { old.quality = nb.quality; changed = true; }
      if (official && old.source !== nb.source && old.source !== nb.source + '+Yahoo(adj)') {
        old.source = PA_isFiniteNum_(old.adjClose) ? nb.source + '+Yahoo(adj)' : nb.source;
        changed = true;
      }
    }
    if (PA_isFiniteNum_(nb.adjClose) && nb.adjClose !== old.adjClose) {
      old.adjClose = nb.adjClose;
      if (oldOfficial && old.source.indexOf('+Yahoo(adj)') < 0) old.source = old.source + '+Yahoo(adj)';
      changed = true;
    }
    if (changed) { old.retrievedAt = retrievedAt; updated++; }
  });
  var rows = order.map(function (k) { return map[k]; });
  rows.sort(function (a, b) {
    if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
    if ((a.contractMonth || '') !== (b.contractMonth || '')) return (a.contractMonth || '') < (b.contractMonth || '') ? -1 : 1;
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  });
  return { rows: rows, inserted: inserted, updated: updated };
}

/** MarketData_Daily 物件（表頭為 key）↔ bar */
function PA_recordToBar_(r, tz) {
  var date = PA_dateKey_(r['Date'], tz);
  var symbol = PA_normalizeTicker_(r['Symbol']);
  if (!date || !symbol) return null;
  return {
    date: date, symbol: symbol, assetType: String(r['Asset Type'] || ''),
    contractMonth: r['Contract Month'] ? String(r['Contract Month']).replace(/\.0+$/, '') : '',
    open: PA_numOrNull_(r['Open']), high: PA_numOrNull_(r['High']), low: PA_numOrNull_(r['Low']), close: PA_numOrNull_(r['Close']),
    settlement: PA_numOrNull_(r['Settlement']), adjClose: PA_numOrNull_(r['Adjusted Close']), volume: PA_numOrNull_(r['Volume']),
    source: String(r['Data Source'] || ''), retrievedAt: r['Retrieved At'] || '', quality: String(r['Quality'] || '')
  };
}

function PA_numOrNull_(v) {
  var n = PA_num_(v);
  return isNaN(n) ? null : n;
}

function PA_barToRecord_(b) {
  return {
    'Date': b.date, 'Symbol': b.symbol, 'Asset Type': b.assetType, 'Contract Month': b.contractMonth || '',
    'Open': b.open, 'High': b.high, 'Low': b.low, 'Close': b.close, 'Settlement': b.settlement,
    'Adjusted Close': b.adjClose, 'Volume': b.volume, 'Data Source': b.source, 'Retrieved At': b.retrievedAt || '',
    'Quality': b.quality || ''
  };
}

/**
 * 規劃要抓哪些資料（只抓需要的範圍）：
 * - 每個 episode 的標的：[首次進場月, 出場後約 1 個月（post-exit 10D）或今天]
 * - 0050、TAIEX：[NAV 起算日, 今天]
 * - 期貨：交易過的商品，[第一筆期貨交易月, 最後出場後 1 個月或今天]（每月一次查詢含所有月份契約）
 * coverage(key, month) 回傳 true 表示該月已完整（過去月份且已有資料）→ 跳過。
 * 回傳 [{ kind: 'STOCK'|'TAIEX'|'FUTURES'|'YAHOO_ADJ', symbol, month, from, to, market }]
 */
function PA_planMarketRequests_(episodes, navStart, today, symbolMaster, isCovered) {
  var reqs = [];
  var seen = {};
  var add = function (r) {
    var k = r.kind + '|' + r.symbol + '|' + (r.month || r.from);
    if (seen[k]) return;
    seen[k] = true;
    reqs.push(r);
  };
  var thisMonth = PA_monthKey_(today);
  var stockWindows = {};
  var futWindows = {};
  episodes.forEach(function (ep) {
    var end = ep.status === 'Open' ? today : PA_addDays_(ep.lastExitDate || ep.endDate, 21);
    if (end > today) end = today;
    var target = ep.assetClass === 'Futures' ? futWindows : stockWindows;
    var w = target[ep.symbol];
    if (!w) target[ep.symbol] = { from: ep.firstEntryDate, to: end };
    else { if (ep.firstEntryDate < w.from) w.from = ep.firstEntryDate; if (end > w.to) w.to = end; }
  });
  var monthWindows = function (sym, w) {
    var months = {};
    PA_monthsBetween_(w.from, w.to).forEach(function (m) { months[m] = true; });
    return Object.keys(months).sort();
  };
  Object.keys(stockWindows).forEach(function (sym) {
    var info = symbolMaster[sym] || {};
    var months = sym === PA_BENCHMARK.ETF ? [] : monthWindows(sym, stockWindows[sym]);
    months.forEach(function (m) {
      if (m < thisMonth && isCovered(sym, m)) return;
      add({ kind: 'STOCK', symbol: sym, month: m, market: info.market || 'AUTO' });
    });
  });
  if (navStart) {
    PA_monthsBetween_(navStart, today).forEach(function (m) {
      if (!(m < thisMonth && isCovered(PA_BENCHMARK.INDEX, m))) add({ kind: 'TAIEX', symbol: PA_BENCHMARK.INDEX, month: m });
      if (!(m < thisMonth && isCovered(PA_BENCHMARK.ETF, m))) add({ kind: 'STOCK', symbol: PA_BENCHMARK.ETF, month: m, market: 'TWSE' });
    });
    var yahooFrom = navStart;
    var etfCovered = PA_monthsBetween_(navStart, today).filter(function (m) { return m < thisMonth && isCovered(PA_BENCHMARK.ETF + '#adj', m); });
    if (etfCovered.length) yahooFrom = PA_addDays_(PA_monthEnd_(etfCovered[etfCovered.length - 1]), -35);
    if (yahooFrom < navStart) yahooFrom = navStart;
    add({ kind: 'YAHOO_ADJ', symbol: PA_BENCHMARK.ETF, from: yahooFrom, to: today });
  }
  Object.keys(futWindows).forEach(function (sym) {
    monthWindows(sym, futWindows[sym]).forEach(function (m) {
      if (m < thisMonth && isCovered(sym, m)) return;
      add({ kind: 'FUTURES', symbol: sym, month: m });
    });
  });
  return reqs;
}

/**
 * NAV_History、TWR、Benchmark、Drawdown（需求 六、七、八、十五）。
 *
 * NAV(t) = Stock Cash + Stock Market Value + Futures Margin Balance + Futures Unrealized P&L
 *   Stock Cash            = 股票戶外部入出金 + 股期互轉（股票戶側） + Σ淨進出金額 + Σ股利 + Σ雜項（退手續費/折讓/申購款）
 *   Futures Margin Balance = 期貨戶淨投入（互轉） + Σ期貨已實現毛損益 − Σ期貨手續費/期交稅
 *   Futures Unrealized     = Σ 未平倉口數 × (結算價 − 成本) × 每點價值
 * 即使用者回覆 Q2 的「期貨權益 = 淨投入 + 已實現（扣費稅） + 未實現」。
 *
 * TWR（每日串接）：r(t) = (NAV(t) − NAV(t−1) − CF(t)) / (NAV(t−1) + CF_in(t))
 *   CF = 外部淨現金流（入金/出金；互轉不算），CF_in = 當日外部入金（視為開盤前到帳），出金視為收盤後。
 * Drawdown 以 TWR Index 計算，出金不會被誤判為回撤。
 */

function PA_firstOnOrAfter_(sortedDates, key) {
  var lo = 0;
  var hi = sortedDates.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (sortedDates[mid] < key) lo = mid + 1; else hi = mid;
  }
  return lo < sortedDates.length ? sortedDates[lo] : null;
}

/**
 * input: { book, stockTrades, futTrades, dividends, misc, cashflows, settings, asOf, manualFuturesPrices, log }
 * 回傳 { rows: [NAV record], state: 最後一日持倉狀態, stats }
 */
function PA_buildNav_(input) {
  var book = input.book;
  var log = input.log || [];
  var settings = input.settings;
  var asOf = input.asOf || '9999-12-31';
  var calendar = book.calendar.filter(function (d) { return d <= asOf; });
  if (!calendar.length) {
    log.push({ level: 'WARN', message: 'NAV 無法計算：MarketData_Daily 沒有 TAIEX 日資料（交易日曆）', detail: '' });
    return { rows: [], state: null };
  }

  var events = [];
  var push = function (date, kind, payload, order) {
    if (date) events.push({ date: date, kind: kind, payload: payload, order: order });
  };
  (input.cashflows || []).forEach(function (f, i) { push(f.date, 'cash', f, i); });
  (input.dividends || []).forEach(function (d, i) { push(d.date, 'div', d, i); });
  (input.misc || []).forEach(function (d, i) { push(d.date, 'misc', d, i); });
  (input.stockTrades || []).forEach(function (t) { if (!t.excluded) push(t.date, 'stock', t, t.seq); });
  (input.futTrades || []).forEach(function (t) { if (!t.excluded) push(t.date, 'fut', t, t.seq); });
  var kindOrder = { cash: 0, div: 1, misc: 2, stock: 3, fut: 4 };
  events.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.kind !== b.kind) return kindOrder[a.kind] - kindOrder[b.kind];
    return a.order - b.order;
  });
  if (!events.length) return { rows: [], state: null };

  var start = settings.navStartDate || events[0].date;
  var firstRow = PA_firstOnOrAfter_(calendar, start);
  if (!firstRow) {
    log.push({ level: 'WARN', message: 'NAV 起算日之後沒有交易日資料', detail: start });
    return { rows: [], state: null };
  }
  var rowsDates = calendar.filter(function (d) { return d >= firstRow; });

  var st = {
    stockCash: 0, holdings: {}, holdingCost: {}, names: {},
    futCash: 0, futLots: {}, futMeta: {}, lastPx: {}
  };
  var dayAcc = { ext: 0, extIn: 0, internal: 0 };
  var openingBalance = false;

  var applyEvent = function (e) {
    var p = e.payload;
    if (e.kind === 'cash') {
      st.stockCash += p.stockEffect;
      st.futCash += p.futuresEffect;
      dayAcc.ext += p.externalAmount;
      if (p.externalAmount > 0) dayAcc.extIn += p.externalAmount;
      if (p.type === 'Transfer' && !p.isExternal) dayAcc.internal += p.stockEffect;
    } else if (e.kind === 'div' || e.kind === 'misc') {
      st.stockCash += p.amount;
    } else if (e.kind === 'stock') {
      st.stockCash += p.netCash;
      var q = PA_tradeQty_(p);
      var held = st.holdings[p.symbol] || 0;
      var cost = st.holdingCost[p.symbol] || 0;
      if (p.side > 0) {
        st.holdings[p.symbol] = held + q;
        st.holdingCost[p.symbol] = cost + p.amount + p.fee;
      } else {
        var sellQty = Math.min(q, held);
        st.holdingCost[p.symbol] = held > 0 ? cost * (1 - sellQty / held) : 0;
        st.holdings[p.symbol] = Math.max(0, held - sellQty);
      }
      if (p.name) st.names[p.symbol] = p.name;
    } else if (e.kind === 'fut') {
      var k = p.symbol + '|' + p.direction;
      if (!st.futLots[k]) st.futLots[k] = {};
      st.futMeta[k] = { symbol: p.symbol, direction: p.direction, pointValue: p.pointValue };
      var res = PA_applyTradeToLots_(st.futLots[k], p);
      st.futCash += res.realized - p.fee - p.tax;
    }
  };

  var ei = 0;
  while (ei < events.length && events[ei].date < firstRow && events[ei].date < start) {
    applyEvent(events[ei]);
    openingBalance = true;
    ei++;
  }
  dayAcc = { ext: 0, extIn: 0, internal: 0 };

  var rows = [];
  var prevNav = 0;
  var index = 1;
  var peak = 1;
  var bench = { etf: { cum: 1, prev: null, prevRaw: null }, idx: { cum: 1, prev: null, prevRaw: null } };
  var wtd = { key: '', f: 1 };
  var mtd = { key: '', f: 1 };
  var lastDate = rowsDates[rowsDates.length - 1];

  rowsDates.forEach(function (d, rowIndex) {
    while (ei < events.length && events[ei].date <= d) {
      applyEvent(events[ei]);
      ei++;
    }
    var quality = [];
    var val = PA_valueHoldings_(st, book, d, d === lastDate ? input.manualFuturesPrices : null, quality);
    var nav = st.stockCash + val.stockMV + st.futCash + val.futUnreal;
    var ext = dayAcc.ext;
    var extIn = dayAcc.extIn;
    if (rowIndex === 0 && openingBalance) {
      ext = nav;
      extIn = Math.max(extIn, nav);
      quality.push('Opening balance');
    }
    var pnl = nav - prevNav - ext;
    var denom = prevNav + extIn;
    var r = denom > 0 ? pnl / denom : null;
    if (r === null && (Math.abs(nav) > 0.5 || Math.abs(prevNav) > 0.5)) quality.push('Insufficient Data');
    if (r !== null && val.noPrice) quality.push('Insufficient Data (price missing)');
    if (r !== null) index *= (1 + r);
    peak = Math.max(peak, index);

    var wk = PA_weekKey_(d);
    if (wk !== wtd.key) { wtd = { key: wk, f: 1 }; }
    var mk = PA_monthKey_(d);
    if (mk !== mtd.key) { mtd = { key: mk, f: 1 }; }
    if (r !== null) { wtd.f *= (1 + r); mtd.f *= (1 + r); }

    var etfRet = PA_benchReturn_(book, PA_BENCHMARK.ETF, d, bench.etf, 'adjClose');
    var idxRet = PA_benchReturn_(book, PA_BENCHMARK.INDEX, d, bench.idx, 'close');
    if (etfRet.missing) quality.push('0050 data missing');
    if (etfRet.approx) quality.push('0050 adj close missing (close-to-close approx)');
    if (idxRet.missing) quality.push('TAIEX data missing');

    rows.push({
      'Date': d,
      'Cash': PA_round_(st.stockCash, 2),
      'Stock Market Value': PA_round_(val.stockMV, 2),
      'Futures Unrealized P&L': PA_round_(val.futUnreal, 2),
      'Futures Margin Balance': PA_round_(st.futCash, 2),
      'Total Portfolio NAV': PA_round_(nav, 2),
      'External Cash Flow': PA_round_(ext, 2),
      'Internal Transfer': PA_round_(dayAcc.internal, 2),
      'Daily P&L': PA_round_(pnl, 2),
      'Daily Return': r,
      'Weekly Return': wtd.f - 1,
      'Monthly Return': mtd.f - 1,
      'Cumulative Return': index - 1,
      'TWR Index': index,
      '0050 Daily Return': etfRet.r,
      '0050 Cumulative Return': bench.etf.cum - 1,
      'TAIEX Daily Return': idxRet.r,
      'TAIEX Cumulative Return': bench.idx.cum - 1,
      'Drawdown': index / peak - 1,
      'Data Quality': quality.length ? quality.join('; ') : 'OK'
    });
    prevNav = nav;
    dayAcc = { ext: 0, extIn: 0, internal: 0 };
  });

  var pending = events.slice(ei);
  if (pending.length) {
    log.push({ level: 'INFO', message: pending.length + ' 筆現金流/交易日期晚於最後一個有市場資料的交易日 ' + lastDate + '，待下次更新納入 NAV', detail: pending.slice(0, 5).map(function (e) { return e.date + ' ' + e.kind; }).join(', ') });
  }
  return { rows: rows, state: st, lastDate: lastDate };
}

/**
 * Benchmark 日報酬：同一日期 key 對齊。缺資料當日 r = null 並標記；下一個有資料日以最後有效價計算，
 * 因此累積報酬在每個日期都對應該日收盤，不會錯位。
 */
function PA_benchReturn_(book, symbol, d, acc, field) {
  var b = PA_bar_(book, symbol, d);
  var raw = b && b.close > 0 ? b.close : null;
  var px = b ? (field === 'adjClose' ? (PA_isFiniteNum_(b.adjClose) && b.adjClose > 0 ? b.adjClose : null) : raw) : null;
  var approx = false;
  if (!(px > 0) && field === 'adjClose' && raw && acc.prev !== null && acc.prevRaw > 0) {
    // 還原價尚未更新（例：Yahoo 當日 adjclose 為空）→ 以收盤價日報酬延伸；除息日會低估，故標記 approx
    px = acc.prev * raw / acc.prevRaw;
    approx = true;
  }
  if (!(px > 0)) return { r: null, missing: true };
  var prev = acc.prev;
  acc.prev = px;
  acc.prevRaw = raw;
  if (prev === null || prev === undefined) return { r: null, missing: false, approx: approx };
  var r = px / prev - 1;
  acc.cum *= (1 + r);
  return { r: r, missing: false, approx: approx };
}

/** 估值：股票用當日收盤（缺值沿用前一日 → Stale；從未有價 → 以成本計 → No Price）；期貨用結算價。 */
function PA_valueHoldings_(st, book, d, manualFuturesPrices, quality) {
  var stockMV = 0;
  var futUnreal = 0;
  var noPrice = false;
  Object.keys(st.holdings).forEach(function (sym) {
    var qty = st.holdings[sym];
    if (!(qty > 0)) return;
    var b = PA_bar_(book, sym, d);
    var px = b && b.close > 0 ? b.close : null;
    if (px) {
      st.lastPx[sym] = px;
    } else if (st.lastPx[sym]) {
      px = st.lastPx[sym];
      quality.push('Stale Price: ' + sym);
    } else {
      var last = PA_lastBarOnOrBefore_(book, sym, d);
      if (last) {
        px = last.close;
        st.lastPx[sym] = px;
        quality.push('Stale Price: ' + sym);
      }
    }
    if (px) {
      stockMV += qty * px;
    } else {
      stockMV += st.holdingCost[sym] || 0;
      quality.push('No Price (at cost): ' + sym);
      noPrice = true;
    }
  });
  Object.keys(st.futLots).forEach(function (k) {
    var meta = st.futMeta[k];
    var lots = st.futLots[k];
    var sign = meta.direction === 'long' ? 1 : -1;
    Object.keys(lots).forEach(function (cm) {
      var L = lots[cm];
      if (!(L.qty > 0)) return;
      var key = PA_seriesKey_('Futures', meta.symbol, cm);
      var b = PA_bar_(book, key, d);
      var px = b ? (b.settlement > 0 ? b.settlement : (b.close > 0 ? b.close : null)) : null;
      if (px) {
        st.lastPx[key] = px;
      } else if (manualFuturesPrices && manualFuturesPrices[key] > 0) {
        px = manualFuturesPrices[key];
        quality.push('Manual Futures Price: ' + key);
      } else if (st.lastPx[key]) {
        px = st.lastPx[key];
        quality.push('Stale Futures Price: ' + key);
      }
      if (px) {
        futUnreal += (px - L.cost) * L.qty * meta.pointValue * sign;
      } else {
        quality.push('No Futures Price: ' + key);
        noPrice = true;
      }
    });
  });
  return { stockMV: stockMV, futUnreal: futUnreal, noPrice: noPrice };
}

/** Max Drawdown / Current Drawdown / Peak / Trough / Recovery（以 TWR Index）。 */
function PA_drawdownStats_(rows) {
  var out = { maxDrawdown: 0, peakDate: '', troughDate: '', recoveryDate: '', currentDrawdown: 0, currentPeakDate: '' };
  if (!rows.length) return out;
  var peak = -Infinity;
  var peakDate = '';
  var mddPeakValue = null;
  rows.forEach(function (r) {
    var idx = r['TWR Index'];
    if (!PA_isFiniteNum_(idx)) return;
    if (idx > peak) { peak = idx; peakDate = r['Date']; }
    var dd = idx / peak - 1;
    if (dd < out.maxDrawdown - 1e-12) {
      out.maxDrawdown = dd;
      out.peakDate = peakDate;
      out.troughDate = r['Date'];
      out.recoveryDate = '';
      mddPeakValue = peak;
    } else if (mddPeakValue !== null && !out.recoveryDate && idx >= mddPeakValue - 1e-12 && r['Date'] > out.troughDate) {
      out.recoveryDate = r['Date'];
    }
    out.currentDrawdown = dd;
    out.currentPeakDate = peakDate;
  });
  return out;
}


/**
 * 完整計算流程（純函式）：Raw → Processing → Analytics。
 * Apps Script 端（PA_Jobs.gs）負責讀寫試算表；Node 測試直接以匯出的資料呼叫同一個函式。
 */

function PA_parseSettings_(kv, overrides) {
  var get = function (key, fallback) {
    var v = kv ? kv[key] : undefined;
    return v === undefined || v === null || v === '' ? fallback : v;
  };
  var days = String(get('Post Exit Days', '1,3,5,10')).split(/[,\s]+/).map(Number).filter(function (n) { return n > 0; });
  var s = {
    navStartDate: PA_dateKey_(get('NAV Start Date', '')),
    rolloverKeyword: String(get('Rollover Note Keyword', '轉倉')),
    mfeMinRatio: PA_numOr_(get('MFE Min Ratio', 0.003), 0.003),
    captureWinsorFloor: PA_numOr_(get('Capture Winsor Floor', -1), -1),
    postExitDays: days.length ? days : [1, 3, 5, 10],
    dividendGraceDays: PA_numOr_(get('Dividend Grace Days', 45), 45),
    largeMaeThreshold: PA_numOr_(get('Large MAE Threshold', 0.08), 0.08),
    postExitRallyThreshold: PA_numOr_(get('Post Exit Rally Threshold', 0.05), 0.05),
    inefficiencyThreshold: PA_numOr_(get('Inefficiency Threshold', 0.5), 0.5),
    stockHistorySource: String(get('Stock History Source', 'TWSE')),
    fetchDelayMs: PA_numOr_(get('Fetch Delay Ms', 1200), 1200),
    refreshLegacy: PA_parseBool_(get('Refresh Legacy Sheets Daily', true)) !== false,
    dailyHour: PA_numOr_(get('Daily Update Hour', 17), 17),
    ledgerStartRow: PA_numOr_(get('Legacy Ledger Start Row', 8), 8),
    ledgerDateCol: String(get('Legacy Ledger Date Col', 'Q')),
    ledgerInCol: String(get('Legacy Ledger In Col', 'T')),
    ledgerOutCol: String(get('Legacy Ledger Out Col', 'Y')),
    ledgerNoteCol: String(get('Legacy Ledger Note Col', 'Z')),
    asOf: ''
  };
  Object.keys(overrides || {}).forEach(function (k) { s[k] = overrides[k]; });
  return s;
}

/** 已實現損益 舊入出金帳（與既有 getNetTransfer_ 相同位置）→ [{row, date, deposit, withdrawal, note}] */
function PA_readLegacyLedger_(values, settings) {
  var out = [];
  var iD = PA_colLetterToIndex_(settings.ledgerDateCol);
  var iIn = PA_colLetterToIndex_(settings.ledgerInCol);
  var iOut = PA_colLetterToIndex_(settings.ledgerOutCol);
  var iNote = PA_colLetterToIndex_(settings.ledgerNoteCol);
  for (var r = settings.ledgerStartRow - 1; r < values.length; r++) {
    var row = values[r] || [];
    var dep = PA_num_(row[iIn]);
    var wd = PA_num_(row[iOut]);
    if (!(dep > 0) && !(wd > 0)) continue;
    out.push({ row: r + 1, date: row[iD], deposit: dep, withdrawal: wd, note: row[iNote] });
  }
  return out;
}

/** 目前持倉（含費用的平均成本，與既有 未實現損益 一致）。 */
function PA_currentHoldings_(stockTrades, futTrades) {
  var stocks = {};
  stockTrades.forEach(function (t) {
    if (t.excluded) return;
    var s = stocks[t.symbol] || (stocks[t.symbol] = { qty: 0, cost: 0, name: '', assetType: t.assetType });
    if (t.name) s.name = t.name;
    var q = PA_tradeQty_(t);
    if (t.side > 0) { s.qty += q; s.cost += t.amount + t.fee; }
    else {
      var sell = Math.min(q, s.qty);
      s.cost = s.qty > 0 ? s.cost * (1 - sell / s.qty) : 0;
      s.qty -= sell;
      if (s.qty <= 1e-9) { s.qty = 0; s.cost = 0; }
    }
  });
  var futures = {};
  futTrades.forEach(function (t) {
    if (t.excluded) return;
    var k = t.symbol + '|' + t.direction;
    var f = futures[k] || (futures[k] = { symbol: t.symbol, direction: t.direction, pointValue: t.pointValue, name: t.name, lots: {} });
    PA_applyTradeToLots_(f.lots, t);
  });
  return { stocks: stocks, futures: futures };
}

function PA_buildPositions_(holdings, book, asOf, legacy, manualFuturesPrices) {
  var rows = [];
  var legacyStocks = (legacy && legacy.stocks) || {};
  var legacyFutures = (legacy && legacy.futures) || {};
  Object.keys(holdings.stocks).sort().forEach(function (sym) {
    var h = holdings.stocks[sym];
    if (!(h.qty > 0)) return;
    var bar = PA_lastBarOnOrBefore_(book, sym, asOf);
    var avg = h.cost / h.qty;
    var mv = bar ? bar.close * h.qty : null;
    var dq = [];
    if (!bar) dq.push('No price');
    else if (bar.date < asOf) dq.push('Price as of ' + bar.date);
    var check = 'Not in legacy sheet';
    if (legacyStocks[sym]) {
      var l = legacyStocks[sym];
      check = Math.abs(l.qty - h.qty) < 1e-6 && Math.abs(l.avgCost - avg) < 0.02 ? 'OK' : 'Mismatch (legacy qty ' + l.qty + ', avg ' + l.avgCost + ')';
    }
    rows.push({
      'As Of': asOf, 'Symbol': sym, 'Name': h.name, 'Asset Type': h.assetType, 'Contract Month': '', 'Direction': 'Long',
      'Quantity': h.qty, 'Average Cost': PA_round_(avg, 4), 'Current Price': bar ? bar.close : '', 'Price Date': bar ? bar.date : '',
      'Market Value': mv, 'Unrealized P&L': mv === null ? '' : PA_round_(mv - h.cost, 2),
      'Price Source': bar ? bar.source : '', 'Data Quality': dq.length ? dq.join('; ') : 'OK', 'Legacy Check': check
    });
  });
  Object.keys(holdings.futures).sort().forEach(function (k) {
    var f = holdings.futures[k];
    var sign = f.direction === 'long' ? 1 : -1;
    Object.keys(f.lots).sort().forEach(function (cm) {
      var L = f.lots[cm];
      if (!(L.qty > 0)) return;
      var key = PA_seriesKey_('Futures', f.symbol, cm);
      var bar = PA_lastBarOnOrBefore_(book, key, asOf);
      var px = bar ? (bar.settlement > 0 ? bar.settlement : bar.close) : null;
      var src = bar ? bar.source + (bar.settlement > 0 ? ' (Settlement)' : ' (Close)') : '';
      var dq = [];
      if (!px && manualFuturesPrices && manualFuturesPrices[key] > 0) {
        px = manualFuturesPrices[key];
        src = PA_LEGACY_SHEET.FUTURES_UNREALIZED + ' 手動現價';
        dq.push('Manual Price (approx)');
      }
      if (!px) dq.push('No price');
      else if (bar && bar.date < asOf) dq.push('Price as of ' + bar.date);
      var lk = legacyFutures[key + '|' + f.direction];
      var check = lk ? (Math.abs(lk.qty - L.qty) < 1e-9 && Math.abs(lk.avgPrice - L.cost) < 0.01 ? 'OK' : 'Mismatch (legacy qty ' + lk.qty + ', avg ' + lk.avgPrice + ')') : 'Not in legacy sheet';
      rows.push({
        'As Of': asOf, 'Symbol': f.symbol, 'Name': f.name, 'Asset Type': 'Futures', 'Contract Month': cm,
        'Direction': f.direction === 'long' ? 'Long' : 'Short', 'Quantity': L.qty, 'Average Cost': PA_round_(L.cost, 4),
        'Current Price': px || '', 'Price Date': bar ? bar.date : '', 'Market Value': px ? px * L.qty * f.pointValue : '',
        'Unrealized P&L': px ? PA_round_((px - L.cost) * L.qty * f.pointValue * sign, 2) : '',
        'Price Source': src, 'Data Quality': dq.length ? dq.join('; ') : 'OK', 'Legacy Check': check
      });
    });
  });
  return rows;
}

/**
 * raw: {
 *   tz, asOf,
 *   stockTradeValues, futuresTradeValues, dividendValues, cashflowRecords, marketBars,
 *   legacyStockPositionValues, legacyFuturesPositionValues, existingTags: { id: {tag fields} }
 * }
 */
function PA_runPipeline_(raw, settings) {
  var log = [];
  var tz = raw.tz || '';
  var asOf = settings.asOf || raw.asOf;

  var stockRecs = PA_rowsToObjects_(raw.stockTradeValues || [], PA_HEADER_ALIASES.stockTrades).records;
  var futRecs = PA_rowsToObjects_(raw.futuresTradeValues || [], PA_HEADER_ALIASES.futuresTrades).records;
  var divRecs = PA_rowsToObjects_(raw.dividendValues || [], PA_HEADER_ALIASES.dividends).records;

  var stockTrades = PA_sanitizeStockTrades_(PA_normalizeStockTrades_(stockRecs, tz, log), log);
  var futTrades = PA_normalizeFuturesTrades_(futRecs, tz, log);
  var divs = PA_normalizeDividends_(divRecs, tz, log);
  var divIndex = {};
  divs.dividends.forEach(function (d) { divIndex[d.date + '|' + Math.abs(d.amount)] = true; });
  var cashflows = PA_normalizeCashflows_(raw.cashflowRecords || [], tz, divIndex, log);

  var rollovers = PA_detectRollovers_(futTrades, settings, log);
  var episodes = PA_buildEpisodes_(stockTrades.concat(futTrades), rollovers, { dividends: divs.dividends, settings: settings, log: log, asOf: asOf });

  var book = PA_buildPriceBook_(raw.marketBars || []);
  var legacy = PA_readLegacyPositions_(raw, asOf);
  var manualPrices = legacy.manualFuturesPrices;
  var runSettings = {};
  Object.keys(settings).forEach(function (k) { runSettings[k] = settings[k]; });
  runSettings.asOf = asOf;

  var tags = raw.existingTags || {};
  var seenIds = {};
  var episodeRecords = episodes.map(function (ep) {
    var m = PA_computeEpisodeMetrics_(ep, book, asOf, runSettings);
    var rec = PA_episodeToRecord_(ep, m, runSettings);
    var t = tags[ep.id] || {};
    PA_TAG_FIELDS.forEach(function (f) { rec[f] = t[f] || ''; });
    seenIds[ep.id] = true;
    return rec;
  });
  episodeRecords.sort(function (a, b) {
    if (a['First Entry Date'] !== b['First Entry Date']) return a['First Entry Date'] < b['First Entry Date'] ? -1 : 1;
    return a['Episode ID'] < b['Episode ID'] ? -1 : 1;
  });
  var orphanTags = Object.keys(tags).filter(function (id) {
    var t = tags[id];
    return !seenIds[id] && PA_TAG_FIELDS.some(function (f) { return t[f]; });
  });
  if (orphanTags.length) {
    log.push({ level: 'WARN', message: orphanTags.length + ' 個 Episode 的手動標籤找不到對應 episode（可能因補登交易使 Episode ID 改變），已保留在 ' + PA_SHEET.TAGS, detail: orphanTags.slice(0, 10).join(', ') });
  }

  var nav = PA_buildNav_({
    book: book, stockTrades: stockTrades, futTrades: futTrades, dividends: divs.dividends, misc: divs.misc,
    cashflows: cashflows, settings: settings, asOf: asOf, manualFuturesPrices: manualPrices, log: log
  });
  var analytics = PA_buildAnalytics_(nav.rows, episodeRecords, settings);
  var holdings = PA_currentHoldings_(stockTrades, futTrades);
  var positions = PA_buildPositions_(holdings, book, asOf, legacy, manualPrices);

  return {
    asOf: asOf, log: log, stockTrades: stockTrades, futTrades: futTrades, dividends: divs, cashflows: cashflows,
    rollovers: rollovers, episodes: episodes, episodeRecords: episodeRecords, orphanTags: orphanTags,
    nav: nav, analytics: analytics, positions: positions, holdings: holdings, book: book
  };
}

/** NAV 起算日（與 PA_buildNav_ 相同規則）：設定值，否則最早的現金流 / 股利 / 交易日。 */
function PA_navStartDate_(result, settings) {
  if (settings.navStartDate) return settings.navStartDate;
  var dates = [];
  (result.cashflows || []).forEach(function (f) { dates.push(f.date); });
  ((result.dividends && result.dividends.dividends) || []).forEach(function (d) { dates.push(d.date); });
  ((result.dividends && result.dividends.misc) || []).forEach(function (d) { dates.push(d.date); });
  (result.stockTrades || []).forEach(function (t) { if (!t.excluded) dates.push(t.date); });
  (result.futTrades || []).forEach(function (t) { if (!t.excluded) dates.push(t.date); });
  dates = dates.filter(Boolean).sort();
  return dates.length ? dates[0] : '';
}

/** 既有持倉表 → 對帳用資料與期貨手動現價（key = 'TMF|202610'）。 */
function PA_readLegacyPositions_(raw, asOf) {
  var out = { stocks: {}, futures: {}, manualFuturesPrices: {} };
  if (raw.legacyStockPositionValues && raw.legacyStockPositionValues.length) {
    var vals = raw.legacyStockPositionValues;
    var headerRow = -1;
    for (var i = 0; i < Math.min(vals.length, 10); i++) {
      if (vals[i].some(function (c) { return String(c).trim() === '股票代號'; })) { headerRow = i; break; }
    }
    if (headerRow >= 0) {
      PA_rowsToObjects_(vals, PA_HEADER_ALIASES.stockUnrealized, headerRow).records.forEach(function (r) {
        var sym = PA_normalizeTicker_(r.symbol);
        var qty = PA_num_(r.qty);
        if (sym && qty > 0) out.stocks[sym] = { qty: qty, avgCost: PA_num_(r.avgCost) };
      });
    }
  }
  if (raw.legacyFuturesPositionValues && raw.legacyFuturesPositionValues.length) {
    PA_rowsToObjects_(raw.legacyFuturesPositionValues, PA_HEADER_ALIASES.futuresUnrealized).records.forEach(function (r) {
      var p = PA_resolveFuturesProduct_(r.product);
      if (!p) return;
      var cm = PA_resolveContractMonth_(r.contractMonth, r.product, asOf);
      var dir = String(r.side || '').indexOf('空') >= 0 ? 'short' : 'long';
      var key = PA_seriesKey_('Futures', p.code, cm);
      out.futures[key + '|' + dir] = { qty: PA_num_(r.qty), avgPrice: PA_num_(r.avgPrice) };
      var px = PA_num_(r.price);
      if (px > 0) out.manualFuturesPrices[key] = px;
    });
  }
  return out;
}


/**
 * Header mapping / schema helper（需求 二十一）。
 * 以表頭名稱找欄位，不寫死欄號；欄名不同時用 PA_HEADER_ALIASES 對應。
 */

function PA_normalizeHeader_(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/\s+/g, '')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .toLowerCase();
}

/** headerRow: 第一列陣列；aliases: { field: [名稱...] } → { field: colIndex }。 */
function PA_buildHeaderIndex_(headerRow, aliases) {
  var exact = {};
  var loose = {};
  (headerRow || []).forEach(function (h, i) {
    var name = String(h === null || h === undefined ? '' : h).trim();
    if (!name) return;
    if (exact[name] === undefined) exact[name] = i;
    var n = PA_normalizeHeader_(name);
    if (loose[n] === undefined) loose[n] = i;
  });
  var index = {};
  Object.keys(aliases).forEach(function (field) {
    var names = aliases[field];
    for (var k = 0; k < names.length; k++) {
      if (exact[names[k]] !== undefined) { index[field] = exact[names[k]]; return; }
    }
    for (var j = 0; j < names.length; j++) {
      var n = PA_normalizeHeader_(names[j]);
      if (loose[n] !== undefined) { index[field] = loose[n]; return; }
    }
  });
  return index;
}

function PA_missingFields_(index, required) {
  return required.filter(function (f) { return typeof index[f] !== 'number'; });
}

/**
 * values: getValues() 結果（含表頭列）。回傳物件陣列，每筆含 _row（試算表列號，1-based）。
 * headerRowOffset: 表頭所在的 values index（預設 0）。
 */
function PA_rowsToObjects_(values, aliases, headerRowOffset) {
  var h = headerRowOffset || 0;
  if (!values || values.length <= h) return { records: [], index: {} };
  var index = PA_buildHeaderIndex_(values[h], aliases);
  var records = [];
  for (var r = h + 1; r < values.length; r++) {
    var row = values[r];
    var rec = { _row: r + 1 };
    var hasValue = false;
    Object.keys(index).forEach(function (field) {
      var v = row[index[field]];
      rec[field] = v;
      if (v !== '' && v !== null && v !== undefined) hasValue = true;
    });
    if (hasValue) records.push(rec);
  }
  return { records: records, index: index };
}

/** 以表頭名稱讀取 → 物件陣列（新分頁用，表頭即欄位名稱）。 */
function PA_tableToObjects_(values) {
  if (!values || values.length < 1) return [];
  var headers = values[0].map(function (h) { return String(h || '').trim(); });
  var out = [];
  for (var r = 1; r < values.length; r++) {
    var obj = { _row: r + 1 };
    var hasValue = false;
    headers.forEach(function (h, i) {
      if (!h) return;
      obj[h] = values[r][i];
      if (values[r][i] !== '' && values[r][i] !== null && values[r][i] !== undefined) hasValue = true;
    });
    if (hasValue) out.push(obj);
  }
  return out;
}

/** 物件陣列 → 二維陣列（依 headers 順序）。null/undefined/NaN → ''。 */
function PA_objectsToRows_(objects, headers) {
  return objects.map(function (o) {
    return headers.map(function (h) {
      var v = o[h];
      if (v === null || v === undefined) return '';
      if (typeof v === 'number' && !isFinite(v)) return '';
      return v;
    });
  });
}


/**
 * 試算表讀寫（Apps Script 服務層）。
 * - 讀取：每個分頁一次 getValues()。
 * - 寫入：清空資料列後一次 setValues()，不逐格寫。
 * - 舊分頁（交易紀錄、期貨交易紀錄、股利紀錄、已實現損益…）只讀不寫。
 */

var PA_LOG_BUFFER_ = [];
var PA_LOG_MAX_ROWS = 3000;

var PA_FORMAT = {
  pct: '0.00%',
  money: '#,##0',
  num: '#,##0.00',
  price: '#,##0.00',
  date: 'yyyy-mm-dd',
  int: '0'
};

/** 前導 0 的代號（0050、00940）要以文字寫入，否則試算表會轉成數字。 */
function PA_cellValue_(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !isFinite(v))) return '';
  if (typeof v === 'string' && /^0\d+$/.test(v)) return "'" + v;
  return v;
}

function PA_ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function PA_tz_() {
  var ss = PA_ss_();
  return ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Taipei';
}

function PA_todayKey_() {
  return Utilities.formatDate(new Date(), PA_tz_(), 'yyyy-MM-dd');
}

function PA_nowText_() {
  return Utilities.formatDate(new Date(), PA_tz_(), 'yyyy-MM-dd HH:mm:ss');
}

function PA_toast_(message, title) {
  try { PA_ss_().toast(message, title || '投資分析', 8); } catch (e) { /* 無 UI（觸發器） */ }
}

/** 建立分頁（已存在則不動資料），確保第一列表頭。只補缺少的表頭，不覆蓋使用者新增的欄。 */
function PA_ensureSheet_(name, headers) {
  var ss = PA_ss_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (headers && headers.length) {
    var lastCol = Math.max(sheet.getLastColumn(), 1);
    var current = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });
    var isEmpty = current.every(function (h) { return !h; });
    if (isEmpty) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    } else {
      var missing = headers.filter(function (h) { return current.indexOf(h) < 0; });
      if (missing.length) sheet.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
    }
    var width = Math.max(sheet.getLastColumn(), headers.length);
    sheet.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#f1f3f4');
    if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
  }
  return sheet;
}

function PA_readValues_(name) {
  var sheet = PA_ss_().getSheetByName(name);
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) return [];
  return sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
}

function PA_readTable_(name) {
  return PA_tableToObjects_(PA_readValues_(name));
}

/**
 * 依 headers 寫入整張表（第一列表頭、第二列起資料）。
 * columnFormats: { header: 'pct'|'money'|... } 套用整欄格式。
 * 多出的舊資料列會被清除；表頭右側使用者自行加的欄位不動。
 */
function PA_writeTable_(name, headers, objects, columnFormats) {
  var sheet = PA_ensureSheet_(name, headers);
  var lastCol = sheet.getLastColumn();
  var currentHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });
  var cols = headers.map(function (h) { return currentHeaders.indexOf(h); });
  var width = Math.max.apply(null, cols) + 1;
  var oldRows = Math.max(sheet.getLastRow() - 1, 0);
  var out = objects.map(function (o) {
    var row = [];
    for (var c = 0; c < width; c++) row.push('');
    headers.forEach(function (h, i) {
      var v = o[h];
      row[cols[i]] = PA_cellValue_(v);
    });
    return row;
  });
  var contiguous = cols.every(function (c, i) { return c === i; });
  if (!contiguous) {
    // 使用者在中間插入了自訂欄：保留這些欄的既有值（同列號），避免被清空。
    var keep = oldRows ? sheet.getRange(2, 1, oldRows, width).getValues() : [];
    out.forEach(function (row, r) {
      for (var c = 0; c < width; c++) {
        if (cols.indexOf(c) < 0 && keep[r]) row[c] = keep[r][c];
      }
    });
  }
  if (oldRows > 0) sheet.getRange(2, 1, oldRows, width).clearContent();
  if (out.length) sheet.getRange(2, 1, out.length, width).setValues(out);
  if (columnFormats && out.length) {
    Object.keys(columnFormats).forEach(function (h) {
      var idx = headers.indexOf(h);
      if (idx < 0) return;
      var pattern = PA_FORMAT[columnFormats[h]] || columnFormats[h];
      sheet.getRange(2, cols[idx] + 1, out.length, 1).setNumberFormat(pattern);
    });
  }
  return sheet;
}

/** 在既有表最後追加列（Cashflows 種子用）。 */
function PA_appendObjects_(name, headers, objects) {
  if (!objects.length) return 0;
  var sheet = PA_ensureSheet_(name, headers);
  var currentHeaders = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function (h) { return String(h || '').trim(); });
  var width = currentHeaders.length;
  var rows = objects.map(function (o) {
    return currentHeaders.map(function (h) { return PA_cellValue_(o[h]); });
  });
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, width).setValues(rows);
  return rows.length;
}

/* ---------------- Config ---------------- */

/** Config 分頁：A:C 為設定（Key / Value / 說明），E 欄起為標的主檔（Symbol Master）。 */
function PA_ensureConfig_() {
  var sheet = PA_ensureSheet_(PA_SHEET.CONFIG, null);
  var values = sheet.getLastRow() ? sheet.getRange(1, 1, sheet.getLastRow(), 3).getValues() : [];
  if (!values.length || String(values[0][0]).trim() !== 'Key') {
    sheet.getRange(1, 1, 1, 3).setValues([['Key', 'Value', '說明']]);
    values = [['Key', 'Value', '說明']];
  }
  var existing = {};
  values.forEach(function (r) { if (r[0]) existing[String(r[0]).trim()] = true; });
  var missing = PA_DEFAULT_SETTINGS.filter(function (r) { return !existing[r[0]]; });
  if (missing.length) {
    var filledA = sheet.getRange('A1:A').getValues().filter(function (r) { return r[0] !== ''; }).length;
    sheet.getRange(filledA + 1, 1, missing.length, 3).setValues(missing);
  }
  var sym = sheet.getRange(1, 5, 1, PA_SYMBOL_HEADERS.length).getValues()[0];
  if (String(sym[0]).trim() !== PA_SYMBOL_HEADERS[0]) {
    sheet.getRange(1, 5, 1, PA_SYMBOL_HEADERS.length).setValues([PA_SYMBOL_HEADERS]);
  }
  sheet.getRange(1, 1, 1, 3 + 1 + PA_SYMBOL_HEADERS.length).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(1, 200);
  sheet.setColumnWidth(3, 360);
  return sheet;
}

function PA_readSettingsKv_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.CONFIG);
  var kv = {};
  if (!sheet || sheet.getLastRow() < 2) return kv;
  sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (r) {
    var k = String(r[0] || '').trim();
    if (k) kv[k] = r[1];
  });
  return kv;
}

function PA_loadSettings_(overrides) {
  var kv = PA_readSettingsKv_();
  var tz = PA_tz_();
  if (kv['NAV Start Date']) kv['NAV Start Date'] = PA_dateKey_(kv['NAV Start Date'], tz);
  return PA_parseSettings_(kv, overrides);
}

/** Symbol Master → { symbol: { name, market, assetType, yahoo, row } } */
function PA_readSymbolMaster_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.CONFIG);
  var out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  var values = sheet.getRange(2, 5, sheet.getLastRow() - 1, PA_SYMBOL_HEADERS.length).getValues();
  values.forEach(function (r, i) {
    var sym = PA_normalizeTicker_(r[0]);
    if (!sym) return;
    out[sym] = { name: r[1], market: String(r[2] || '').trim(), assetType: r[3], yahoo: String(r[4] || '').trim(), notes: r[5], row: i + 2 };
  });
  return out;
}

function PA_writeSymbolMaster_(master) {
  var sheet = PA_ensureConfig_();
  var syms = Object.keys(master).sort();
  var rows = syms.map(function (s) {
    var m = master[s];
    return ["'" + s, m.name || '', m.market || '', m.assetType || '', m.yahoo || '', m.notes || ''];
  });
  var old = Math.max(sheet.getLastRow() - 1, 0);
  if (old) sheet.getRange(2, 5, old, PA_SYMBOL_HEADERS.length).clearContent();
  if (rows.length) sheet.getRange(2, 5, rows.length, PA_SYMBOL_HEADERS.length).setValues(rows);
}

/* ---------------- 原始資料 ---------------- */

/** 讀取 PA_runPipeline_ 需要的所有原始資料。 */
function PA_readRaw_(settings) {
  var tz = PA_tz_();
  var marketRecords = PA_readTable_(PA_SHEET.MARKET);
  var bars = [];
  marketRecords.forEach(function (r) {
    var b = PA_recordToBar_(r, tz);
    if (b) bars.push(b);
  });
  return {
    tz: tz,
    asOf: settings.asOf,
    stockTradeValues: PA_readValues_(PA_LEGACY_SHEET.STOCK_TRADES),
    futuresTradeValues: PA_readValues_(PA_LEGACY_SHEET.FUTURES_TRADES),
    dividendValues: PA_readValues_(PA_LEGACY_SHEET.DIVIDENDS),
    cashflowRecords: PA_readTable_(PA_SHEET.CASHFLOWS),
    marketBars: bars,
    legacyStockPositionValues: PA_readValues_(PA_LEGACY_SHEET.UNREALIZED),
    legacyFuturesPositionValues: PA_readValues_(PA_LEGACY_SHEET.FUTURES_UNREALIZED),
    existingTags: PA_readTags_()
  };
}

/* ---------------- Episode 手動標籤 ---------------- */

/**
 * 標籤來源：
 * 1. _EpisodeTags（隱藏分頁，永久保存，含已找不到 episode 的孤兒標籤）
 * 2. TradeEpisodes 右側標籤欄（使用者實際編輯處；以此為準覆蓋 1）
 */
function PA_readTags_() {
  var tags = {};
  PA_readTable_(PA_SHEET.TAGS).forEach(function (r) {
    var id = String(r['Episode ID'] || '').trim();
    if (!id) return;
    var t = { _lastSeen: r['Last Seen'] };
    PA_TAG_FIELDS.forEach(function (f) { t[f] = r[f] || ''; });
    tags[id] = t;
  });
  PA_readTable_(PA_SHEET.EPISODES).forEach(function (r) {
    var id = String(r['Episode ID'] || '').trim();
    if (!id) return;
    var t = tags[id] || (tags[id] = {});
    PA_TAG_FIELDS.forEach(function (f) { t[f] = r[f] === undefined || r[f] === null ? '' : r[f]; });
  });
  return tags;
}

function PA_writeTags_(episodeRecords, existingTags, asOf) {
  var rows = [];
  var seen = {};
  episodeRecords.forEach(function (rec) {
    var id = rec['Episode ID'];
    seen[id] = true;
    var has = PA_TAG_FIELDS.some(function (f) { return rec[f]; });
    if (!has) return;
    var o = { 'Episode ID': id, 'Last Seen': asOf, 'Status': 'Active' };
    PA_TAG_FIELDS.forEach(function (f) { o[f] = rec[f]; });
    rows.push(o);
  });
  Object.keys(existingTags || {}).forEach(function (id) {
    if (seen[id]) return;
    var t = existingTags[id];
    if (!PA_TAG_FIELDS.some(function (f) { return t[f]; })) return;
    var o = { 'Episode ID': id, 'Last Seen': t._lastSeen || '', 'Status': 'Orphan（找不到對應 episode）' };
    PA_TAG_FIELDS.forEach(function (f) { o[f] = t[f]; });
    rows.push(o);
  });
  var sheet = PA_writeTable_(PA_SHEET.TAGS, PA_HEADERS.tags, rows, { 'Last Seen': 'date' });
  if (!sheet.isSheetHidden()) {
    try { sheet.hideSheet(); } catch (e) { /* 只剩一個可見分頁時無法隱藏 */ }
  }
}

/* ---------------- 下拉選單 ---------------- */

function PA_applyValidations_() {
  var ss = PA_ss_();
  var ep = ss.getSheetByName(PA_SHEET.EPISODES);
  if (ep) {
    var headers = ep.getRange(1, 1, 1, ep.getLastColumn()).getValues()[0].map(String);
    var map = { 'Entry Type': PA_TAG_OPTIONS.entryType, 'Exit Type': PA_TAG_OPTIONS.exitType, 'Market Regime': PA_TAG_OPTIONS.marketRegime, 'Thesis/Theme': PA_TAG_OPTIONS.thesis };
    Object.keys(map).forEach(function (h) {
      var c = headers.indexOf(h);
      if (c < 0) return;
      var rule = SpreadsheetApp.newDataValidation().requireValueInList(map[h], true).setAllowInvalid(true).build();
      ep.getRange(2, c + 1, Math.max(ep.getMaxRows() - 1, 1), 1).setDataValidation(rule);
      ep.getRange(1, c + 1).setBackground('#fff2cc');
    });
    var n = headers.indexOf('Notes');
    if (n >= 0) ep.getRange(1, n + 1).setBackground('#fff2cc');
  }
  var cf = ss.getSheetByName(PA_SHEET.CASHFLOWS);
  if (cf) {
    var ch = cf.getRange(1, 1, 1, cf.getLastColumn()).getValues()[0].map(String);
    var rows = Math.max(cf.getMaxRows() - 1, 1);
    var t = ch.indexOf('Type');
    if (t >= 0) cf.getRange(2, t + 1, rows, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(PA_CASHFLOW_TYPES, true).setAllowInvalid(false).build());
    var accounts = [PA_ACCOUNT.STOCK, PA_ACCOUNT.FUTURES];
    var a = ch.indexOf('Account');
    if (a >= 0) cf.getRange(2, a + 1, rows, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(accounts, true).setAllowInvalid(false).build());
    var ca = ch.indexOf('Counter Account');
    if (ca >= 0) cf.getRange(2, ca + 1, rows, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(accounts, true).setAllowInvalid(true).build());
    var d = ch.indexOf('Date');
    if (d >= 0) cf.getRange(2, d + 1, rows, 1).setNumberFormat(PA_FORMAT.date);
    var amt = ch.indexOf('Amount');
    if (amt >= 0) cf.getRange(2, amt + 1, rows, 1).setNumberFormat(PA_FORMAT.money);
  }
}

/* ---------------- System_Log ---------------- */

function PA_logLater_(job, level, message, detail) {
  PA_LOG_BUFFER_.push([PA_nowText_(), job || '', level || 'INFO', message || '', detail === undefined ? '' : String(detail).slice(0, 2000)]);
  if (level === 'ERROR') console.error(job + ' ' + message + ' ' + (detail || ''));
}

function PA_logEntries_(job, entries) {
  (entries || []).forEach(function (e) { PA_logLater_(job, e.level, e.message, e.detail); });
}

function PA_flushLog_() {
  if (!PA_LOG_BUFFER_.length) return;
  var sheet = PA_ensureSheet_(PA_SHEET.LOG, PA_HEADERS.log);
  var rows = PA_LOG_BUFFER_.splice(0, PA_LOG_BUFFER_.length);
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, PA_HEADERS.log.length).setValues(rows);
  var excess = sheet.getLastRow() - 1 - PA_LOG_MAX_ROWS;
  if (excess > 0) sheet.deleteRows(2, excess);
}


/**
 * 交易正規化：把 `交易紀錄`（股票）與 `期貨交易紀錄` 兩種 schema 轉成同一個標準格式。
 * 不修改原始資料；每筆保留來源列號以便稽核。
 *
 * 標準交易物件：
 * { uid, source, row, seq, date, time, assetClass('Stock'|'Futures'), assetType, symbol, rawSymbol,
 *   contractMonth, direction('long'|'short'), isOpen, side(+1 買 / -1 賣), qty, price, pointValue,
 *   fee, tax, amount, netCash, notes, isRollover(true|false|null), rolloverGroup,
 *   excluded, quality[] }
 */

function PA_parseStockSide_(value) {
  var n = Number(value);
  if (n === 1 || n === -1) return n;
  var s = String(value || '').trim().toUpperCase();
  if (['買', '買進', 'BUY', 'B'].indexOf(s) >= 0) return 1;
  if (['賣', '賣出', 'SELL', 'S'].indexOf(s) >= 0) return -1;
  return 0;
}

function PA_normalizeStockTrades_(records, tz, log) {
  var out = [];
  records.forEach(function (rec, i) {
    var symbol = PA_normalizeTicker_(rec.symbol);
    if (!symbol) return;
    var date = PA_dateKey_(rec.date, tz);
    var side = PA_parseStockSide_(rec.side);
    var qty = Math.abs(PA_num_(rec.qty));
    var price = PA_num_(rec.price);
    if (!date || !side || !(qty > 0) || !(price > 0)) {
      log.push({ level: 'WARN', message: '交易紀錄 第 ' + rec._row + ' 列資料不完整，已略過', detail: JSON.stringify([rec.date, rec.symbol, rec.side, rec.qty, rec.price]) });
      return;
    }
    var amount = PA_num_(rec.amount);
    if (!(amount > 0)) amount = qty * price;
    var fee = PA_numOr_(rec.fee, 0);
    var tax = PA_numOr_(rec.tax, 0);
    var netCash = PA_num_(rec.netCash);
    if (isNaN(netCash)) netCash = side > 0 ? -(amount + fee) : amount - fee - tax;
    out.push({
      uid: 'S' + rec._row,
      source: PA_LEGACY_SHEET.STOCK_TRADES,
      row: rec._row,
      seq: i,
      date: date,
      time: rec.time ? String(rec.time) : '',
      assetClass: 'Stock',
      assetType: PA_stockAssetType_(symbol),
      symbol: symbol,
      rawSymbol: symbol,
      name: rec.name ? String(rec.name) : '',
      contractMonth: '',
      direction: 'long',
      isOpen: side > 0,
      side: side,
      qty: qty,
      price: price,
      pointValue: 1,
      fee: fee,
      tax: tax,
      amount: amount,
      netCash: netCash,
      notes: rec.notes ? String(rec.notes) : '',
      isRollover: null,
      rolloverGroup: '',
      excluded: false,
      quality: []
    });
  });
  return PA_sortTrades_(out);
}

function PA_sortTrades_(trades) {
  return trades.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.time && b.time && a.time !== b.time) return a.time < b.time ? -1 : 1;
    return a.seq - b.seq;
  });
}

/**
 * 股票：重複輸入與超賣檢查（使用者回覆 Q1）。
 * - 賣出量超過持股，且同日已有「日期/代號/買賣/股數/價格」完全相同的成交 → 視為重複輸入，排除（含現金），記 log。
 * - 其他超賣 → 以持股數計算 episode，標記 Oversell，記 log。
 * - 不會超賣的相同成交 → 保留，只記 Possible Duplicate。
 */
function PA_sanitizeStockTrades_(trades, log) {
  var position = {};
  var seen = {};
  trades.forEach(function (t) {
    var sig = [t.date, t.symbol, t.side, t.qty, t.price].join('|');
    var dupOf = seen[sig];
    var pos = position[t.symbol] || 0;
    if (t.side < 0 && t.qty > pos + 1e-9) {
      if (dupOf) {
        t.excluded = true;
        t.quality.push('Duplicate excluded');
        log.push({ level: 'WARN', message: '交易紀錄 第 ' + t.row + ' 列疑似重複輸入（與第 ' + dupOf.row + ' 列相同且造成超賣），已排除於 episode 與 NAV', detail: sig });
        return;
      }
      t.quality.push('Oversell');
      t.effectiveQty = Math.max(0, pos);
      log.push({ level: 'WARN', message: '交易紀錄 第 ' + t.row + ' 列賣出 ' + t.qty + ' 股超過持股 ' + pos + ' 股', detail: sig });
    } else if (dupOf) {
      t.quality.push('Possible duplicate');
      log.push({ level: 'INFO', message: '交易紀錄 第 ' + t.row + ' 列與第 ' + dupOf.row + ' 列內容相同（未超賣，保留）', detail: sig });
    }
    if (!seen[sig]) seen[sig] = t;
    var q = t.side > 0 ? t.qty : -(t.effectiveQty !== undefined ? t.effectiveQty : t.qty);
    position[t.symbol] = Math.max(0, pos + q);
  });
  return trades;
}

function PA_resolveFuturesProduct_(raw) {
  var s = String(raw || '').trim();
  if (!s) return null;
  for (var i = 0; i < PA_FUTURES_PRODUCTS.length; i++) {
    var p = PA_FUTURES_PRODUCTS[i];
    for (var j = 0; j < p.patterns.length; j++) {
      if (p.patterns[j].test(s)) return p;
    }
  }
  return null;
}

/**
 * 契約月份 → 'YYYYMM'。
 * 原始資料只有月份（8/9/10）時，以交易日推定年份：月份 ≥ 交易月 → 同年，否則次年（近月合約可靠）。
 */
function PA_resolveContractMonth_(rawMonth, rawProduct, dateKey) {
  var s = String(rawMonth === null || rawMonth === undefined ? '' : rawMonth).trim();
  var m;
  if (PA_isDate_(rawMonth) && !isNaN(rawMonth.getTime())) {
    return rawMonth.getFullYear() + PA_pad2_(rawMonth.getMonth() + 1);
  }
  if ((m = s.match(/^(\d{4})[\/\-.]?(\d{1,2})$/)) && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    return m[1] + PA_pad2_(Number(m[2]));
  }
  var month = NaN;
  if (/^\d{1,2}(\.0+)?$/.test(s)) month = Number(s);
  if (!(month >= 1 && month <= 12)) {
    var suffix = String(rawProduct || '').match(/(\d{1,2})$/);
    if (suffix) month = Number(suffix[1]);
  }
  if (!(month >= 1 && month <= 12) || !dateKey) return '';
  var tradeYear = Number(dateKey.slice(0, 4));
  var tradeMonth = Number(dateKey.slice(5, 7));
  var year = month >= tradeMonth ? tradeYear : tradeYear + 1;
  return year + PA_pad2_(month);
}

function PA_normalizeFuturesAction_(value) {
  var s = String(value || '').trim().toUpperCase();
  var map = {
    '開多': 'OPEN_LONG', '多單進場': 'OPEN_LONG', '買進開倉': 'OPEN_LONG', 'OPEN_LONG': 'OPEN_LONG',
    '平多': 'CLOSE_LONG', '多單出場': 'CLOSE_LONG', '賣出平倉': 'CLOSE_LONG', 'CLOSE_LONG': 'CLOSE_LONG',
    '開空': 'OPEN_SHORT', '空單進場': 'OPEN_SHORT', '賣出開倉': 'OPEN_SHORT', 'OPEN_SHORT': 'OPEN_SHORT',
    '平空': 'CLOSE_SHORT', '空單出場': 'CLOSE_SHORT', '買進平倉': 'CLOSE_SHORT', 'CLOSE_SHORT': 'CLOSE_SHORT'
  };
  return map[s] || '';
}

function PA_normalizeFuturesTrades_(records, tz, log) {
  var out = [];
  records.forEach(function (rec, i) {
    if (!rec.product && !rec.contractMonth && !rec.action) return;
    var date = PA_dateKey_(rec.date, tz);
    var product = PA_resolveFuturesProduct_(rec.product);
    var action = PA_normalizeFuturesAction_(rec.action);
    var qty = Math.abs(PA_num_(rec.qty));
    var price = PA_num_(rec.price);
    var contractMonth = PA_resolveContractMonth_(rec.contractMonth, rec.product, date);
    var manualPv = PA_num_(rec.pointValue);
    var pointValue = manualPv > 0 ? manualPv : (product ? product.pointValue : NaN);
    if (!date || !product || !action || !(qty > 0) || !(price > 0) || !contractMonth || !(pointValue > 0)) {
      log.push({ level: 'WARN', message: '期貨交易紀錄 第 ' + rec._row + ' 列資料不完整或商品無法辨識，已略過', detail: JSON.stringify([rec.date, rec.product, rec.contractMonth, rec.action, rec.qty, rec.price]) });
      return;
    }
    var isLong = action === 'OPEN_LONG' || action === 'CLOSE_LONG';
    var isOpen = action === 'OPEN_LONG' || action === 'OPEN_SHORT';
    out.push({
      uid: 'F' + rec._row,
      source: PA_LEGACY_SHEET.FUTURES_TRADES,
      row: rec._row,
      seq: i,
      date: date,
      time: rec.time ? String(rec.time) : '',
      assetClass: 'Futures',
      assetType: 'Futures',
      symbol: product.code,
      rawSymbol: String(rec.product).trim(),
      name: product.name,
      contractMonth: contractMonth,
      direction: isLong ? 'long' : 'short',
      isOpen: isOpen,
      side: (action === 'OPEN_LONG' || action === 'CLOSE_SHORT') ? 1 : -1,
      action: action,
      qty: qty,
      price: price,
      pointValue: pointValue,
      fee: PA_numOr_(rec.fee, 0),
      tax: PA_numOr_(rec.tax, 0),
      amount: qty * price * pointValue,
      netCash: 0,
      notes: rec.notes ? String(rec.notes) : '',
      isRollover: PA_parseBool_(rec.isRollover),
      rolloverGroup: rec.rolloverGroup ? String(rec.rolloverGroup).trim() : '',
      excluded: false,
      quality: []
    });
  });
  return PA_sortTrades_(out);
}

/** 股利紀錄 → { dividends: [{date, symbol, amount, row}], misc: [{date, amount, description, row}] }。 */
function PA_normalizeDividends_(records, tz, log) {
  var dividends = [];
  var misc = [];
  records.forEach(function (rec) {
    var date = PA_dateKey_(rec.date, tz);
    var amount = PA_num_(rec.amount);
    if (!date || isNaN(amount) || amount === 0) return;
    var symbol = PA_normalizeTicker_(rec.symbol);
    if (symbol) {
      dividends.push({ date: date, symbol: symbol, amount: amount, row: rec._row });
    } else {
      misc.push({ date: date, amount: amount, description: String(rec.name || rec.notes || ''), row: rec._row });
    }
  });
  var byDate = function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; };
  dividends.sort(byDate);
  misc.sort(byDate);
  return { dividends: dividends, misc: misc };
}


/**
 * PA 純函式工具：日期 key、數字解析、統計。
 * 不使用任何 Apps Script 服務（Utilities 僅在存在時使用），可在 Node 測試。
 * 全系統以 'yyyy-MM-dd' 字串作為日期 key，避免時區造成日期錯位。
 */

function PA_pad2_(n) {
  return (n < 10 ? '0' : '') + n;
}

function PA_isDate_(value) {
  return Object.prototype.toString.call(value) === '[object Date]';
}

/** 任意日期輸入 → 'yyyy-MM-dd'；無法解析回傳 ''。 */
function PA_dateKey_(value, tz) {
  if (value === null || value === undefined || value === '') return '';
  if (PA_isDate_(value)) {
    if (isNaN(value.getTime())) return '';
    if (tz && typeof Utilities !== 'undefined') return Utilities.formatDate(value, tz, 'yyyy-MM-dd');
    return value.getFullYear() + '-' + PA_pad2_(value.getMonth() + 1) + '-' + PA_pad2_(value.getDate());
  }
  if (typeof value === 'number') {
    if (value > 20000 && value < 80000) {
      var d = new Date(Math.round((value - 25569) * 86400000));
      return d.getUTCFullYear() + '-' + PA_pad2_(d.getUTCMonth() + 1) + '-' + PA_pad2_(d.getUTCDate());
    }
    if (value > 19000101 && value < 21001231) return PA_dateKey_(String(value));
    return '';
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (m) return m[1] + '-' + PA_pad2_(Number(m[2])) + '-' + PA_pad2_(Number(m[3]));
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/);
  if (m) return (1911 + Number(m[1])) + '-' + PA_pad2_(Number(m[2])) + '-' + PA_pad2_(Number(m[3]));
  return '';
}

function PA_dayNum_(key) {
  var p = String(key).split('-');
  return Math.round(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) / 86400000);
}

function PA_keyFromDayNum_(n) {
  var d = new Date(n * 86400000);
  return d.getUTCFullYear() + '-' + PA_pad2_(d.getUTCMonth() + 1) + '-' + PA_pad2_(d.getUTCDate());
}

function PA_addDays_(key, days) {
  return PA_keyFromDayNum_(PA_dayNum_(key) + days);
}

function PA_daysBetween_(fromKey, toKey) {
  return PA_dayNum_(toKey) - PA_dayNum_(fromKey);
}

/** 0 = 週日 … 6 = 週六 */
function PA_weekday_(key) {
  return (PA_dayNum_(key) + 4) % 7;
}

/** 以週一為一週開始的 key。 */
function PA_weekKey_(key) {
  return PA_addDays_(key, -((PA_weekday_(key) + 6) % 7));
}

function PA_monthKey_(key) {
  return String(key).slice(0, 7);
}

function PA_monthEnd_(monthKey) {
  var y = Number(monthKey.slice(0, 4));
  var m = Number(monthKey.slice(5, 7));
  return PA_keyFromDayNum_(Math.round(Date.UTC(y, m, 1) / 86400000) - 1);
}

/** 列出 [fromKey, toKey] 涵蓋的所有 'yyyy-MM'。 */
function PA_monthsBetween_(fromKey, toKey) {
  var out = [];
  if (!fromKey || !toKey || fromKey > toKey) return out;
  var y = Number(fromKey.slice(0, 4));
  var m = Number(fromKey.slice(5, 7));
  var endY = Number(toKey.slice(0, 4));
  var endM = Number(toKey.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    out.push(y + '-' + PA_pad2_(m));
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

/** 解析數字：容許千分位、'+'、百分比字串；'', '-', '--', 'NULL', 'NA' → NaN。 */
function PA_num_(value) {
  if (typeof value === 'number') return value;
  if (value === null || value === undefined || typeof value === 'boolean') return NaN;
  var s = String(value).replace(/,/g, '').replace(/\s/g, '').trim();
  if (!s || s === '-' || s === '--' || s === '---' || /^(null|na|n\/a|x)$/i.test(s)) return NaN;
  var pct = false;
  if (s.charAt(s.length - 1) === '%') { pct = true; s = s.slice(0, -1); }
  var n = Number(s);
  if (isNaN(n)) return NaN;
  return pct ? n / 100 : n;
}

function PA_numOr_(value, fallback) {
  var n = PA_num_(value);
  return isNaN(n) ? fallback : n;
}

function PA_isFiniteNum_(value) {
  return typeof value === 'number' && isFinite(value);
}

function PA_safeDiv_(a, b) {
  if (!PA_isFiniteNum_(a) || !PA_isFiniteNum_(b) || b === 0) return null;
  return a / b;
}

function PA_round_(value, digits) {
  if (!PA_isFiniteNum_(value)) return value;
  var f = Math.pow(10, digits === undefined ? 2 : digits);
  return Math.round(value * f) / f;
}

function PA_clamp_(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function PA_validNums_(values) {
  return values.filter(function (v) { return PA_isFiniteNum_(v); });
}

function PA_sum_(values) {
  return PA_validNums_(values).reduce(function (a, b) { return a + b; }, 0);
}

function PA_mean_(values) {
  var v = PA_validNums_(values);
  return v.length ? PA_sum_(v) / v.length : null;
}

function PA_median_(values) {
  var v = PA_validNums_(values).slice().sort(function (a, b) { return a - b; });
  if (!v.length) return null;
  var mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function PA_parseBool_(value) {
  if (value === true || value === false) return value;
  var s = String(value === null || value === undefined ? '' : value).trim().toUpperCase();
  if (!s) return null;
  if (['TRUE', 'Y', 'YES', '1', '是', 'V'].indexOf(s) >= 0) return true;
  if (['FALSE', 'N', 'NO', '0', '否'].indexOf(s) >= 0) return false;
  return null;
}

function PA_colLetterToIndex_(letter) {
  var s = String(letter).trim().toUpperCase();
  var n = 0;
  for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
  return n - 1;
}

function PA_normalizeTicker_(value) {
  if (value === null || value === undefined) return '';
  var s = typeof value === 'number' ? String(value) : String(value).trim();
  if (!s || s === '0') return '';
  s = s.replace(/^'/, '').split('.')[0].trim();
  if (/^\d{1,3}$/.test(s)) s = ('0000' + s).slice(-4);
  return s.toUpperCase();
}

function PA_stockAssetType_(symbol) {
  return /^00/.test(symbol) ? 'ETF' : 'Stock';
}

/** 依 key 函式分組，保留原順序。 */
function PA_groupBy_(items, keyFn) {
  var map = {};
  var order = [];
  items.forEach(function (item) {
    var k = keyFn(item);
    if (!map[k]) { map[k] = []; order.push(k); }
    map[k].push(item);
  });
  return { map: map, keys: order };
}
