/**
 * 修正與規則（原 portfolio_overrides.gs）
 *
 * 這個檔案要排在「核心.gs」之後：它會先記下核心的原始函式（PF_orig_），再換成加上修正的版本。
 *
 * 內容
 *   1. 每次更新後重新套用統一格式
 *   2. 重算前同步入出金帳，並移除舊帳已改動而殘留的 Cashflows 列
 *   3. 持倉與策略 P 欄筆記改用股票代號對應，持股換列時不會錯位
 *   4. 修正 0050 列對比欄的 #NAME?
 *   5. 標籤下拉選單改為中文，保留表上已有的標籤值
 *   6. 入出金帳讀「入出金」分頁；分頁不存在時繼續讀已實現損益 Q:Z
 *   7. 戶頭餘額納入沒有股票代號的股利紀錄列（申購款、退手續費、折讓）
 *   8. 移除已實現損益 M:O 的重複月統計，月度數字以月度績效為準
 *   9. 分頁名稱對照見 PF_TAB
 *  10. 總覽（隱藏）只寫網站匯出要讀的數字：資產、績效、期貨、交易品質；匯出用 A 欄名稱找數字，改名前先改 PF_buildSnapshot_
 *  11. 進場類型、出場類型、市場狀態由價格規則自動判定；你的判斷填在回測明細的「自評進場／自評出場」，
 *      分析頁右側列出規則與自評的一致率和不一致的部位
 *  12. 股票名稱改查 Config 標的主檔（E:F），不再每列連 Yahoo；在交易紀錄／股利紀錄 B 欄輸入代號，
 *      C 欄自動帶出名稱（新代號只查 Yahoo 一次，存進主檔）
 *  13. 代號欄設為純文字，避免 0056 被存成 56
 *  14. 持倉與策略「現價」：GOOGLEFINANCE 抓不到（上櫃）時改用 MarketData_Daily 最新收盤，不用再手動填
 *      「今日漲跌百分比」同樣做法：抓不到時用 MarketData_Daily 最近兩個收盤算（單位：百分點）
 *  15. 輸入欄改下拉選單：交易紀錄買賣別改成「買進／賣出」（原本的 1／-1 一併換掉，I、J 欄公式同步改寫），
 *      代號從標的主檔選，期貨動作、入出金備註、Rules 分類與出場規則也都有選單。
 *      買賣別要搭配新版「核心.gs」才讀得懂，兩份檔案請一起更新。
 *  16. 期貨持倉沒有部位時自動隱藏分頁，有部位時再出現
 *  17. 每次重算後把總覽資料匯出成 JSON 推到 GitHub（github.io 總覽頁讀這份），內容沒變就不推。
 *      從選單「設定 GitHub 匯出」填 repo 和 token；token 只存在指令碼屬性，不會寫進試算表。
 *      匯出內容不含入出金備註（對象名稱）與交易備註。
 *  18. 程式不再改你調過的欄寬（分析、總覽、Config 寫入前記下欄寬，寫完還原）
 *  19. 每日排程拆成兩次執行：這次只更新損益表和抓收盤價，重算（和推送網站）交給 15 分鐘內的自動重算。
 *      原本三件事擠在同一次執行，偶爾超過 Google 的 6 分鐘上限被中斷，當天就沒有重算也沒有推送。
 *  20. 推送網站失敗（例：Google 暫時連不到 GitHub）時記下來，每 15 分鐘的自動檢查會只重推、不重算，
 *      最多重試 8 次（約 2 小時）；成功或內容沒變就停。連續失敗才需要手動「立即匯出總覽到 GitHub」。
 *  21. 網站多一格「今年以來（YTD）」：以去年最後一個交易日收盤為基準，報酬用 TWR、金額已扣掉入出金，
 *      另附 0050 與加權指數同期報酬
 *  22. 每日排程漏跑時自動補跑：Google 偶爾不觸發每日排程（例：12/21 整天沒跑）。平日過了排程時間 1.5 小時
 *      （預設 18:30）還沒抓到當天收盤，每 15 分鐘的自動檢查會自己補跑一次（一天最多 2 次），接著照常重算推送。
 *
 * 12～15 第一次安裝後，從選單「投資分析 → 一次性設定」執行一次。
 *
 * 所有名稱都以 PF_ 開頭，避免和核心撞名。
 */

var PF_STYLE = { header: '#356854', headerText: '#FFFFFF', sub: '#F1F3F4', up: '#FF0000', down: '#008000' };
var PF_FORMAT = { date: 'yyyy-mm-dd', money: '#,##0', price: '#,##0.00', pct: '0.00%', days: '0" 天"', int: '0' };
var PF_LEDGER_SHEET = '入出金';
var PF_UNREALIZED_LAST_ROW = 40;

PA_TAG_OPTIONS = {
  entryType: ['追高', '突破', '拉回', '趨勢中進場', '抄底/逆勢', '核心配置', '反手放空', '其他'],
  exitType: ['獲利了結', '高點回落', '跌破均線', '停損', '持有中', '其他'],
  marketRegime: ['多頭', '盤整', '空頭'],
  thesis: ['其他']
};

var PF_TAB = {
  DASHBOARD: '總覽',
  UNREALIZED: '持倉與策略',
  FUTURES_UNREALIZED: '期貨持倉',
  ANALYTICS: '分析',
  CUMULATIVE: '月度績效',
  EPISODES: '回測明細'
};

PA_WATCHED_SHEETS = PA_WATCHED_SHEETS
  .map(function (name) { return name === PA_SHEET.EPISODES ? PF_TAB.EPISODES : name; })
  .concat([PF_LEDGER_SHEET, PA_LEGACY_SHEET.REALIZED]);
PA_SHEET.DASHBOARD = PF_TAB.DASHBOARD;
PA_SHEET.ANALYTICS = PF_TAB.ANALYTICS;
PA_SHEET.EPISODES = PF_TAB.EPISODES;
PA_LEGACY_SHEET.UNREALIZED = PF_TAB.UNREALIZED;
PA_LEGACY_SHEET.FUTURES_UNREALIZED = PF_TAB.FUTURES_UNREALIZED;

var PF_orig_ = {
  rebuild: PA_rebuild_,
  trading: updateAllTradingData,
  futures: updateAllFuturesData,
  cumulative: updateCumulativeProfit_,
  validations: PA_applyValidations_,
  netTransfer: getNetTransfer_,
  dividendIndex: buildDividendIndex_,
  dashboard: PA_writeDashboard_,
  pipeline: PA_runPipeline_,
  analytics: PA_writeAnalytics_,
  dirtyCheck: PA_dirtyCheck
};

var PF_SELF_FIELDS = ['自評進場', '自評出場'];
PA_TAG_FIELDS = PA_TAG_FIELDS.concat(PF_SELF_FIELDS);
PA_HEADERS.episodes = PA_HEADERS.episodes.concat(PF_SELF_FIELDS);
PA_HEADERS.tags = PA_HEADERS.tags.concat(PF_SELF_FIELDS);

/* ---------------- 既有函式的包裝 ---------------- */

PA_rebuild_ = function () {
  try {
    PA_syncLegacyCashflows_();
  } catch (e) {
    PA_logLater_('Rebuild', 'WARN', 'Cashflows 同步失敗，以現有資料重算', e.message);
  }
  var result = PF_orig_.rebuild();
  PF_styleGenerated_();
  PF_toggleFuturesTab_();
  PF_exportSafely_();
  return result;
};

/** 先算一次取得 episodes，補上規則標籤後若有變動再算一次，分析頁的分組才會用到新標籤。 */
PA_runPipeline_ = function (raw, settings) {
  var result = PF_orig_.pipeline(raw, settings);
  var changed = 0;
  try {
    changed = PF_autoTag_(result.episodeRecords, raw.existingTags, raw.tz);
  } catch (e) {
    PA_logLater_('AutoTag', 'WARN', '自動標籤失敗，沿用現有標籤', e.message);
  }
  if (changed) {
    try {
      result = PF_orig_.pipeline(raw, settings);
    } catch (e) {
      PA_logLater_('AutoTag', 'WARN', '套用新標籤重算失敗，分析頁先用舊標籤', e.message);
    }
  }
  PF_applySelfTags_(result.episodeRecords, raw.existingTags);
  PF_lastEpisodes_ = result.episodeRecords;
  return result;
};

PA_writeAnalytics_ = function (analytics) {
  var args = arguments;
  PF_keepColumnWidths_(PA_SHEET.ANALYTICS, function () {
    PF_orig_.analytics.apply(null, args);
    try {
      PF_writeTagReview_(PF_lastEpisodes_ || []);
    } catch (e) {
      PA_logLater_('AutoTag', 'WARN', '標籤檢討表寫入失敗', e.message);
    }
  });
};

PA_writeDashboard_ = function (analytics, navRows, result) {
  PF_rememberAnalytics_(analytics);
  PF_keepColumnWidths_(PA_SHEET.DASHBOARD, function () {
    PF_orig_.dashboard(analytics, navRows, result);
    try {
      PF_writeOverview_(analytics, result);
    } catch (e) {
      PA_logLater_('Rebuild', 'WARN', '總覽排版失敗，先顯示原版內容', e.message);
    }
  });
};

/** 核心建立／補齊 Config 時會設 A、C 欄寬；保留使用者調過的寬度。 */
var PF_origEnsureConfig_ = PA_ensureConfig_;
PA_ensureConfig_ = function () {
  var args = arguments;
  return PF_keepColumnWidths_(PA_SHEET.CONFIG, function () { return PF_origEnsureConfig_.apply(null, args); });
};

/**
 * 執行 fn 前記下分頁每一欄的寬度，執行完把被改掉的欄寬改回來。
 * 分頁原本不存在（第一次建立）時不還原，用程式預設的寬度。
 */
function PF_keepColumnWidths_(name, fn) {
  var before = PA_ss_().getSheetByName(name);
  var widths = [];
  if (before) {
    for (var c = 1; c <= before.getMaxColumns(); c++) widths.push(before.getColumnWidth(c));
  }
  try {
    return fn();
  } finally {
    var sheet = before && PA_ss_().getSheetByName(name);
    if (sheet) {
      try {
        var max = Math.min(widths.length, sheet.getMaxColumns());
        for (var i = 0; i < max; i++) {
          if (sheet.getColumnWidth(i + 1) !== widths[i]) sheet.setColumnWidth(i + 1, widths[i]);
        }
      } catch (e) {
        PA_logLater_('Format', 'WARN', name + ' 欄寬還原失敗', e.message);
      }
    }
  }
}

/**
 * 每日排程（觸發器）：更新損益表、抓收盤價，標記「需要重算」後結束；
 * PA_dirtyCheck（每 15 分鐘）會在另一次執行重算並推送網站。
 * 一開始就先標記，這次執行就算被中斷，自動重算也會補上。
 * 從選單手動執行（沒有觸發事件）時照舊在同一次執行裡重算。
 */
PA_dailyUpdate = function (e) {
  var started = Date.now();
  var settings = PA_loadSettings_({ asOf: PA_todayKey_() });
  var weekday = PA_weekday_(settings.asOf);
  if (e && (weekday === 0 || weekday === 6)) return;
  PA_withLock_('DailyUpdate', function () {
    if (e) PA_markDirty_();
    if (e && settings.refreshLegacy) PA_refreshLegacySheets_();
    var budget = Math.max(60 * 1000, 4 * 60 * 1000 - (Date.now() - started));
    var summary = PA_updateMarketData_(settings, { budgetMs: budget });
    PF_noteDailyRan_(settings.asOf);
    if (summary.remaining > 0) {
      PA_scheduleContinuation_();
      PA_logLater_('DailyUpdate', 'INFO', '尚有 ' + summary.remaining + ' 個資料請求，已排程 1 分鐘後續跑', '');
    }
    if (e) {
      PA_markDirty_();
      PA_logLater_('DailyUpdate', 'INFO', '資料已更新，15 分鐘內自動重算並推送網站', '');
      return;
    }
    PA_rebuild_();
  }, 60000);
};

updateAllTradingData = function () {
  var notes = PF_readNotes_();
  PF_orig_.trading();
  PF_restoreNotes_(notes);
  PF_fixBenchmarkAlpha_();
  PF_clearMonthlyStats_();
  PF_styleRealized_();
  // 不在這裡匯出：每日排程跑完這段會接著重算，重算後才推，一天只推一次
};

updateAllFuturesData = function () {
  PF_orig_.futures();
  PF_styleFutures_();
  PF_toggleFuturesTab_();
};

updateCumulativeProfit_ = function (ss) {
  PF_orig_.cumulative(ss);
  PF_styleCumulative_();
};

PA_applyValidations_ = function () {
  PF_mergeExistingTags_();
  PF_orig_.validations();
  PF_selfTagValidations_();
};

getNetTransfer_ = function (realizedSheet) {
  var ledger = PF_ledgerSheet_();
  if (!ledger) return PF_orig_.netTransfer(realizedSheet);
  return PF_readLedgerTab_(ledger).reduce(function (sum, r) {
    return sum + (PA_num_(r.deposit) || 0) - (PA_num_(r.withdrawal) || 0);
  }, 0);
};

/** 既有函式略過沒有股票代號的列，戶頭餘額因此少計；個股股利歸屬不受影響。 */
buildDividendIndex_ = function (divSheet) {
  var index = PF_orig_.dividendIndex(divSheet);
  if (!divSheet || divSheet.getLastRow() < 2) return index;
  divSheet.getRange(2, 1, divSheet.getLastRow() - 1, 6).getValues().forEach(function (r) {
    var amount = Number(r[5] || 0);
    if (normalizeTicker_(r[1]) || !amount || isNaN(amount) || isNaN(new Date(r[0]).getTime())) return;
    index.total += amount;
  });
  return index;
};

/** 依舊帳重建同步：補上新列，移除舊帳已不存在的 L| 列；手動新增的 Cashflows 列不動。 */
PA_syncLegacyCashflows_ = function () {
  var settings = PA_loadSettings_({});
  var tz = PA_tz_();
  var ledger = PF_ledgerSheet_();
  var rows = ledger
    ? PF_readLedgerTab_(ledger)
    : PA_readLegacyLedger_(PA_readValues_(PA_LEGACY_SHEET.REALIZED), settings);
  var seed = PA_seedCashflowsFromLegacy_(rows, tz, '期貨');
  if (ledger) {
    seed.forEach(function (rec) {
      rec['Source'] = String(rec['Source']).replace(PA_LEGACY_SHEET.REALIZED, PF_LEDGER_SHEET);
    });
  }
  PA_ensureSheet_(PA_SHEET.CASHFLOWS, PA_HEADERS.cashflows);
  var removed = seed.length ? PF_removeStaleCashflows_(seed) : 0;
  var fresh = PA_newSeedRows_(seed, PA_readTable_(PA_SHEET.CASHFLOWS));
  PA_appendObjects_(PA_SHEET.CASHFLOWS, PA_HEADERS.cashflows, fresh);
  if (removed) PA_logLater_('SyncCashflows', 'INFO', 'Cashflows 移除 ' + removed + ' 筆舊帳已不存在的列', '');
  return fresh.length;
};

/**
 * 未實現損益的紅綠色：固定涵蓋到公式最後一列，不隨持股數變動。
 * 漲跌幅條件要先 ISNUMBER：沒有代號的列 G 是空字串，試算表把文字當成比任何數字大，
 * 不檢查的話「>= 9.5」會成立，空白列整列變紅。
 */
setUnrealizedConditionalFormats_ = function (sheet) {
  var rows = PF_UNREALIZED_LAST_ROW - 4;
  var col = function (c) { return sheet.getRange(5, c, rows, 1); };
  var quote = [col(6), col(7)];
  var pnl = [col(9), col(11), col(12), col(15)];
  var rule = function () { return SpreadsheetApp.newConditionalFormatRule(); };
  sheet.setConditionalFormatRules([
    rule().whenFormulaSatisfied('=AND(ISNUMBER($G5),$G5>=9.5)').setBackground(PF_STYLE.up).setFontColor('#FFFFFF').setBold(true).setRanges(quote).build(),
    rule().whenFormulaSatisfied('=AND(ISNUMBER($G5),$G5<=-9.5)').setBackground(PF_STYLE.down).setFontColor('#FFFFFF').setBold(true).setRanges(quote).build(),
    rule().whenFormulaSatisfied('=AND(ISNUMBER($G5),$G5>0,$G5<9.5)').setFontColor(PF_STYLE.up).setRanges(quote).build(),
    rule().whenNumberGreaterThan(0).setFontColor(PF_STYLE.up).setRanges(pnl).build(),
    rule().whenFormulaSatisfied('=AND(ISNUMBER($G5),$G5<0,$G5>-9.5)').setFontColor(PF_STYLE.down).setRanges(quote).build(),
    rule().whenNumberLessThan(0).setFontColor(PF_STYLE.down).setRanges(pnl).build()
  ]);
};

/* ---------------- 入出金 ---------------- */

function PF_ledgerSheet_() {
  return PA_ss_().getSheetByName(PF_LEDGER_SHEET);
}

/** 入出金分頁：A 日期、B 轉入、C 轉出、D 備註，第二列起為資料。 */
function PF_readLedgerTab_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var out = [];
  sheet.getRange(2, 1, last - 1, 4).getValues().forEach(function (r, i) {
    var dep = PA_num_(r[1]);
    var wd = PA_num_(r[2]);
    if (!(dep > 0) && !(wd > 0)) return;
    out.push({ row: i + 2, date: r[0], deposit: dep, withdrawal: wd, note: r[3] });
  });
  return out;
}

function PF_removeStaleCashflows_(seed) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.CASHFLOWS);
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  var keyCol = headers.indexOf('Source Key');
  if (keyCol < 0) return 0;
  var valid = {};
  seed.forEach(function (rec) { valid[rec['Source Key']] = true; });
  var keys = sheet.getRange(2, keyCol + 1, last - 1, 1).getValues();
  var removed = 0;
  for (var i = keys.length - 1; i >= 0; i--) {
    var key = String(keys[i][0] || '');
    if (key.indexOf('L|') === 0 && !valid[key]) {
      sheet.deleteRow(i + 2);
      removed++;
    }
  }
  return removed;
}

/* ---------------- 已實現損益 ---------------- */

/** 既有更新每次都會寫入 M:O 月統計，這裡清掉；不可刪欄，否則既有更新會寫到其他欄。 */
function PF_clearMonthlyStats_() {
  var sheet = PA_ss_().getSheetByName(PA_LEGACY_SHEET.REALIZED);
  if (sheet) sheet.getRange('M:O').clearContent();
}

/* ---------------- 未實現損益 ---------------- */

function PF_unrealizedSheet_() {
  return PA_ss_().getSheetByName(PA_LEGACY_SHEET.UNREALIZED);
}

function PF_readNotes_() {
  var sheet = PF_unrealizedSheet_();
  var rows = PF_UNREALIZED_LAST_ROW - 4;
  var codes = sheet.getRange(5, 1, rows, 1).getValues();
  var notes = sheet.getRange(5, 16, rows, 1).getValues();
  var map = {};
  codes.forEach(function (r, i) {
    var code = String(r[0] || '').trim();
    if (code && notes[i][0] !== '') map[code] = notes[i][0];
  });
  return map;
}

function PF_restoreNotes_(map) {
  var sheet = PF_unrealizedSheet_();
  var rows = PF_UNREALIZED_LAST_ROW - 4;
  var codes = sheet.getRange(5, 1, rows, 1).getValues();
  var used = {};
  var out = codes.map(function (r) {
    var code = String(r[0] || '').trim();
    if (code && map.hasOwnProperty(code)) {
      used[code] = true;
      return [map[code]];
    }
    return [''];
  });
  sheet.getRange(5, 16, rows, 1).setValues(out);
  Object.keys(map).forEach(function (code) {
    if (!used[code]) PA_logLater_('Legacy', 'INFO', code + ' 已不在持股中，筆記已移除', String(map[code]));
  });
  PA_flushLog_();
}

/** 既有更新用 setFormulas 寫入 "NA"，會變成 =NA 而顯示 #NAME?，這裡清掉。 */
function PF_fixBenchmarkAlpha_() {
  var sheet = PF_unrealizedSheet_();
  var rows = PF_UNREALIZED_LAST_ROW - 4;
  var range = sheet.getRange(5, 15, rows, 1);
  range.getFormulas().forEach(function (r, i) {
    if (String(r[0]).toUpperCase() === '=NA') sheet.getRange(5 + i, 15).setValue('');
  });
}

/* ---------------- 標籤 ---------------- */

function PF_mergeExistingTags_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.EPISODES);
  if (!sheet || sheet.getLastRow() < 2) return;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  var fields = { 'Entry Type': 'entryType', 'Exit Type': 'exitType', 'Market Regime': 'marketRegime', 'Thesis/Theme': 'thesis' };
  Object.keys(fields).forEach(function (header) {
    var c = headers.indexOf(header);
    if (c < 0) return;
    var key = fields[header];
    sheet.getRange(2, c + 1, sheet.getLastRow() - 1, 1).getValues().forEach(function (r) {
      var value = String(r[0] || '').trim();
      if (value && PA_TAG_OPTIONS[key].indexOf(value) < 0) PA_TAG_OPTIONS[key].push(value);
    });
  });
}

function PF_selfTagValidations_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.EPISODES);
  if (!sheet) return;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  var lists = { '自評進場': PA_TAG_OPTIONS.entryType, '自評出場': PA_TAG_OPTIONS.exitType };
  Object.keys(lists).forEach(function (h) {
    var c = headers.indexOf(h);
    if (c < 0) return;
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(lists[h], true).setAllowInvalid(true).build();
    sheet.getRange(2, c + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setDataValidation(rule);
    sheet.getRange(1, c + 1).setBackground('#fff2cc');
  });
}

/* ---------------- 規則標籤 ---------------- */

/**
 * 價格規則 v1（與 2026-10-28 補標的規則相同）
 *   進場：買在 20 日線上方 10% 以上 → 追高；不低於前 20 日最高收盤 99% → 突破；
 *         低於 60 日線且 20 日線下彎，或比 60 日高點低 15% 以上 → 抄底/逆勢；
 *         20 日線在 60 日線之上且距 20 日線 4% 內 → 拉回；其餘 → 趨勢中進場。ETF 一律核心配置。
 *   出場：淨損益為負 → 停損；平均出場價比持有期間高點低 15% 以上 → 高點回落；
 *         出場日收盤在 20 日線下、且前 5 個交易日內還收在線上 → 跌破均線（2026-11-12 修正：
 *         原本只看出場日在線下，進場時就在線下的部位也被標成跌破）；其餘 → 獲利了結。
 *         修正前標成跌破均線的部位會重新判定一次，判定後 Notes 加上「出場 v2」。
 *   市場：加權指數在 60 日線之上且 20 日線未下彎 → 多頭；在 60 日線之下且 20 日線下彎 → 空頭；其餘 → 盤整。
 * Notes 含「規則 v1」的列已判定過：進場類型與市場狀態不再改，出場類型在部位結束時補上。
 * 沒有這個字樣的列（手填的），原本的進出場類型先搬到自評欄，再改成規則判定。
 * 個股股價向 Yahoo 抓進場前 150 天（MarketData 只從進場當月開始）；期貨用加權指數。
 */
var PF_RULE = { MARK: '規則 v1', NOTE: '規則 v1（自動）', EXIT_MARK: '出場 v2', LOOKBACK_DAYS: 150 };
var PF_lastEpisodes_ = null;

/** 回傳變動筆數；抓不到股價的部位這次先跳過，下次重算再試。 */
function PF_autoTag_(records, tags, tz) {
  var ctx = null;
  var changed = 0;
  var skipped = [];
  (records || []).forEach(function (rec) {
    var id = rec['Episode ID'];
    if (!id) return;
    var t = tags[id] || (tags[id] = {});
    var note = String(t['Notes'] || '');
    if (note.indexOf(PF_RULE.MARK) < 0) {
      ctx = ctx || PF_ruleContext_(tz);
      var entry = PF_ruleEntry_(rec, ctx);
      if (!entry) { skipped.push(id); return; }
      if (t['Entry Type'] && !t['自評進場']) t['自評進場'] = t['Entry Type'];
      if (t['Exit Type'] && t['Exit Type'] !== '持有中' && !t['自評出場']) t['自評出場'] = t['Exit Type'];
      t['Entry Type'] = entry.type;
      t['Market Regime'] = entry.regime;
      t['Exit Type'] = '';
      t['Notes'] = [PF_RULE.NOTE, entry.note, note].filter(String).join('｜');
      changed++;
    }
    var exit = String(t['Exit Type'] || '');
    if (rec['Status'] !== 'Closed') {
      if (exit !== '持有中') { t['Exit Type'] = '持有中'; changed++; }
      return;
    }
    var notes = String(t['Notes'] || '');
    var recheck = exit === '跌破均線' && notes.indexOf(PF_RULE.EXIT_MARK) < 0;
    if (exit && exit !== '持有中' && !recheck) return;
    ctx = ctx || PF_ruleContext_(tz);
    var type = PF_ruleExit_(rec, ctx);
    if (!type) { skipped.push(id); return; }
    if (type === '跌破均線') t['Notes'] = notes + '｜' + PF_RULE.EXIT_MARK;
    if (type !== exit || t['Notes'] !== notes) changed++;
    t['Exit Type'] = type;
  });
  if (changed) PA_logLater_('AutoTag', 'INFO', '規則標籤更新 ' + changed + ' 處', '');
  if (skipped.length) PA_logLater_('AutoTag', 'WARN', '抓不到股價，下次重算再判定', skipped.join(', '));
  return changed;
}

function PF_applySelfTags_(records, tags) {
  (records || []).forEach(function (rec) {
    var t = tags[rec['Episode ID']] || {};
    PF_SELF_FIELDS.forEach(function (f) {
      if (rec[f] === undefined || rec[f] === null || rec[f] === '') rec[f] = t[f] || '';
    });
  });
}

function PF_ruleContext_(tz) {
  return { tz: tz, cache: {}, yahoo: PF_yahooSymbols_(), index: PF_indexCloses_(tz), buys: PF_firstBuyPrices_(tz) };
}

/** 回傳 { type, regime, note }；股價抓取失敗回傳 null。 */
function PF_ruleEntry_(rec, ctx) {
  var day = PF_dayKey_(rec['First Entry Date'], ctx.tz);
  var regime = PF_regime_(PF_upTo_(ctx.index, day));
  if (rec['Direction'] === 'Short') return { type: '反手放空', regime: regime, note: '空單；均線規則以多方設計' };
  if (rec['Asset Type'] === 'ETF') return { type: '核心配置', regime: regime, note: '' };
  var closes = PF_closesFor_(rec, day, ctx);
  if (!closes) return null;
  if (!closes.length) return { type: '其他', regime: regime, note: '抓不到進場前股價' };
  var price = rec['Asset Type'] === 'Futures' ? PF_num_(rec['Average Entry Price'])
    : (ctx.buys[rec['Symbol'] + '|' + day] || PF_num_(rec['Average Entry Price']));
  var note = closes.length < 60 ? '股價資料僅 ' + closes.length + ' 天，判定可信度低' : '';
  return { type: PF_entryType_(price, closes), regime: regime, note: note };
}

function PF_ruleExit_(rec, ctx) {
  var pnl = PF_num_(rec['Net P&L']);
  if (pnl < 0) return '停損';
  if (rec['Direction'] === 'Short') return '獲利了結';
  var avgExit = PF_num_(rec['Average Exit Price']);
  var high = PF_num_(rec['Episode High']);
  if (avgExit <= high * 0.85) return '高點回落';
  var closes = PF_closesFor_(rec, PF_dayKey_(rec['Last Exit Date'], ctx.tz), ctx);
  if (!closes) return null;
  return PF_brokeMa20_(closes) ? '跌破均線' : '獲利了結';
}

/** 出場日收盤在 20 日線下，且前 5 個交易日內還有收在 20 日線上的一天；一直在線下不算跌破。 */
function PF_brokeMa20_(closes) {
  var n = closes.length;
  var ma = function (i) { return PF_avg_(closes.slice(i - 19, i + 1)); };
  if (n < 21 || closes[n - 1] >= ma(n - 1)) return false;
  for (var i = Math.max(19, n - 6); i < n - 1; i++) {
    if (closes[i] >= ma(i)) return true;
  }
  return false;
}

/** closes：到進場日（含）為止的每日收盤，舊到新。 */
function PF_entryType_(price, closes) {
  var n = closes.length;
  var ma20 = PF_avgLast_(closes, 20);
  var ma60 = PF_avgLast_(closes, 60);
  var ma20Before = n >= 25 ? PF_avg_(closes.slice(n - 25, n - 5)) : NaN;
  var high20 = n >= 2 ? Math.max.apply(null, closes.slice(Math.max(0, n - 21), n - 1)) : NaN;
  var high60 = Math.max.apply(null, closes.slice(Math.max(0, n - 60)));
  if (price > ma20 * 1.1) return '追高';
  if (price >= high20 * 0.99) return '突破';
  if ((price < ma60 && ma20 < ma20Before) || price <= high60 * 0.85) return '抄底/逆勢';
  if (ma20 >= ma60 && Math.abs(price / ma20 - 1) <= 0.04) return '拉回';
  return '趨勢中進場';
}

function PF_regime_(closes) {
  var n = closes.length;
  if (!n) return '';
  var last = closes[n - 1];
  var ma20 = PF_avgLast_(closes, 20);
  var ma60 = PF_avgLast_(closes, 60);
  var ma20Before = n >= 25 ? PF_avg_(closes.slice(n - 25, n - 5)) : NaN;
  if (last > ma60 && ma20 >= ma20Before) return '多頭';
  if (last < ma60 && ma20 < ma20Before) return '空頭';
  return '盤整';
}

/** 期貨用加權指數；個股與 ETF 向 Yahoo 抓。失敗回傳 null。 */
function PF_closesFor_(rec, day, ctx) {
  if (rec['Asset Type'] === 'Futures') return PF_upTo_(ctx.index, day);
  var symbol = String(rec['Symbol']);
  var ysym = ctx.yahoo[symbol] || symbol + '.TW';
  var from = Utilities.formatDate(new Date(new Date(day + 'T12:00:00+08:00').getTime() - PF_RULE.LOOKBACK_DAYS * 86400000), ctx.tz, 'yyyy-MM-dd');
  var key = ysym + '|' + from + '|' + day;
  if (!ctx.cache.hasOwnProperty(key)) ctx.cache[key] = PF_yahooCloses_(ysym, from, day, ctx.tz);
  var bars = ctx.cache[key];
  return bars ? PF_upTo_(bars, day) : null;
}

function PF_yahooCloses_(ysym, fromKey, toKey, tz) {
  var p1 = Math.floor(new Date(fromKey + 'T00:00:00+08:00').getTime() / 1000);
  var p2 = Math.floor(new Date(toKey + 'T23:59:59+08:00').getTime() / 1000);
  var url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ysym) +
    '?period1=' + p1 + '&period2=' + p2 + '&interval=1d';
  try {
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var r = JSON.parse(res.getContentText()).chart.result;
    if (!r || !r[0] || !r[0].timestamp) return [];
    var close = r[0].indicators.quote[0].close;
    var out = [];
    r[0].timestamp.forEach(function (ts, i) {
      if (typeof close[i] === 'number' && isFinite(close[i])) {
        out.push([Utilities.formatDate(new Date(ts * 1000), tz, 'yyyy-MM-dd'), close[i]]);
      }
    });
    return out;
  } catch (e) {
    return null;
  }
}

/** Config 的代號表：Yahoo Symbol 空白時，上櫃加 .TWO、其餘加 .TW。 */
function PF_yahooSymbols_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.CONFIG);
  var map = {};
  if (!sheet || sheet.getLastRow() < 2) return map;
  sheet.getRange(2, 5, sheet.getLastRow() - 1, 5).getValues().forEach(function (r) {
    var symbol = String(r[0] || '').trim();
    if (!symbol) return;
    map[symbol] = String(r[4] || '').trim() || symbol + (String(r[2]) === 'TPEx' ? '.TWO' : '.TW');
  });
  return map;
}

function PF_indexCloses_(tz) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.MARKET);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var out = [];
  sheet.getRange(2, 1, sheet.getLastRow() - 1, 8).getValues().forEach(function (r) {
    var close = PF_num_(r[7]);
    if (String(r[1]) === 'TAIEX' && isFinite(close)) out.push([PF_dayKey_(r[0], tz), close]);
  });
  return out.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
}

/** 交易紀錄裡每檔第一天買進的均價（key = 代號|日期），用來代表進場價。 */
function PF_firstBuyPrices_(tz) {
  var sheet = PA_ss_().getSheetByName(PA_LEGACY_SHEET.STOCK_TRADES);
  var sums = {};
  if (!sheet || sheet.getLastRow() < 2) return {};
  sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues().forEach(function (r) {
    var qty = PF_num_(r[4]);
    var price = PF_num_(r[5]);
    if (!(r[0] instanceof Date) || PA_parseStockSide_(r[3]) !== 1 || !(qty > 0) || !(price > 0)) return;
    var key = String(r[1]).trim() + '|' + PF_dayKey_(r[0], tz);
    var s = sums[key] || (sums[key] = { amount: 0, qty: 0 });
    s.amount += qty * price;
    s.qty += qty;
  });
  var out = {};
  Object.keys(sums).forEach(function (k) { out[k] = sums[k].amount / sums[k].qty; });
  return out;
}

/** 分析頁 J 欄起：規則與自評的一致率，以及不一致的已結束部位。 */
function PF_writeTagReview_(records) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.ANALYTICS);
  if (!sheet) return;
  var col = 10;
  sheet.getRange(1, col, 60, 6).clear();
  var closed = records.filter(function (r) { return r['Status'] === 'Closed'; });
  var stat = function (ruleField, selfField) {
    var rated = closed.filter(function (r) { return r[selfField]; });
    var same = rated.filter(function (r) { return r[selfField] === r[ruleField]; }).length;
    return [same, rated.length, rated.length ? same / rated.length : '—'];
  };
  var rows = [
    ['標籤檢討：規則 vs 自評（已結束部位）', '', '', ''],
    ['項目', '一致', '有自評', '一致率'],
    ['進場類型'].concat(stat('Entry Type', '自評進場')),
    ['出場類型'].concat(stat('Exit Type', '自評出場'))
  ];
  sheet.getRange(1, col, rows.length, 4).setValues(rows);
  sheet.getRange(3, col + 3, 2, 1).setNumberFormat(PF_FORMAT.pct);
  PF_paintHeader_(sheet.getRange(2, col, 1, 4));
  sheet.getRange(1, col).setFontWeight('bold');

  var diff = closed.filter(function (r) {
    return (r['自評進場'] && r['自評進場'] !== r['Entry Type']) || (r['自評出場'] && r['自評出場'] !== r['Exit Type']);
  }).slice(0, 40);
  var head = ['不一致的部位', '規則進場', '自評進場', '規則出場', '自評出場', 'Net P&L'];
  var body = diff.map(function (r) {
    return [r['Episode ID'], r['Entry Type'], r['自評進場'], r['Exit Type'], r['自評出場'], PF_num_(r['Net P&L'])];
  });
  if (!body.length) body = [['尚無：在回測明細的「自評進場／自評出場」填你的判斷，重算後會在這裡比對', '', '', '', '', '']];
  sheet.getRange(6, col, 1, head.length).setValues([head]);
  PF_paintHeader_(sheet.getRange(6, col, 1, head.length));
  sheet.getRange(7, col, body.length, head.length).setValues(body);
  sheet.getRange(7, col + 5, body.length, 1).setNumberFormat(PF_FORMAT.money);
}

function PF_upTo_(bars, day) {
  var out = [];
  for (var i = 0; i < bars.length && bars[i][0] <= day; i++) out.push(bars[i][1]);
  return out;
}

function PF_avg_(xs) {
  return xs.length ? xs.reduce(function (a, b) { return a + b; }, 0) / xs.length : NaN;
}

function PF_avgLast_(xs, k) {
  return PF_avg_(xs.slice(Math.max(0, xs.length - k)));
}

function PF_num_(v) {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined || String(v).trim() === '') return NaN;
  var n = Number(String(v).replace(/,/g, ''));
  return isFinite(n) ? n : NaN;
}

function PF_dayKey_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}

/* ---------------- 格式 ---------------- */

function PF_setFormats_(sheet, firstRow, specs) {
  var rows = sheet.getMaxRows() - firstRow + 1;
  if (rows < 1) return;
  specs.forEach(function (s) {
    sheet.getRange(firstRow, s[0], rows, s[1] - s[0] + 1).setNumberFormat(s[2]);
  });
}

function PF_paintHeader_(range) {
  range.setBackground(PF_STYLE.header).setFontColor(PF_STYLE.headerText)
    .setFontWeight('bold').setHorizontalAlignment('center');
}

function PF_styleRealized_() {
  var sheet = PA_ss_().getSheetByName(PA_LEGACY_SHEET.REALIZED);
  if (!sheet) return;
  var f = PF_FORMAT;
  PF_setFormats_(sheet, 2, [
    [1, 1, f.date], [4, 4, f.money], [5, 5, f.price], [6, 8, f.money], [9, 9, f.price],
    [10, 10, f.money], [11, 11, f.pct], [12, 12, f.days]
  ]);
}

function PF_styleFutures_() {
  var f = PF_FORMAT;
  var open = PA_ss_().getSheetByName(PA_LEGACY_SHEET.FUTURES_UNREALIZED);
  if (open) {
    PF_paintHeader_(open.getRange(1, 1, 1, open.getLastColumn()));
    PF_setFormats_(open, 2, [[4, 4, f.money], [5, 6, f.price], [7, 9, f.money], [10, 10, f.date]]);
  }
  var closed = PA_ss_().getSheetByName('期貨已實現損益');
  if (closed) {
    PF_paintHeader_(closed.getRange(1, 1, 1, closed.getLastColumn()));
    PF_setFormats_(closed, 2, [
      [1, 1, f.date], [5, 5, f.money], [6, 7, f.price], [8, 12, f.money], [13, 13, f.pct],
      [14, 14, f.money], [15, 15, f.days], [16, 19, f.money], [20, 21, f.pct]
    ]);
  }
}

function PF_styleCumulative_() {
  var sheet = PA_ss_().getSheetByName(PF_TAB.CUMULATIVE);
  if (!sheet) return;
  var f = PF_FORMAT;
  PF_paintHeader_(sheet.getRange(1, 14, 1, 12));
  PF_setFormats_(sheet, 2, [
    [14, 15, f.int], [17, 18, f.money], [19, 19, f.pct], [20, 21, f.money],
    [22, 22, f.pct], [23, 24, f.money], [25, 25, f.pct]
  ]);
}

/** Analytics、Dashboard 每次重算會清空重畫，TradeEpisodes 表頭也會被改回灰底，這裡統一蓋回。 */
function PF_styleGenerated_() {
  var ss = PA_ss_();
  var episodes = ss.getSheetByName(PA_SHEET.EPISODES);
  if (episodes) PF_paintHeader_(episodes.getRange(1, 1, 1, episodes.getLastColumn()));
  PF_repaintBars_(ss.getSheetByName(PA_SHEET.ANALYTICS), '#e8f0fe', true);
  PF_repaintBars_(ss.getSheetByName(PA_SHEET.DASHBOARD), '#f1f3f4', false);
}

function PF_repaintBars_(sheet, sourceColor, isSection) {
  if (!sheet || sheet.getLastRow() < 1) return;
  var width = isSection ? sheet.getLastColumn() : 4;
  var colors = sheet.getRange(1, 1, sheet.getLastRow(), 1).getBackgrounds();
  colors.forEach(function (r, i) {
    if (String(r[0]).toLowerCase() !== sourceColor) return;
    sheet.getRange(i + 1, 1, 1, width).setBackground(PF_STYLE.header).setFontColor(PF_STYLE.headerText);
  });
}

/* ---------------- 總覽 ---------------- */
/** 期貨每口占用保證金 ≈ 名目 × 這個比例；有券商公告值時可調整。 */
var PF_FUTURES_MARGIN_RATE = 0.06;

var PF_OVERVIEW = { PERF_ROW: 17, FUTURES_ROW: 25, QUALITY_ROW: 30, RECENT_ROW: 36, ACTION_COL: 6, ACTION_MAX_ROW: 40 };

/** 第 5 列的 B 欄是 NAV：持倉與策略!V2 讀這格算部位上限，不能移動。 */
function PF_writeOverview_(a, result) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.DASHBOARD);
  var p = a.performance;
  var layout = PF_OVERVIEW;
  sheet.getRange(1, 1, 60, 11).clear();
  sheet.getRange(1, 1, 60, 11).setFontFamily('Arial').setFontSize(10);
  sheet.getRange('A1').setValue('總覽').setFontSize(14).setFontWeight('bold');
  sheet.getRange('A2')
    .setValue('績效資料截至 ' + (p.asOf || '—') + '｜這頁供網站匯出讀取（持倉與策略 V2 也讀 B5）｜重算於 ' + PA_nowText_())
    .setFontColor('#5f6368');

  PF_writeOverviewBlock_(sheet, 4, ['資產', '數值', '說明'], PF_assetRows_(p));
  PF_writeOverviewBlock_(sheet, layout.PERF_ROW, ['績效（時間加權）', '報酬', '損益／超額'], PF_performanceRows_(p));
  PF_writeOverviewBlock_(sheet, layout.FUTURES_ROW, ['期貨', '數值', ''], PF_futuresRows_());
  PF_writeOverviewBlock_(sheet, layout.QUALITY_ROW, ['交易品質', '數值', ''], PF_qualityRows_(a));
  sheet.getRange(layout.FUTURES_ROW + 1, 2).setHorizontalAlignment('left');
  sheet.getRange(layout.QUALITY_ROW + 4, 2).setHorizontalAlignment('left');
  sheet.setHiddenGridlines(true);
}

function PF_assetRows_(p) {
  var f = PF_FORMAT;
  var hold = "'" + PF_TAB.UNREALIZED + "'!";
  var fut = "'" + PF_TAB.FUTURES_UNREALIZED + "'!";
  var legs = fut + 'D2:D,' + fut + 'F2:F,' + fut + 'G2:G';
  var gross = 'IFERROR(SUMPRODUCT(' + legs + '),0)';
  var net = 'IFERROR(SUMPRODUCT(' + legs + ',IF(REGEXMATCH(' + fut + 'C2:C&"","空|Short|賣"),-1,1)),0)';
  return [
    ['淨值 NAV', p.currentNav, f.money, '截至 ' + (p.asOf || '—')],
    ['股票市值', '=' + hold + 'H2', f.money],
    ['現金（戶頭餘額）', '=' + hold + 'N2', f.money],
    ['期貨權益數', '=IFERROR(LOOKUP(9E+99,NAV_History!E2:E),0)+SUM(' + fut + 'H2:H)', f.money, '保證金餘額＋未實現'],
    ['期貨占用保證金', '=ROUND(' + gross + '*' + PF_FUTURES_MARGIN_RATE + ',0)', f.money, '名目 × ' + Math.round(PF_FUTURES_MARGIN_RATE * 100) + '% 估計'],
    ['可動用現金', '=B7+B8-B9', f.money, '戶頭＋期貨可出金'],
    ['現金占 NAV', '=IFERROR(B10/B5,"")', f.pct, '不訂固定現金比例'],
    ['資金水位', '=IFERROR(B6/(B6+B10),"")', f.pct, '股票 ÷（股票＋可動用現金）'],
    ['總曝險／NAV', '=IFERROR((B6+' + net + ')/B5,"")', f.pct, '="期貨名目 "&TEXT(' + net + ',"#,##0")'],
    ['股票未實現損益', '=' + hold + 'I2', f.money],
    ['累積已實現損益', "=LOOKUP(9E+99,'" + PF_TAB.CUMULATIVE + "'!X2:X)", f.money, '含期貨']
  ];
}

function PF_performanceRows_(p) {
  var f = PF_FORMAT;
  return [
    ['本週', p.weekReturn, f.pct, p.weekPnl, f.money],
    ['本月', p.monthReturn, f.pct, p.monthPnl, f.money],
    ['累積', p.cumulativeReturn, f.pct],
    ['0050 累積（含息）', p.etfCumulative, f.pct, p.excessEtf, f.pct],
    ['加權指數累積', p.indexCumulative, f.pct, p.excessIndex, f.pct],
    ['最大回撤／目前回撤', p.drawdown.maxDrawdown, f.pct, p.drawdown.currentDrawdown, f.pct]
  ];
}

function PF_futuresRows_() {
  var f = PF_FORMAT;
  var open = "'" + PF_TAB.FUTURES_UNREALIZED + "'!";
  return [
    ['未平倉部位',
      '=IFERROR(TEXTJOIN("、",TRUE,FILTER(' + open + 'A2:A&" "&' + open + 'C2:C&" "&' + open + 'D2:D&" 口",' + open + 'A2:A<>"")),"無未平倉")'],
    ['未實現損益', '=SUM(' + open + 'H2:H)', f.money],
    ['累積已實現損益', "=SUM('" + PF_TAB.CUMULATIVE + "'!T2:T)", f.money]
  ];
}

function PF_qualityRows_(a) {
  var f = PF_FORMAT;
  var q = a.quality;
  return [
    ['平均獲利捕捉率', q.avgCapture, f.pct],
    ['進場／出場效率（越低越好）', q.avgEntryEff, f.pct, q.avgExitEff, f.pct],
    ['平均 MAE／MFE', q.avgMaeAmount, f.money, q.avgMfeAmount, f.money],
    ['優先改善', PA_verdict_(q)]
  ];
}

/** rows：[標籤, 值, 格式, 第二欄的值, 第二欄的格式]；沒給格式的是文字或說明。 */
function PF_writeOverviewBlock_(sheet, row, head, rows) {
  PF_paintHeader_(sheet.getRange(row, 1, 1, 3).setValues([head]));
  var clean = function (v) {
    return v === null || v === undefined || (typeof v === 'number' && !isFinite(v)) ? '—' : v;
  };
  var values = rows.map(function (r) { return [r[0], clean(r[1]), r.length > 3 ? clean(r[3]) : '']; });
  var formats = rows.map(function (r) { return ['General', r[2] || 'General', r[4] || 'General']; });
  var range = sheet.getRange(row + 1, 1, rows.length, 3);
  range.setNumberFormats(formats);
  range.setValues(values);
  sheet.getRange(row + 1, 2, rows.length, 2).setHorizontalAlignment('right');
}

/** 換檔後手動執行一次：在執行記錄確認修正已生效，並立即套用格式。 */
function PF_selfCheck() {
  var wrapped = PA_rebuild_ !== PF_orig_.rebuild && updateAllTradingData !== PF_orig_.trading;
  Logger.log(wrapped ? 'OK：修正已生效' : '失敗：「修正與規則.gs」要排在「核心.gs」之後');
  if (!wrapped) return;
  PF_styleRealized_();
  PF_styleFutures_();
  PF_styleCumulative_();
  setUnrealizedConditionalFormats_(PF_unrealizedSheet_());
  PA_applyValidations_();
  PF_styleGenerated_();
}

/* ---------------- 選單 ---------------- */

/** 核心的 onOpen 會叫 PA_addMenu_；這裡多加一個「一次性設定」。 */
PA_addMenu_ = function (ui) {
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
    .addSeparator()
    .addItem('一次性設定（名稱、代號、現價、下拉選單）', 'PF_setupOnce')
    .addItem('設定 GitHub 匯出', 'PF_setupGitHubExport')
    .addItem('立即匯出總覽到 GitHub', 'PF_exportNow')
    .addToUi();
};

/* ---------------- 一次性設定 ---------------- */

/** 12～15 的一次性設定：可以重複執行，結果相同。 */
function PF_setupOnce() {
  PA_withLock_('Setup', function () {
    var steps = [
      ['代號欄設為純文字', PF_setSymbolColumnsText_],
      ['股票名稱改查主檔', PF_migrateNameFormulas_],
      ['上櫃現價／漲跌幅自動帶入', PF_writePriceFormulas_],
      ['輸入欄改下拉選單', PF_setupInputs_]
    ];
    var report = steps.map(function (step) {
      try {
        return step[0] + '：' + step[1]();
      } catch (e) {
        PA_logLater_('Setup', 'ERROR', step[0] + ' 失敗', e.message);
        return step[0] + '：失敗（' + e.message + '）';
      }
    });
    PA_logLater_('Setup', 'INFO', report.join('；'), '');
    PA_toast_(report.join('\n'), '一次性設定完成');
  });
}

/* ---------------- 股票名稱 ---------------- */

var PF_NAME_SHEETS = [PA_LEGACY_SHEET.STOCK_TRADES, PA_LEGACY_SHEET.DIVIDENDS];   // B 欄代號、C 欄名稱
var PF_PENDING_NAME = '（名稱更新中）';

function PF_nameFormula_(row) {
  return '=XLOOKUP(TO_TEXT(B' + row + '),' + PA_SHEET.CONFIG + '!$E:$E,' + PA_SHEET.CONFIG + '!$F:$F,"' + PF_PENDING_NAME + '")';
}

/** 主檔沒有、或主檔沒有名稱的代號：向 Yahoo 查一次並寫進主檔。查不到的先不寫，下次再試。 */
function PF_ensureNames_(tickers) {
  var master = PA_readSymbolMaster_();
  var need = [];
  tickers.forEach(function (t) {
    var sym = PA_normalizeTicker_(t);
    if (!/^[0-9A-Z]{4,6}$/.test(sym) || need.indexOf(sym) >= 0) return;
    if (!master[sym] || !String(master[sym].name || '').trim()) need.push(sym);
  });
  if (!need.length) return 0;

  var sheet = PA_ensureConfig_();
  var names = fetchChineseNames_(need);   // 核心函式：Yahoo + 6 小時快取
  var lastRow = sheet.getRange('E:E').getValues().filter(function (r) { return String(r[0]).trim() !== ''; }).length;
  var appended = [];
  var found = 0;
  need.forEach(function (sym) {
    var name = String(names[sym] || '');
    if (!name || /失敗|待定|無法/.test(name)) return;
    found++;
    if (master[sym]) sheet.getRange(master[sym].row, 6).setValue(name);
    else appended.push(["'" + sym, name, '', PA_stockAssetType_(sym), '', '']);
  });
  if (appended.length) sheet.getRange(lastRow + 1, 5, appended.length, PA_SYMBOL_HEADERS.length).setValues(appended);
  PA_logLater_('Names', found === need.length ? 'INFO' : 'WARN',
    '標的主檔補名稱 ' + found + '/' + need.length + ' 筆', need.join(', '));
  return found;
}

function PF_codesIn_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 2, sheet.getLastRow() - 1, 1).getValues().map(function (r) { return r[0]; });
}

/** 補齊主檔名稱，再把 C 欄的 =GETCHINESENAME(Bn) 換成查主檔的公式；手打的文字（申購款、退手續費…）不動。 */
function PF_migrateNameFormulas_() {
  var ss = PA_ss_();
  var sheets = PF_NAME_SHEETS.map(function (n) { return ss.getSheetByName(n); }).filter(Boolean);
  var codes = [];
  sheets.forEach(function (sh) { codes = codes.concat(PF_codesIn_(sh)); });
  PF_ensureNames_(codes);
  SpreadsheetApp.flush();

  var replaced = 0;
  sheets.forEach(function (sheet) {
    if (sheet.getLastRow() < 2) return;
    var range = sheet.getRange(2, 3, sheet.getLastRow() - 1, 1);
    var formulas = range.getFormulas();
    var values = range.getValues();
    var hit = false;
    var out = formulas.map(function (r, i) {
      if (/^=GETCHINESENAME\(\s*B\d+\s*\)$/i.test(r[0])) { replaced++; hit = true; return [PF_nameFormula_(i + 2)]; }
      return [r[0] || values[i][0]];
    });
    if (hit) range.setValues(out);
  });
  return '換掉 ' + replaced + ' 格 GETCHINESENAME';
}

/** 在 B 欄輸入代號：補主檔名稱；C 欄空白就填查表公式。 */
function PF_onEditName_(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (PF_NAME_SHEETS.indexOf(sheet.getName()) < 0) return;
  var r0 = e.range.getRow();
  var r1 = r0 + e.range.getNumRows() - 1;
  var c0 = e.range.getColumn();
  if (c0 > 2 || c0 + e.range.getNumColumns() - 1 < 2 || r1 < 2) return;
  var start = Math.max(2, r0);
  var n = r1 - start + 1;
  var codes = sheet.getRange(start, 2, n, 1).getValues();
  PF_ensureNames_(codes.map(function (r) { return r[0]; }));
  var names = sheet.getRange(start, 3, n, 1);
  var formulas = names.getFormulas();
  var values = names.getValues();
  var changed = false;
  var out = codes.map(function (r, i) {
    if (String(r[0]).trim() && !formulas[i][0] && values[i][0] === '') {
      changed = true;
      return [PF_nameFormula_(start + i)];
    }
    return [formulas[i][0] || values[i][0]];
  });
  if (changed) names.setValues(out);
}

/** 已安裝的 onEdit 觸發器呼叫的就是這個名字，不用重裝觸發器。 */
var PF_origOnEdit_ = PA_onEditInstallable;
PA_onEditInstallable = function (e) {
  PF_origOnEdit_(e);
  try {
    PF_onEditName_(e);
    PA_flushLog_();
  } catch (err) {
    console.error(err);
  }
};

/* ---------------- 代號欄設為純文字 ---------------- */

function PF_symbolRanges_() {
  return [
    [PA_LEGACY_SHEET.STOCK_TRADES, 'B2:B'],
    [PA_LEGACY_SHEET.DIVIDENDS, 'B2:B'],
    [PF_TAB.UNREALIZED, 'A5:A' + PF_UNREALIZED_LAST_ROW],
    ['Rules', 'A2:A'],
    [PA_SHEET.CONFIG, 'E2:E']
  ];
}

/** 只改格式不改值。 */
function PF_setSymbolColumnsText_() {
  var ss = PA_ss_();
  var done = 0;
  PF_symbolRanges_().forEach(function (x) {
    var sheet = ss.getSheetByName(x[0]);
    if (!sheet) return;
    sheet.getRange(x[1]).setNumberFormat('@');
    done++;
  });
  return done + ' 個欄位';
}

/* ---------------- 持倉與策略：現價 ---------------- */

/**
 * 上市股照舊用 GOOGLEFINANCE（盤中延遲約 20 分鐘）；GOOGLEFINANCE 抓不到的上櫃股，
 * 改用 MarketData_Daily 的最新收盤（每日排程從櫃買中心／Yahoo 抓），所以顯示的是最近一個交易日收盤。
 * 核心更新只寫 A:E，F 欄公式固定在列上；手打的價格會留在原列，持股換列時就對錯股票，這裡一併換成公式。
 */
function PF_priceFormula_(row) {
  var md = PA_SHEET.MARKET + '!';
  return '=IF($A' + row + '="",0,IFERROR(GOOGLEFINANCE("TPE:"&$A' + row + ',"price"),' +
    'INDEX(SORT(FILTER({' + md + '$A$2:$A,' + md + '$H$2:$H},TO_TEXT(' + md + '$B$2:$B)=TO_TEXT($A' + row + '),' +
    'ISNUMBER(' + md + '$H$2:$H)),1,FALSE),1,2)))';
}

/** 今日漲跌百分比（G 欄，百分點）：GOOGLEFINANCE changepct；抓不到時用 MarketData_Daily 最近兩個收盤。 */
function PF_changeFormula_(row) {
  var md = PA_SHEET.MARKET + '!';
  return '=IF($A' + row + '="","",IFERROR(GOOGLEFINANCE("TPE:"&$A' + row + ',"changepct"),' +
    'IFERROR(LET(c,CHOOSECOLS(SORT(FILTER({' + md + '$A$2:$A,' + md + '$H$2:$H},TO_TEXT(' + md + '$B$2:$B)=TO_TEXT($A' + row + '),' +
    'ISNUMBER(' + md + '$H$2:$H)),1,FALSE),2),ROUND((INDEX(c,1)/INDEX(c,2)-1)*100,2)),"")))';
}

function PF_writePriceFormulas_() {
  var sheet = PF_unrealizedSheet_();
  if (!sheet) return '找不到分頁';
  var rows = PF_UNREALIZED_LAST_ROW - 4;
  var range = sheet.getRange(5, 6, rows, 2);   // F 現價、G 今日漲跌百分比
  var values = range.getValues();
  var manual = range.getFormulas().filter(function (r, i) { return !r[0] && values[i][0] !== ''; }).length;
  var out = [];
  for (var i = 0; i < rows; i++) out.push([PF_priceFormula_(5 + i), PF_changeFormula_(5 + i)]);
  range.setFormulas(out);
  sheet.getRange(5, 6, rows, 1).setNumberFormat(PF_FORMAT.price);
  return '公式 ' + rows + ' 列（現價＋漲跌幅；取代手填價格 ' + manual + ' 格）';
}

/* ---------------- 15. 輸入欄下拉選單 ---------------- */

var PF_SIDE = { BUY: '買進', SELL: '賣出' };
var PF_FUTURES_ACTIONS = ['開多', '平多', '開空', '平空'];
var PF_RULE_OPTIONS = ['無', '固定價', '季線', '年線', 'MA5', 'MA10', 'MA20', 'MA60', 'MA120', '期限', '系統參考'];
var PF_CATEGORY_OPTIONS = ['核心', '衛星'];

function PF_setupInputs_() {
  var steps = [
    ['買賣別', PF_migrateTradeSides_],
    ['代號', PF_symbolDropdowns_],
    ['期貨動作', function () { return PF_listDropdown_(PA_LEGACY_SHEET.FUTURES_TRADES, 4, PF_FUTURES_ACTIONS, true, '期貨動作'); }],
    ['入出金備註', PF_ledgerDropdown_],
    ['Rules', PF_rulesDropdowns_]
  ];
  return steps.map(function (step) {
    try {
      return step[1]();
    } catch (e) {
      PA_logLater_('Setup', 'WARN', step[0] + ' 下拉選單設定失敗', e.message);
      return step[0] + ' 失敗（' + e.message + '）';
    }
  }).filter(String).join('、');
}

/** 核心要先換成新版，否則 17:00 的現貨更新會把「買進／賣出」當成無效列。 */
function PF_coreReadsTextSide_() {
  return String(PF_orig_.trading).indexOf('PA_parseStockSide_') >= 0;
}

/** 交易紀錄 D 欄 1／-1 → 買進／賣出，I、J 欄公式同步改寫，再把欄位改成下拉選單。 */
function PF_migrateTradeSides_() {
  if (!PF_coreReadsTextSide_()) return '買賣別未轉換（核心.gs 還是舊版，請先換新版再執行一次）';
  var sheet = PA_ss_().getSheetByName(PA_LEGACY_SHEET.STOCK_TRADES);
  if (!sheet) return '';
  var last = sheet.getLastRow();
  var changedSides = 0, changedFormulas = 0;
  if (last >= 2) {
    var width = Math.min(sheet.getLastColumn(), 11);
    var range = sheet.getRange(2, 1, last - 1, width);
    var formulas = range.getFormulas();
    var values = range.getValues();
    var sides = values.map(function (r, i) {
      if (formulas[i][3]) return [formulas[i][3]];
      var n = Number(r[3]);
      if (r[3] !== '' && n === 1) { changedSides++; return [PF_SIDE.BUY]; }
      if (r[3] !== '' && n === -1) { changedSides++; return [PF_SIDE.SELL]; }
      return [r[3]];
    });
    if (changedSides) sheet.getRange(2, 4, sides.length, 1).setValues(sides);
    for (var c = 0; c < width; c++) {
      if (c === 3) continue;
      var col = formulas.map(function (r) { return r[c]; });
      var next = col.map(PF_rewriteSideFormula_);
      var diff = next.some(function (f, i) { return f !== col[i]; });
      if (!diff) continue;
      next.forEach(function (f, i) { if (f !== col[i]) changedFormulas++; });
      // 沒有公式的格子保留原值，只換有公式的格子
      var colValues = values.map(function (r, i) { return [next[i] || r[c]]; });
      sheet.getRange(2, c + 1, colValues.length, 1).setValues(colValues);
    }
  }
  var how = PF_setTableDropdown_(sheet, '買賣別', [PF_SIDE.BUY, PF_SIDE.SELL]);
  return '買賣別改成買進／賣出 ' + changedSides + ' 格、改寫公式 ' + changedFormulas + ' 格（' + how + '）';
}

/** D5=1 → OR(D5=1,D5="買進")；D5=-1 → OR(D5=-1,D5="賣出")。已改過的公式不再改。 */
function PF_rewriteSideFormula_(f) {
  if (!f || f.indexOf(PF_SIDE.BUY) >= 0 || f.indexOf(PF_SIDE.SELL) >= 0) return f;
  return f
    .replace(/\bD(\d+)\s*=\s*-1(?![\d.])/gi, function (m, r) { return 'OR(D' + r + '=-1,D' + r + '="' + PF_SIDE.SELL + '")'; })
    .replace(/\bD(\d+)\s*=\s*1(?![\d.])/gi, function (m, r) { return 'OR(D' + r + '=1,D' + r + '="' + PF_SIDE.BUY + '")'; });
}

/**
 * 交易紀錄是「表格」，欄位有型別（買賣別原本是數字）。先用 Sheets API 把欄型別改成下拉選單；
 * API 不能用時退回一般資料驗證。回傳採用的方式。
 */
function PF_setTableDropdown_(sheet, header, options) {
  try {
    var meta = PF_sheetsApi_('get', '?fields=sheets(properties(sheetId),tables(tableId,columnProperties))');
    var hit = null;
    (meta.sheets || []).forEach(function (s) {
      if (s.properties.sheetId !== sheet.getSheetId()) return;
      (s.tables || []).forEach(function (t) {
        (t.columnProperties || []).forEach(function (c) { if (c.columnName === header) hit = { table: t, col: c }; });
      });
    });
    if (hit) {
      var cols = hit.table.columnProperties.map(function (c) {
        if (c !== hit.col) return c;
        return {
          columnIndex: c.columnIndex,
          columnName: c.columnName,
          columnType: 'DROPDOWN',
          dataValidationRule: { condition: { type: 'ONE_OF_LIST', values: options.map(function (v) { return { userEnteredValue: v }; }) } }
        };
      });
      PF_sheetsApi_('post', ':batchUpdate', { requests: [{ updateTable: { table: { tableId: hit.table.tableId, columnProperties: cols }, fields: 'columnProperties' } }] });
      return '表格欄型別改為下拉選單';
    }
  } catch (e) {
    PA_logLater_('Setup', 'WARN', '表格欄型別無法用 API 修改，改用資料驗證', e.message);
  }
  var col = PF_headerIndex_(sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0], header);
  if (col < 0) return '找不到「' + header + '」欄';
  try {
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build();
    sheet.getRange(2, col + 1, sheet.getMaxRows() - 1, 1).setDataValidation(rule);
    return '資料驗證';
  } catch (e2) {
    return '請手動：表格「' + header + '」欄標題 → 編輯欄類型 → 下拉式選單';
  }
}

function PF_sheetsApi_(method, path, body) {
  var options = {
    method: method,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  };
  if (body) { options.contentType = 'application/json'; options.payload = JSON.stringify(body); }
  var res = UrlFetchApp.fetch('https://sheets.googleapis.com/v4/spreadsheets/' + PA_ss_().getId() + path, options);
  if (res.getResponseCode() >= 300) throw new Error('Sheets API ' + res.getResponseCode() + '：' + res.getContentText().slice(0, 300));
  return JSON.parse(res.getContentText() || '{}');
}

/** 代號從標的主檔選；允許輸入主檔沒有的新代號（輸入後會自動查名稱並加進主檔）。 */
function PF_symbolDropdowns_() {
  var config = PA_ss_().getSheetByName(PA_SHEET.CONFIG);
  if (!config) return '';
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInRange(config.getRange('E2:E'), true)
    .setAllowInvalid(true)
    .setHelpText('從標的主檔選；新代號直接輸入，名稱會自動帶出')
    .build();
  var n = 0;
  PF_NAME_SHEETS.forEach(function (name) {
    var sheet = PA_ss_().getSheetByName(name);
    if (!sheet) return;
    try {
      sheet.getRange(2, 2, sheet.getMaxRows() - 1, 1).setDataValidation(rule);
      n++;
    } catch (e) {
      PA_logLater_('Setup', 'WARN', name + ' 代號下拉選單設定失敗', e.message);
    }
  });
  return n ? '代號下拉 ' + n + ' 張表' : '';
}

function PF_listDropdown_(sheetName, col, options, allowInvalid, label, fromRow, toRow) {
  var sheet = PA_ss_().getSheetByName(sheetName);
  if (!sheet) return '';
  var first = fromRow || 2;
  var rows = (toRow || sheet.getMaxRows()) - first + 1;
  if (rows < 1) return '';
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(!!allowInvalid).build();
  sheet.getRange(first, col, rows, 1).setDataValidation(rule);
  return label;
}

/** 入出金 D 欄：選單用表上已出現過的備註，新的備註仍可直接輸入。 */
function PF_ledgerDropdown_() {
  var sheet = PF_ledgerSheet_();
  if (!sheet || sheet.getLastRow() < 2) return '';
  var seen = {};
  var options = [];
  sheet.getRange(2, 4, sheet.getLastRow() - 1, 1).getValues().forEach(function (r) {
    var v = String(r[0] || '').trim();
    if (v && !seen[v]) { seen[v] = true; options.push(v); }
  });
  if (!options.length) return '';
  return PF_listDropdown_(sheet.getName(), 4, options.slice(0, 500), true, '入出金備註');
}

/** Rules：A1 補上「代號」，分類與出場規則改下拉，說明區塊不動。 */
function PF_rulesDropdowns_() {
  var sheet = PA_ss_().getSheetByName('Rules');
  if (!sheet) return '';
  if (!String(sheet.getRange('A1').getValue()).trim()) sheet.getRange('A1').setValue('代號');
  var colA = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 2), 1).getValues();
  var helpRow = 0;
  colA.forEach(function (r, i) { if (!helpRow && String(r[0]).trim() === '說明') helpRow = i + 1; });
  var lastInput = (helpRow || sheet.getMaxRows() + 1) - 1;
  if (lastInput < 2) return '';
  PF_listDropdown_('Rules', 3, PF_CATEGORY_OPTIONS, false, '', 2, lastInput);
  PF_listDropdown_('Rules', 4, PF_RULE_OPTIONS, true, '', 2, lastInput);
  colA.forEach(function (r, i) {
    if (String(r[0]).trim() !== '注意') return;
    var cell = sheet.getRange(i + 1, 2);
    var text = String(cell.getValue());
    if (text.indexOf('單引號') >= 0) {
      cell.setValue('代號欄已設為純文字，直接輸入 0050 即可。持倉與策略的 Q、T、W、AD 到 AH 欄會讀這張表。');
    }
  });
  return 'Rules 分類／出場規則';
}

/** 數字或 null（PF_num_ 回傳 NaN，JSON 需要 null）。 */
function PF_n_(v) {
  var n = PF_num_(v);
  return isFinite(n) ? n : null;
}

function PF_headerIndex_(headers, key) {
  var exact = -1, prefix = -1;
  headers.forEach(function (h, i) {
    var s = String(h || '').trim();
    if (exact < 0 && s === key) exact = i;
    if (prefix < 0 && s.indexOf(key) === 0) prefix = i;
  });
  return exact >= 0 ? exact : prefix;
}

/* ---------------- 16. 期貨持倉沒有部位時隱藏 ---------------- */

function PF_toggleFuturesTab_() {
  try {
    var sheet = PA_ss_().getSheetByName(PF_TAB.FUTURES_UNREALIZED);
    if (!sheet) return;
    var last = sheet.getLastRow();
    var hasRows = last >= 2 && sheet.getRange(2, 1, last - 1, 1).getValues().some(function (r) { return String(r[0]).trim(); });
    if (hasRows && sheet.isSheetHidden()) sheet.showSheet();
    if (!hasRows && !sheet.isSheetHidden()) sheet.hideSheet();
  } catch (e) {
    PA_logLater_('Futures', 'WARN', '期貨持倉分頁顯示切換失敗', e.message);
  }
}

/* ---------------- 17. 匯出總覽 JSON 到 GitHub ---------------- */

var PF_EXPORT = {
  SCHEMA: 1,
  PROP_HASH: 'PF_EXPORT_HASH',
  PROP_ANALYTICS: 'PF_EXPORT_ANALYTICS',
  GH_REPO: 'PF_GH_REPO',
  GH_TOKEN: 'PF_GH_TOKEN',
  GH_BRANCH: 'PF_GH_BRANCH',
  GH_PATH: 'PF_GH_PATH',
  PROP_RETRY: 'PF_EXPORT_RETRY',
  RETRY_MAX: 8,                    // 失敗後最多自動重試幾次（每 15 分鐘一次）
  RETRY_GAP_MS: 10 * 60 * 1000,    // 距離上次失敗至少隔這麼久才重試
  RECENT: 10
};

/** 重算時記下績效與交易品質；現貨更新（沒有重算）時也能匯出。 */
function PF_rememberAnalytics_(a) {
  try {
    var keep = { performance: a.performance, quality: a.quality, verdict: PA_verdict_(a.quality) };
    PropertiesService.getDocumentProperties().setProperty(PF_EXPORT.PROP_ANALYTICS, JSON.stringify(PF_clean_(keep)));
  } catch (e) {
    PA_logLater_('Export', 'WARN', '績效暫存失敗', e.message);
  }
}

var PF_skipAutoExport_ = false;

function PF_hasAnalytics_() {
  return !!PropertiesService.getDocumentProperties().getProperty(PF_EXPORT.PROP_ANALYTICS);
}

/**
 * 給自動流程用：沒設定 GitHub 時直接略過，失敗只寫 Log，不影響重算。
 * 還沒重算過（沒有績效暫存）時也略過，避免推出績效全空的資料。
 */
function PF_exportSafely_() {
  try {
    if (PF_skipAutoExport_ || !PF_ghConfig_()) return;
    if (!PF_hasAnalytics_()) {
      PA_logLater_('Export', 'INFO', '還沒有績效資料，等下次重算後再匯出', '');
      return;
    }
    PF_exportSnapshot_(false);
  } catch (e) {
    PA_logLater_('Export', 'WARN', '總覽匯出失敗' + (PF_exportRetryState_() ? '，15 分鐘後自動重試' : ''), e.message);
  }
}

/** 選單：不管內容有沒有變都推一次；還沒有績效資料時先重算一次。 */
function PF_exportNow() {
  if (!PF_ghConfig_()) {
    PA_toast_('還沒設定 GitHub：先執行「設定 GitHub 匯出」', '匯出總覽');
    return;
  }
  var msg = PA_withLock_('Export', function () {
    if (!PF_hasAnalytics_()) {
      PA_toast_('第一次匯出：先重新計算分析，約需 1 分鐘', '匯出總覽');
      PF_skipAutoExport_ = true;
      try { PA_rebuild_(); } finally { PF_skipAutoExport_ = false; }
    }
    return PF_exportSnapshot_(true);
  });
  if (msg) PA_toast_(msg, '匯出總覽');
}

function PF_exportSnapshot_(force, isRetry) {
  SpreadsheetApp.flush();
  var snap = PF_buildSnapshot_();
  var body = JSON.stringify(snap);
  var hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    body.replace(/"generatedAt":"[^"]*",/, ''), Utilities.Charset.UTF_8));
  var props = PropertiesService.getDocumentProperties();
  if (!force && props.getProperty(PF_EXPORT.PROP_HASH) === hash) {
    PF_clearExportRetry_();
    return '內容沒變，未推送';
  }
  var where;
  try {
    where = PF_pushToGitHub_(body, '總覽資料 ' + (snap.asOf || ''));
  } catch (e) {
    PF_noteExportFailure_(e, isRetry);
    throw e;
  }
  props.setProperty(PF_EXPORT.PROP_HASH, hash);
  PF_clearExportRetry_();
  PA_logLater_('Export', 'INFO', '總覽已推送到 ' + where, Math.round(body.length / 1024) + ' KB');
  return '已推送到 ' + where;
}

/* ---------------- 20. 推送失敗自動重試 ---------------- */

/** 重試狀態：{ n: 已失敗次數, at: 最後一次失敗的毫秒時間, err: 錯誤訊息 }；沒有待重試時為 null。 */
function PF_exportRetryState_() {
  var raw = PropertiesService.getDocumentProperties().getProperty(PF_EXPORT.PROP_RETRY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function PF_clearExportRetry_() {
  PropertiesService.getDocumentProperties().deleteProperty(PF_EXPORT.PROP_RETRY);
}

/** 重算後或手動推送失敗從 1 起算；自動重試失敗則累加。 */
function PF_noteExportFailure_(err, isRetry) {
  var st = isRetry ? PF_exportRetryState_() : null;
  var next = { n: (st ? st.n : 0) + 1, at: Date.now(), err: String(err && err.message || err).slice(0, 200) };
  PropertiesService.getDocumentProperties().setProperty(PF_EXPORT.PROP_RETRY, JSON.stringify(next));
  return next;
}

/** 由 PA_dirtyCheck 呼叫：有待重試、沒有待重算（重算本身會推送）、間隔夠久才重推一次。 */
function PF_retryExport_() {
  var st = PF_exportRetryState_();
  if (!st || st.n > PF_EXPORT.RETRY_MAX) return;
  if (Date.now() - st.at < PF_EXPORT.RETRY_GAP_MS) return;
  var props = PropertiesService.getDocumentProperties();
  if (props.getProperty(PA_PROP.DIRTY)) return;
  if (!PF_ghConfig_() || !PF_hasAnalytics_()) { PF_clearExportRetry_(); return; }
  PA_withLock_('ExportRetry', function () {
    try {
      var msg = PF_exportSnapshot_(false, true);
      PA_logLater_('Export', 'INFO', '重試推送成功（先前失敗 ' + st.n + ' 次）：' + msg, '');
    } catch (e) {
      var now = PF_exportRetryState_() || { n: st.n + 1 };
      if (now.n > PF_EXPORT.RETRY_MAX) {
        PA_logLater_('Export', 'WARN', '推送連續失敗 ' + now.n + ' 次，停止自動重試；下次重算會再推，或手動「立即匯出總覽到 GitHub」', e.message);
      } else {
        PA_logLater_('Export', 'WARN', '重試推送失敗（第 ' + (now.n - 1) + ' 次重試），15 分鐘後再試', e.message);
      }
    }
  }, 1000);
}

/* ---------------- 每日排程漏跑補跑 ---------------- */

var PF_DAILY = { PROP_RAN: 'PF_DAILY_RAN', PROP_CATCHUP: 'PF_DAILY_CATCHUP', GRACE_MIN: 90, MAX_TRIES: 2 };

/** 每日更新抓完收盤後記下日期（排程或手動都算），補跑檢查看這個。 */
function PF_noteDailyRan_(day) {
  PropertiesService.getDocumentProperties().setProperty(PF_DAILY.PROP_RAN, day);
}

/**
 * 平日過了排程時間 1.5 小時，今天的每日更新還沒跑完 → 補跑一次（一天最多 2 次）。
 * 補跑和排程一樣：抓資料、標記需要重算，下一次自動檢查重算並推送。
 * 這次執行已經花超過 1 分鐘（剛重算過）就留給下一次，避免撞到 6 分鐘上限。
 */
function PF_catchUpDaily_(startedMs, now) {
  now = now || new Date();
  var tz = PA_tz_();
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var weekday = PA_weekday_(today);
  if (weekday === 0 || weekday === 6) return false;
  var props = PropertiesService.getDocumentProperties();
  if (props.getProperty(PF_DAILY.PROP_RAN) === today) return false;
  if (Date.now() - startedMs > 60 * 1000) return false;
  var hm = Utilities.formatDate(now, tz, 'HH:mm').split(':');
  var minutes = Number(hm[0]) * 60 + Number(hm[1]);
  var settings = PA_loadSettings_({ asOf: today });
  var hour = Number(settings.dailyHour);
  if (!isFinite(hour)) hour = 17;
  if (minutes < hour * 60 + PF_DAILY.GRACE_MIN) return false;
  var st = String(props.getProperty(PF_DAILY.PROP_CATCHUP) || '').split('|');
  var tries = st[0] === today ? Number(st[1]) || 0 : 0;
  if (tries >= PF_DAILY.MAX_TRIES) return false;
  props.setProperty(PF_DAILY.PROP_CATCHUP, today + '|' + (tries + 1));
  PA_logLater_('DailyUpdate', 'WARN', '今天的每日排程沒有執行，自動補跑（第 ' + (tries + 1) + ' 次）', '');
  PA_flushLog_();
  PA_dailyUpdate({ catchUp: true });
  return true;
}

/** 原本的「有編輯就重算」照舊；之後看要不要補推、要不要補跑每日排程。 */
PA_dirtyCheck = function () {
  var started = Date.now();
  PF_orig_.dirtyCheck.apply(this, arguments);
  try {
    PF_retryExport_();
  } catch (e) {
    console.error(e);
  }
  try {
    PF_catchUpDaily_(started);
  } catch (e) {
    console.error(e);
  }
};

function PF_buildSnapshot_() {
  var tz = PA_tz_();
  var cached = PropertiesService.getDocumentProperties().getProperty(PF_EXPORT.PROP_ANALYTICS);
  var a = cached ? JSON.parse(cached) : { performance: {}, quality: {}, verdict: '' };
  var p = a.performance || {};
  var dd = p.drawdown || {};
  var q = a.quality || {};
  var overview = PF_readOverview_();
  var nav = PF_exportNav_(tz);
  var lastNav = nav.rows.length ? nav.rows[nav.rows.length - 1][0] : null;
  var ytd = PF_exportYtd_(tz);
  return PF_clean_({
    schema: PF_EXPORT.SCHEMA,
    generatedAt: Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm:ssXXX"),
    asOf: p.asOf || lastNav,
    currency: 'TWD',
    summary: {
      nav: PF_n_(overview['資產|淨值 NAV']),
      stockValue: PF_n_(overview['資產|股票市值']),
      cash: PF_n_(overview['資產|現金（戶頭餘額）']),
      futuresEquity: PF_n_(overview['資產|期貨權益數']),
      futuresMargin: PF_n_(overview['資產|期貨占用保證金']),
      availableCash: PF_n_(overview['資產|可動用現金']),
      cashRatio: PF_n_(overview['資產|現金占 NAV']),
      investedRatio: PF_n_(overview['資產|資金水位']),
      exposure: PF_n_(overview['資產|總曝險／NAV']),
      unrealized: PF_n_(overview['資產|股票未實現損益']),
      realized: PF_n_(overview['資產|累積已實現損益']),
      futuresRealized: PF_n_(overview['期貨|累積已實現損益']),
      futuresUnrealized: PF_n_(overview['期貨|未實現損益'])
    },
    performance: {
      startDate: p.startDate,
      weekReturn: p.weekReturn, weekPnl: p.weekPnl,
      monthReturn: p.monthReturn, monthPnl: p.monthPnl,
      cumulativeReturn: p.cumulativeReturn, cumulativePnl: p.cumulativePnl,
      etfReturn: p.etfCumulative, indexReturn: p.indexCumulative,
      excessEtf: p.excessEtf, excessIndex: p.excessIndex,
      maxDrawdown: dd.maxDrawdown, maxDrawdownPeak: dd.peakDate, maxDrawdownTrough: dd.troughDate, recoveryDate: dd.recoveryDate,
      currentDrawdown: dd.currentDrawdown, currentPeakDate: dd.currentPeakDate,
      ytdYear: ytd.year, ytdBaseDate: ytd.baseDate,
      ytdReturn: ytd.ret, ytdPnl: ytd.pnl, ytdEtf: ytd.etf, ytdIndex: ytd.idx
    },
    holdings: PF_exportHoldings_(),
    futures: PF_exportFutures_(),
    nav: nav,
    monthly: PF_exportMonthly_(tz),
    quality: {
      episodes: q.episodes, openEpisodes: q.openEpisodes,
      winRate: q.winRate, avgWin: q.avgWin, avgLoss: q.avgLoss, winLossRatio: q.winLossRatio,
      totalNetPnl: q.totalNetPnl, avgHoldingDays: q.avgHoldingDays,
      avgCapture: q.avgCapture, medianCapture: q.medianCapture, winnerCapture: q.winnerCapture,
      avgEntryEff: q.avgEntryEff, avgExitEff: q.avgExitEff,
      avgMae: q.avgMaeAmount, avgMaePct: q.avgMaePct, avgMfe: q.avgMfeAmount, avgMfePct: q.avgMfePct,
      earlyEntryShare: q.earlyEntryShare, earlyExitShare: q.earlyExitShare,
      largeMaeShare: q.largeMaeShare, postExitRallyShare: q.postExitRallyShare,
      verdict: a.verdict || ''
    },
    recent: PF_exportRecent_(tz)
  });
}

/** 讀總覽（隱藏）A:B，用「區塊|名稱」當鍵：「累積已實現損益」在資產和期貨各出現一次。 */
function PF_readOverview_() {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.DASHBOARD);
  var out = {};
  if (!sheet || sheet.getLastRow() < 4) return out;
  var heads = { '資產': '資產', '績效（時間加權）': '績效', '期貨': '期貨', '交易品質': '品質' };
  var section = '';
  sheet.getRange(1, 1, sheet.getLastRow(), 2).getValues().forEach(function (r) {
    var label = String(r[0] || '').trim();
    if (!label) return;
    if (heads[label]) { section = heads[label]; return; }
    if (section) out[section + '|' + label] = r[1];
  });
  return out;
}

var PF_HOLDING_FIELDS = [
  ['symbol', '股票代號'], ['name', '股票名稱'], ['qty', '持有股數'], ['cost', '成本總額'], ['avgCost', '平均成本'],
  ['price', '現價'], ['dayChange', '今日漲跌百分比'], ['marketValue', '市值'], ['unrealized', '未實現損益'],
  ['dividends', '已實現股利'], ['totalReturn', '總報酬金額'], ['returnPct', '報酬率'], ['holdingDays', '持有天數'],
  ['vs0050', '對比0050'], ['category', '類型'], ['ma20', '20日線'], ['exitLine', '出場線'], ['toExitLine', '距出場線'],
  ['action', '今日動作'], ['stop', '今日停損點'], ['target', '今日停利點'], ['note', '今日說明'],
  ['rule', '出場規則'], ['ruleParam', '規則參數'], ['kd', 'KD 訊號']
];
var PF_HOLDING_HEADER_ROW = 4;

function PF_exportHoldings_() {
  var sheet = PF_unrealizedSheet_();
  if (!sheet) return [];
  var width = sheet.getLastColumn();
  var head = sheet.getRange(PF_HOLDING_HEADER_ROW, 1, 1, width).getValues()[0];
  var first = PF_HOLDING_HEADER_ROW + 1;
  var rows = sheet.getRange(first, 1, PF_UNREALIZED_LAST_ROW - first + 1, width).getValues();
  var idx = {};
  PF_HOLDING_FIELDS.forEach(function (f) { idx[f[0]] = PF_headerIndex_(head, f[1]); });
  var rules = PF_readRulesMap_();
  return rows.filter(function (r) { return String(r[idx.symbol] || '').trim(); }).map(function (r) {
    var h = {};
    PF_HOLDING_FIELDS.forEach(function (f) { h[f[0]] = idx[f[0]] >= 0 ? r[idx[f[0]]] : null; });
    h.symbol = PA_normalizeTicker_(h.symbol);
    var rule = rules[h.symbol] || {};
    h.category = String(h.category || rule.category || (h.symbol.indexOf('00') === 0 ? '核心' : '衛星')).trim();
    if (!h.rule) h.rule = rule.rule || '';
    h.dayChange = PF_n_(h.dayChange) === null ? null : PF_n_(h.dayChange) / 100;   // 表上是百分點
    var action = String(h.action || '').trim();
    h.level = PF_actionLevel_(action);
    h.action = action.replace(/^[☀-➿\uD83C-􏰀-\uDFFF️\s]+/, '');
    h.toStop = h.category === '衛星' && PF_n_(h.stop) && PF_n_(h.price)
      ? PF_n_(h.price) / PF_n_(h.stop) - 1 : null;
    ['qty', 'cost', 'avgCost', 'price', 'marketValue', 'unrealized', 'dividends', 'totalReturn', 'returnPct',
      'holdingDays', 'vs0050', 'ma20', 'exitLine', 'toExitLine', 'stop', 'target'].forEach(function (k) { h[k] = PF_n_(h[k]); });
    return h;
  });
}

/** 🔴 出場、🟠 警示、🟢 續抱、其他（🔵 ⚪ 或沒有符號）= info */
function PF_actionLevel_(text) {
  if (text.indexOf('🔴') === 0) return 'exit';
  if (text.indexOf('🟠') === 0) return 'warn';
  if (text.indexOf('🟢') === 0) return 'hold';
  return 'info';
}

function PF_readRulesMap_() {
  var sheet = PA_ss_().getSheetByName('Rules');
  var out = {};
  if (!sheet || sheet.getLastRow() < 2) return out;
  sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues().forEach(function (r) {
    var sym = PA_normalizeTicker_(r[0]);
    if (sym && (r[2] === '核心' || r[2] === '衛星')) out[sym] = { category: r[2], rule: String(r[3] || '') };
  });
  return out;
}

function PF_exportFutures_() {
  var sheet = PA_ss_().getSheetByName(PF_TAB.FUTURES_UNREALIZED);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var tz = PA_tz_();
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 10).getValues()
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) {
      return {
        symbol: String(r[0]), month: String(r[1]), side: String(r[2]), qty: PF_n_(r[3]),
        avgPrice: PF_n_(r[4]), price: PF_n_(r[5]), pointValue: PF_n_(r[6]),
        unrealized: PF_n_(r[7]), points: PF_n_(r[8]), firstDate: PF_dayKey_(r[9], tz) || null
      };
    });
}

function PF_exportNav_(tz) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.NAV);
  var fields = ['date', 'nav', 'cumReturn', 'etfReturn', 'indexReturn', 'drawdown'];
  if (!sheet || sheet.getLastRow() < 2) return { fields: fields, rows: [] };
  var values = sheet.getDataRange().getValues();
  var head = values.shift();
  var cols = ['Date', 'Total Portfolio NAV', 'Cumulative Return', '0050 Cumulative Return', 'TAIEX Cumulative Return', 'Drawdown']
    .map(function (h) { return PF_headerIndex_(head, h); });
  var rows = values.map(function (r) {
    var day = PF_dayKey_(r[cols[0]], tz);
    if (!day) return null;
    return [day].concat(cols.slice(1).map(function (c, k) {
      var v = c >= 0 ? PF_n_(r[c]) : null;
      if (v === null) return null;
      return k === 0 ? Math.round(v) : Math.round(v * 1e5) / 1e5;
    }));
  }).filter(Boolean);
  return { fields: fields, rows: rows };
}

/**
 * 今年以來（YTD）：基準是去年最後一個交易日收盤（沒有去年資料就用第一天）。
 * 報酬用 TWR 指數相除（入出金不算報酬）；金額是今年每日損益加總（Daily P&L 已扣掉入出金）。
 */
function PF_exportYtd_(tz) {
  var none = { year: null, baseDate: null, ret: null, pnl: null, etf: null, idx: null };
  var sheet = PA_ss_().getSheetByName(PA_SHEET.NAV);
  if (!sheet || sheet.getLastRow() < 2) return none;
  var values = sheet.getDataRange().getValues();
  var head = values.shift();
  var c = {};
  ['Date', 'Cumulative Return', '0050 Cumulative Return', 'TAIEX Cumulative Return', 'Daily P&L']
    .forEach(function (h) { c[h] = PF_headerIndex_(head, h); });
  var rows = values.map(function (r) {
    var day = PF_dayKey_(r[c.Date], tz);
    return day ? { day: day, r: r } : null;
  }).filter(Boolean);
  if (!rows.length) return none;
  var year = rows[rows.length - 1].day.slice(0, 4);
  var start = year + '-01-01';
  var first = -1;
  for (var i = 0; i < rows.length; i++) { if (rows[i].day >= start) { first = i; break; } }
  if (first < 0) return none;
  var base = rows[first > 0 ? first - 1 : first], last = rows[rows.length - 1];
  var rel = function (h) {
    if (c[h] < 0) return null;
    var a = PF_n_(base.r[c[h]]), b = PF_n_(last.r[c[h]]);
    return a === null || b === null ? null : Math.round(((1 + b) / (1 + a) - 1) * 1e6) / 1e6;
  };
  var pnl = null;
  if (c['Daily P&L'] >= 0) {
    pnl = 0;
    for (var k = first; k < rows.length; k++) pnl += PF_n_(rows[k].r[c['Daily P&L']]) || 0;
    pnl = Math.round(pnl);
  }
  return {
    year: year, baseDate: base.day,
    ret: rel('Cumulative Return'), pnl: pnl,
    etf: rel('0050 Cumulative Return'), idx: rel('TAIEX Cumulative Return')
  };
}

function PF_exportMonthly_(tz) {
  var sheet = PA_ss_().getSheetByName(PF_TAB.CUMULATIVE);
  var fields = ['month', 'stock', 'futures', 'total'];
  if (!sheet || sheet.getLastRow() < 2) return { fields: fields, rows: [] };
  var values = sheet.getDataRange().getValues();
  var head = values.shift();
  var c = ['年月', '現貨已實現損益', '期貨已實現損益', '合計已實現損益'].map(function (h) { return PF_headerIndex_(head, h); });
  if (c[0] < 0) return { fields: fields, rows: [] };
  var rows = values.map(function (r) {
    var ym = r[c[0]];
    ym = ym instanceof Date ? Utilities.formatDate(ym, tz, 'yyyy-MM') : String(ym || '').trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) return null;
    return [ym].concat(c.slice(1).map(function (k) { return k >= 0 ? Math.round(PF_n_(r[k]) || 0) : 0; }));
  }).filter(Boolean);
  return { fields: fields, rows: rows };
}

/** 最近平倉的部位：期貨寫「TMF 多單」，股票寫代號＋名稱。 */
function PF_exportRecent_(tz) {
  var sheet = PA_ss_().getSheetByName(PA_SHEET.EPISODES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var values = sheet.getDataRange().getValues();
  var head = values.shift();
  var k = {};
  ['Asset Type', 'Symbol', 'Name', 'Direction', 'Status', 'First Entry Date', 'Last Exit Date',
    'Holding Days', 'Net P&L', 'Return %', 'Exit Type', '出場類型'].forEach(function (h) { k[h] = PF_headerIndex_(head, h); });
  var exitCol = k['Exit Type'] >= 0 ? k['Exit Type'] : k['出場類型'];
  return values
    .filter(function (r) { return String(r[k.Status]) === 'Closed' && PF_dayKey_(r[k['Last Exit Date']], tz); })
    .map(function (r) {
      var futures = /future|期貨/i.test(String(r[k['Asset Type']]));
      var sym = PA_normalizeTicker_(r[k.Symbol]);
      var dir = String(r[k.Direction]);
      return {
        label: futures ? sym + (/short|空/i.test(dir) ? ' 空單' : ' 多單') : sym + ' ' + String(r[k.Name] || ''),
        symbol: sym,
        assetType: futures ? 'futures' : 'stock',
        entryDate: PF_dayKey_(r[k['First Entry Date']], tz) || null,
        exitDate: PF_dayKey_(r[k['Last Exit Date']], tz),
        holdingDays: PF_n_(r[k['Holding Days']]),
        netPnl: PF_n_(r[k['Net P&L']]),
        returnPct: PF_n_(r[k['Return %']]),
        exitType: exitCol >= 0 ? String(r[exitCol] || '') : ''
      };
    })
    .sort(function (x, y) { return x.exitDate < y.exitDate ? 1 : x.exitDate > y.exitDate ? -1 : 0; })
    .slice(0, PF_EXPORT.RECENT);
}

/** 日期轉 yyyy-MM-dd、非有限數字轉 null，數字最多留 6 位小數。 */
function PF_clean_(v) {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return PF_dayKey_(v, PA_tz_());
  if (typeof v === 'number') return isFinite(v) ? Math.round(v * 1e6) / 1e6 : null;
  if (Array.isArray(v)) return v.map(PF_clean_);
  if (typeof v === 'object') {
    var out = {};
    Object.keys(v).forEach(function (key) { out[key] = PF_clean_(v[key]); });
    return out;
  }
  return v;
}

function PF_ghConfig_() {
  var p = PropertiesService.getScriptProperties();
  var repo = p.getProperty(PF_EXPORT.GH_REPO);
  var token = p.getProperty(PF_EXPORT.GH_TOKEN);
  if (!repo || !token) return null;
  return {
    repo: repo,
    token: token,
    branch: p.getProperty(PF_EXPORT.GH_BRANCH) || 'main',
    path: p.getProperty(PF_EXPORT.GH_PATH) || 'data/snapshot.json'
  };
}

function PF_pushToGitHub_(content, message) {
  var cfg = PF_ghConfig_();
  var url = 'https://api.github.com/repos/' + cfg.repo + '/contents/' +
    cfg.path.split('/').map(encodeURIComponent).join('/');
  var headers = {
    Authorization: 'Bearer ' + cfg.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  var got = UrlFetchApp.fetch(url + '?ref=' + encodeURIComponent(cfg.branch), { headers: headers, muteHttpExceptions: true });
  var code = got.getResponseCode();
  if (code !== 200 && code !== 404) throw new Error('GitHub 讀取 ' + code + '：' + got.getContentText().slice(0, 200));
  var body = { message: message, branch: cfg.branch, content: Utilities.base64Encode(content, Utilities.Charset.UTF_8) };
  if (code === 200) body.sha = JSON.parse(got.getContentText()).sha;
  var put = UrlFetchApp.fetch(url, {
    method: 'put', headers: headers, contentType: 'application/json',
    payload: JSON.stringify(body), muteHttpExceptions: true
  });
  if (put.getResponseCode() >= 300) throw new Error('GitHub 寫入 ' + put.getResponseCode() + '：' + put.getContentText().slice(0, 200));
  return cfg.repo + '/' + cfg.path;
}

/** 選單：填 repo（帳號/repo 名稱）和 token。token 存在指令碼屬性，不寫進試算表。 */
function PF_setupGitHubExport() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var current = props.getProperty(PF_EXPORT.GH_REPO) || '';
  var repo = ui.prompt('設定 GitHub 匯出（1/2）',
    'Repo（帳號/名稱，例如 yourname/portfolio）' + (current ? '\n目前：' + current + '（留空沿用）' : ''),
    ui.ButtonSet.OK_CANCEL);
  if (repo.getSelectedButton() !== ui.Button.OK) return;
  var repoText = repo.getResponseText().trim() || current;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoText)) { ui.alert('Repo 格式要是「帳號/名稱」'); return; }
  var token = ui.prompt('設定 GitHub 匯出（2/2）',
    'Fine-grained token：只勾這個 repo、權限 Contents = Read and write。' +
    (props.getProperty(PF_EXPORT.GH_TOKEN) ? '\n已有 token，留空沿用。' : ''),
    ui.ButtonSet.OK_CANCEL);
  if (token.getSelectedButton() !== ui.Button.OK) return;
  props.setProperty(PF_EXPORT.GH_REPO, repoText);
  if (token.getResponseText().trim()) props.setProperty(PF_EXPORT.GH_TOKEN, token.getResponseText().trim());
  if (!props.getProperty(PF_EXPORT.GH_BRANCH)) props.setProperty(PF_EXPORT.GH_BRANCH, 'main');
  if (!props.getProperty(PF_EXPORT.GH_PATH)) props.setProperty(PF_EXPORT.GH_PATH, 'data/snapshot.json');
  PF_exportNow();
}
