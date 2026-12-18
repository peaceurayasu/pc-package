// 手元で画面を試すための、Google のサービスの代わり（スプレッドシートはメモリの中の表）。
// 本番では使わない。tools/dev/server.mjs から使う。
import { loadGas } from '../../test/gas.mjs';

function colNum(letters) { let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64); return n; }

class FakeRange {
  constructor(sheet, row, col, rows, cols) { Object.assign(this, { sheet, row, col, rows, cols }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.rows; r++) {
      const src = this.sheet.data[this.row - 1 + r] || [];
      const line = [];
      for (let c = 0; c < this.cols; c++) { const v = src[this.col - 1 + c]; line.push(v === undefined ? '' : v); }
      out.push(line);
    }
    return out;
  }
  getDisplayValues() { return this.getValues().map((r) => r.map((v) => String(v))); }
  getValue() { return this.getValues()[0][0]; }
  setValues(vals) {
    vals.forEach((line, r) => line.forEach((v, c) => this.sheet.put(this.row + r, this.col + c, v)));
    return this;
  }
  setValue(v) { for (let r = 0; r < this.rows; r++) for (let c = 0; c < this.cols; c++) this.sheet.put(this.row + r, this.col + c, v); return this; }
  getRow() { return this.row; }
  getNumRows() { return this.rows; }
  setNumberFormats() { return this; } setNumberFormat() { return this; } setFontWeight() { return this; } setBackground() { return this; }
  setWrap() { return this; } setFontColor() { return this; } setHorizontalAlignment() { return this; }
  clear() { for (let r = 0; r < this.rows; r++) for (let c = 0; c < this.cols; c++) this.sheet.put(this.row + r, this.col + c, ''); return this; }
  clearContent() { return this.clear(); }
  createTextFinder(text) {
    const self = this;
    const matches = () => {
      const out = [];
      self.getValues().forEach((line, r) => line.forEach((v, c) => { if (String(v) === String(text)) out.push(new FakeRange(self.sheet, self.row + r, self.col + c, 1, 1)); }));
      return out;
    };
    const f = { matchCase() { return f; }, matchEntireCell() { return f; }, findNext() { return matches()[0] || null; }, findAll() { return matches(); } };
    return f;
  }
}

class FakeSheet {
  constructor(ss, name) { this.ss = ss; this.name = name; this.data = []; this.maxRows = 1000; this.maxCols = 26; this.id = ++ss.seq; }
  put(row, col, v) {
    while (this.data.length < row) this.data.push([]);
    this.data[row - 1][col - 1] = v;
    if (row > this.maxRows) this.maxRows = row;
    if (col > this.maxCols) this.maxCols = col;
  }
  getName() { return this.name; } setName(n) { this.name = n; return this; } getSheetId() { return this.id; }
  getLastRow() {
    for (let r = this.data.length; r > 0; r--) if ((this.data[r - 1] || []).some((v) => v !== '' && v !== undefined && v !== null)) return r;
    return 0;
  }
  getLastColumn() {
    let m = 0;
    this.data.forEach((line) => line.forEach((v, c) => { if (v !== '' && v !== undefined && v !== null && c + 1 > m) m = c + 1; }));
    return m;
  }
  getMaxRows() { return this.maxRows; } getMaxColumns() { return this.maxCols; }
  getRange(a, b, c, d) {
    if (typeof a === 'string') {
      const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a);
      const r1 = Number(m[2]), c1 = colNum(m[1]);
      const r2 = m[3] ? Number(m[4]) : r1, c2 = m[3] ? colNum(m[3]) : c1;
      return new FakeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
    }
    return new FakeRange(this, a, b, c || 1, d || 1);
  }
  getRangeList(list) { const ranges = list.map((x) => this.getRange(x)); return { setValue(v) { ranges.forEach((r) => r.setValue(v)); } }; }
  getDataRange() { return new FakeRange(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  insertColumnsAfter(after, n) { this.maxCols += n; this.data.forEach((line) => line.splice(after, 0, ...new Array(n).fill(''))); }
  insertRowsAfter(after, n) { this.maxRows += n; }
  deleteColumns(start, n) { this.maxCols -= n; this.data.forEach((line) => line.splice(start - 1, n)); }
  deleteRow(r) { this.data.splice(r - 1, 1); }
  deleteRows(r, n) { this.data.splice(r - 1, n); }
  appendRow(vals) { const r = this.getLastRow() + 1; vals.forEach((v, c) => this.put(r, c + 1, v)); }
  setFrozenRows() {} setFrozenColumns() {} setColumnWidth() {} setColumnWidths() {} autoResizeColumns() {} hideSheet() {} setTabColor() {}
  protect() { return { setWarningOnly() {} }; }
}

class FakeSpreadsheet {
  constructor() { this.sheets = []; this.seq = 0; }
  getSheetByName(n) { return this.sheets.find((s) => s.name === n) || null; }
  getSheets() { return this.sheets.slice(); }
  getNumSheets() { return this.sheets.length; }
  insertSheet(name, index) { const s = new FakeSheet(this, name); if (index === undefined) this.sheets.push(s); else this.sheets.splice(index, 0, s); return s; }
  deleteSheet(s) { this.sheets = this.sheets.filter((x) => x !== s); }
  getSpreadsheetTimeZone() { return 'Asia/Tokyo'; } setSpreadsheetTimeZone() {}
  getId() { return 'fake-ss'; } getUrl() { return 'https://example.invalid/ss'; } getName() { return 'demo'; }
}

function fakeCache() {
  const m = new Map();
  return {
    get: (k) => (m.has(k) ? m.get(k) : null), put: (k, v) => { m.set(k, String(v)); },
    remove: (k) => { m.delete(k); }, getAll: (ks) => Object.fromEntries(ks.filter((k) => m.has(k)).map((k) => [k, m.get(k)])),
    putAll: (o) => { for (const k of Object.keys(o)) m.set(k, String(o[k])); }, removeAll: (ks) => ks.forEach((k) => m.delete(k))
  };
}

// ---- サービスの呼び出しを数える（GAS の重さは、ほぼシート・キャッシュ・プロパティ・ロックを呼ぶ回数で決まる）
export const STATS = { on: false, calls: {} };
const KIND = { FakeRange: 'Range', FakeSheet: 'Sheet', FakeSpreadsheet: 'Spreadsheet' };
function counted(obj, label) {
  return new Proxy(obj, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return function (...args) {
        if (STATS.on) { const k = label + '.' + String(prop); STATS.calls[k] = (STATS.calls[k] || 0) + 1; }
        const r = v.apply(target, args);
        if (r && typeof r === 'object' && !Array.isArray(r) && KIND[r.constructor && r.constructor.name]) return counted(r, KIND[r.constructor.name]);
        return r;
      };
    }
  });
}
export function statsReset() { STATS.calls = {}; }
export function statsTotal() { return Object.values(STATS.calls).reduce((a, b) => a + b, 0); }

/**
 * 本物の GAS と同じく、呼び出しごとに新しい実行（グローバルの控えは空）を作れる環境。
 * シート・キャッシュ・プロパティは、実行をまたいで同じものを使う。newGas() で1回ぶんの実行を作る
 */
export function makeDemoEnv() {
  const ss = new FakeSpreadsheet();
  const cache = fakeCache();
  const props = new Map();
  const noop = () => {};
  const svc = {
    SpreadsheetApp: counted({ getActiveSpreadsheet: () => ss, openById: () => ss, flush: noop, getUi: () => ({ alert: noop, ButtonSet: {}, Button: {} }) }, 'SpreadsheetApp'),
    CacheService: { getScriptCache: () => counted(cache, 'Cache') },
    PropertiesService: { getScriptProperties: () => counted({
      getProperty: (k) => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => { props.set(k, String(v)); },
      deleteProperty: (k) => { props.delete(k); }, getProperties: () => Object.fromEntries(props),
      setProperties: (o) => { for (const k of Object.keys(o)) props.set(k, String(o[k])); }
    }, 'Props') },
    LockService: { getScriptLock: () => counted({ tryLock: () => true, waitLock: noop, releaseLock: noop, hasLock: () => true }, 'Lock') },
    ScriptApp: counted({ getProjectTriggers: () => [], newTrigger: () => { const t = { timeBased: () => t, everyMinutes: () => t, everyHours: () => t, everyDays: () => t, atHour: () => t, nearMinute: () => t, create: () => ({}) }; return t; }, deleteTrigger: noop, getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/DEMO/exec' }) }, 'ScriptApp'),
    MailApp: { sendEmail: noop, getRemainingDailyQuota: () => 100 },
    DriveApp: { getFileById: () => { throw new Error('demo: drive'); }, getFolderById: () => { throw new Error('demo: drive'); } },
    UrlFetchApp: { fetch: () => { throw new Error('demo: fetch'); }, fetchAll: () => [] },
    CalendarApp: {}, HtmlService: {}, ContentService: {}, Logger: { log: noop },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo', getEffectiveUser: () => ({ getEmail: () => 'demo@example.invalid' }) }
  };
  const newGas = () => { const G = loadGas(() => Object.assign({}, svc)); G.$global.staleFiles_ = () => []; return G; };
  const G = newGas();
  G.withLock_(G.setupCore_);
  const t = G.readTable_(G.SHEET_STAFF);
  const row = t.rows[0];
  G.updateRecord_(G.SHEET_STAFF, row._row, { 'パスワードハッシュ': G.makePasswordHash_('demo-pass-1234') });
  G.clearTempPassword_ && G.clearTempPassword_(row['スタッフID'], '');
  G.withLock_(G.insertSampleCore_);
  return { ss, cache, props, newGas };
}

/** サンプルデータ入りの GAS を作る。ログインは admin / demo-pass-1234 */
// 手元の確認用のカレンダー（v0.181.0）：今日・明日にいくつか予定がある。カレンダーIDは何でもよい
function demoCalendar() {
  const ev = (id, dayOff, sh, sm, eh, em, title, place, desc) => {
    const base = new Date(); base.setHours(0, 0, 0, 0); base.setDate(base.getDate() + dayOff);
    const s = new Date(base); s.setHours(sh, sm); const e = new Date(base); e.setHours(eh, em);
    return { getId: () => id, getTitle: () => title, getDescription: () => desc, getLocation: () => place, isAllDayEvent: () => false, getStartTime: () => s, getEndTime: () => e };
  };
  const list = () => [
    ev('ev1', 0, 10, 0, 11, 30, 'サンプル商事 訪問 PC入れ替え', '', '新しいPC2台の設定とデータ移行'),
    ev('ev2', 0, 14, 0, 15, 0, 'リモート対応（プリンター）', '', ''),
    ev('ev3', 1, 9, 30, 10, 30, '定期点検', '', '')
  ];
  return {
    getCalendarById: (id) => (id ? { getName: () => 'デモの予定', getEvents: (a, b) => list().filter((x) => x.getStartTime() >= a && x.getStartTime() < b) } : null)
  };
}

export function makeDemoGas() {
  const ss = new FakeSpreadsheet();
  const cache = fakeCache();
  const noop = () => {};
  const G = loadGas(() => ({
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, openById: () => ss, flush: noop, getUi: () => ({ alert: noop, ButtonSet: {}, Button: {} }) },
    CacheService: { getScriptCache: () => cache },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock: noop, releaseLock: noop, hasLock: () => true }) },
    ScriptApp: { getProjectTriggers: () => [], newTrigger: () => { const t = { timeBased: () => t, everyMinutes: () => t, everyHours: () => t, everyDays: () => t, atHour: () => t, nearMinute: () => t, create: () => ({}) }; return t; }, deleteTrigger: noop, getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/DEMO/exec' }) },
    MailApp: { sendEmail: noop, getRemainingDailyQuota: () => 100 },
    DriveApp: { getFileById: () => { throw new Error('demo: drive'); }, getFolderById: () => { throw new Error('demo: drive'); } },
    UrlFetchApp: { fetch: () => { throw new Error('demo: fetch'); }, fetchAll: () => [] },
    CalendarApp: demoCalendar(), HtmlService: {}, ContentService: {}, Logger: { log: noop },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo', getEffectiveUser: () => ({ getEmail: () => 'demo@example.invalid' }) }
  }));
  G.$global.staleFiles_ = () => [];   // 手元では、ファイルの差し替え漏れは調べない
  G.withLock_(G.setupCore_);
  // 管理者のパスワードを決まったものにする
  const head = G.tableHead_(G.SHEET_STAFF);
  const t = G.readTable_(G.SHEET_STAFF);
  const row = t.rows[0];
  G.updateRecord_(G.SHEET_STAFF, row._row, { 'パスワードハッシュ': G.makePasswordHash_('demo-pass-1234') });
  G.clearTempPassword_ && G.clearTempPassword_(row['スタッフID'], '');
  void head;
  G.withLock_(G.insertSampleCore_);
  return G;
}
