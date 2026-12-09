var FILE_VERSIONS_ = (typeof FILE_VERSIONS_ !== 'undefined' && FILE_VERSIONS_) || {}; FILE_VERSIONS_['Scan.gs'] = '0.162.0';   // このファイルの版（差し替え漏れの確かめ）
/**
 * スキャンした保守の報告書を、その場で保守の記録に付ける（v0.154.0）
 *
 *   1. スマホの保守画面で「ドライブでスキャン」を押す → この顧客の今日の保守の記録に「スキャン待ち」を作る（10分）
 *   2. Google ドライブのアプリで、共通のフォルダにスキャンを保存する
 *   3. 1分ごとのトリガー（スキャン待ちがある間だけ動く）か、画面に戻った時の確かめで、
 *      フォルダに新しく入ったPDF・画像を見つけ、待っている保守の記録に添付する（v0.162.0：ファイルは添付のフォルダへ移す。共通フォルダには残さない）
 *
 *   同じ時間に、別の顧客のスキャン待ちが2つ以上あると、どちらのものか見分けられない。
 *   その時は勝手に付けずに「振り分け待ち」に入れ、保守の画面で選んでもらう。
 *   状態は スクリプトのプロパティ に JSON で持つ（件数が少なく、30分で消えるものなので、シートは作らない）。
 */

const SCAN_WAIT_PROPERTY = 'SCAN_WAITS';
const SCAN_INBOX_PROPERTY = 'SCAN_INBOX';
const SCAN_DONE_PROPERTY = 'SCAN_DONE_FILES';
const SCAN_TRIGGER_FUNCTION = 'runScanWatch';
const SCAN_WAIT_MINUTES = 10;          // スキャン待ちの長さ（v0.160.0：30分→10分）
const SCAN_EARLY_SECONDS = 120;        // ボタンを押す少し前に保存したものも拾う
const SCAN_DONE_MAX = 300;             // 取り込んだファイルIDを覚えておく数
const SCAN_INBOX_HOURS = 48;           // 振り分け待ちを残す時間
const SCAN_FILE_MAX_BYTES = 20 * 1024 * 1024;
const SCAN_MIME = ['application/pdf', 'image/jpeg', 'image/png'];

/** 設定の値（フォルダのURLかID）から、フォルダIDを取り出す。だめなら '' */
function driveFolderId_(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = /\/folders\/([A-Za-z0-9_-]{10,})/.exec(s) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(s) || /^([A-Za-z0-9_-]{10,})$/.exec(s);
  return m ? m[1] : '';
}

function scanFolderUrl_(id) { return id ? 'https://drive.google.com/drive/folders/' + id : ''; }

function scanJsonGet_(key, fallback) {
  try { const v = JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || 'null'); return v === null ? fallback : v; } catch (e) { return fallback; }
}
function scanJsonSet_(key, v) { PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(v)); }

/** 期限の切れたスキャン待ち・振り分け待ちを外す */
function pruneScanState_(waits, inbox, nowMs) {
  return {
    waits: (waits || []).filter(function (w) { return w && w.until > nowMs; }),
    inbox: (inbox || []).filter(function (x) { return x && nowMs - x.found < SCAN_INBOX_HOURS * 3600 * 1000; })
  };
}

/**
 * 新しいファイルを、どのスキャン待ちのものか決める（テストできるように、ドライブを使わない形で）。
 *   ファイルの作成時刻が「押す少し前〜待ちの終わり」に入るスキャン待ちが、1つなら付ける・2つ以上なら振り分け待ち・無ければ見送る。
 *   v0.161.0：同じ顧客の待ちが重なっていても、1つとして数える（新しいほうを使う）。迷うのは、別の顧客の待ちが重なった時だけ。
 * @return {{assign: Array<[number, Object]>, ambiguous: Array<[number, Object[]]>}}
 */
function matchScanFiles_(waits, files) {
  const out = { assign: [], ambiguous: [] };
  files.forEach(function (f, i) {
    const hit = [];
    waits.forEach(function (w) {
      if (f.created < w.at - SCAN_EARLY_SECONDS * 1000 || f.created > w.until) return;
      const key = w.customerId || w.targetId;
      const k = hit.map(function (h) { return h.customerId || h.targetId; }).indexOf(key);
      if (k === -1) hit.push(w);
      else if (w.at > hit[k].at) hit[k] = w;
    });
    if (hit.length === 1) out.assign.push([i, hit[0]]);
    else if (hit.length > 1) out.ambiguous.push([i, hit]);
  });
  return out;
}

function ensureScanTrigger_() {
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === SCAN_TRIGGER_FUNCTION; });
  if (!has) ScriptApp.newTrigger(SCAN_TRIGGER_FUNCTION).timeBased().everyMinutes(1).create();
}
function deleteScanTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === SCAN_TRIGGER_FUNCTION) ScriptApp.deleteTrigger(t); });
}

/**
 * v0.161.0：スキャンを付ける保守の記録（ロックの中で呼ぶ）。
 *   ① 覚えていた記録（その顧客のもの）② その顧客の今日の記録（機器なし）③ 無ければ作る。
 *   記録の番号だけに頼らない（別の画面で消した・スマホの控えが古い・古い待ちが残っている、でも止まらない）
 * @return {Object} 保守の行（作った時は _created: true）
 */
function scanMaintRow_(customerId, wantId, staff, summary) {
  const cid = String(customerId || '');
  if (wantId) {
    const r = findById_(SHEET_MAINT, '実施ID', wantId);
    if (r && (!cid || String(r['顧客ID']) === cid)) return r;
  }
  if (!cid || !findById_(SHEET_CUSTOMERS, '顧客ID', cid)) throw appError_('notfound', '顧客が見つかりません。画面を更新してから、もう一度押してください。');
  const today = todayYmd_();
  // v0.162.0：表を丸ごと読まず、その顧客の行だけを探す（保守の記録が増えても遅くならない）
  const have = rowsWhere_(SHEET_MAINT, '顧客ID', cid).filter(function (m) { return String(m['実施日']) === today && !m['機器ID']; });
  if (have.length) return have[have.length - 1];
  const ent = ENTITIES.maintenance, now = nowStamp_();
  const rec = {
    '実施ID': nextId_(ent.sheet, ent.idField, ent.prefix, ent.digits), '顧客ID': cid, '機器ID': '', '実施日': today, '種別': MAINT_KIND_REGULAR,
    '担当スタッフ': staff || '', '内容': String(summary || '保守の報告書をスキャンで添付').slice(0, 2000), '登録日時': now, '更新日時': now
  };
  appendRecord_(SHEET_MAINT, rec);
  logAudit_(ent.label + '追加', rec['実施ID'], cid, '', '', 'スキャンの準備', staff || '');
  return Object.assign({ _created: true }, rec);
}

/** ドライブのファイルを、保守の記録の添付にする（添付のフォルダへ移す） */
function attachScanFile_(file, wait) {
  const row = scanMaintRow_(wait.customerId, wait.targetId, wait.staff, '');
  const t = { label: PHOTO_TARGETS.maintenance[2], id: String(row['実施ID']), customerId: String(row['顧客ID']) };
  const have = photoRows_(t.label, t.id).length;
  if (have >= PHOTO_MAX_PER_RECORD) throw appError_('invalid', '1つの記録に付けられる添付ファイルは' + PHOTO_MAX_PER_RECORD + '件までです。');
  const mime = String(file.getMimeType());
  const ext = mime === 'application/pdf' ? 'pdf' : mime === 'image/png' ? 'png' : 'jpg';
  const cust = findById_(SHEET_CUSTOMERS, '顧客ID', t.customerId);
  const cname = String(cust ? cust['顧客名'] : t.customerId).replace(/[\n\\\/:*?"<>|]/g, '_').slice(0, 40);
  const name = cname + '_保守報告書_' + todayYmd_() + '_' + t.id + '_' + (have + 1) + '.' + ext;
  // v0.162.0：コピーせずに、添付のフォルダへ移す（速い・共通フォルダに残らない）。
  //   移せない時（持ち主が別で、権限が足りない など）は、コピーしてから元をごみ箱へ（できなければ残す）
  let copy = null;
  try { file.setName(name); file.moveTo(filesFolder_()); copy = file; } catch (e) { copy = null; }
  if (!copy) {
    copy = file.makeCopy(name, filesFolder_());
    try { file.setTrashed(true); } catch (e) { console.warn('スキャンの元のファイルを消せませんでした: ' + e); }
  }
  const shared = getSettings_()['添付をリンクで共有する'] !== NO;
  if (shared) { try { copy.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { console.warn('スキャンの共有を設定できませんでした: ' + e); } }
  const id = nextId_(SHEET_ATTACH, '添付ID', 'F', 5);
  appendRecord_(SHEET_ATTACH, {
    '添付ID': id, '顧客ID': t.customerId, 'ファイル名': name, 'DriveファイルID': copy.getId(), 'サイズ': file.getSize(), '種類': mime,
    'お客様に見せる': NO, '登録者': wait.staff || '', '登録日時': nowStamp_(), '対象区分': t.label, '対象ID': t.id, 'サムネイル': '', '登録者ID': wait.staffId || ''
  });
  logAudit_('スキャン取り込み', id, t.customerId, t.label + ' ' + t.id, '', name, wait.staff || '');
  return { attachId: id, name: name, targetId: t.id, customerId: t.customerId };
}

/** 共通フォルダから、待ちの時間に入る新しいスキャンを探す（ロックは使わない。ドライブを見るだけ） */
function scanFindFiles_(waits, done) {
  const out = { files: [], error: '' };
  const folderId = driveFolderId_(getSettings_()['報告書スキャンのフォルダ']);
  let folder = null;
  try { folder = folderId ? DriveApp.getFolderById(folderId) : null; } catch (e) { folder = null; }
  if (!folder) { out.error = 'スキャンのフォルダが開けません。設定「報告書スキャンのフォルダ」と、フォルダの共有を確かめてください。'; return out; }
  const since = Math.min.apply(null, waits.map(function (w) { return w.at; })) - SCAN_EARLY_SECONDS * 1000;
  // v0.159.0：DriveApp の検索は、作成日（createdDate）では探せない。更新日で探してから、作成日で絞る
  const q = "modifiedDate > '" + Utilities.formatDate(new Date(since), 'UTC', "yyyy-MM-dd'T'HH:mm:ss") + "' and trashed = false";
  try {
    const it = folder.searchFiles(q);
    let seen = 0;
    while (it.hasNext() && out.files.length < 30 && seen < 200) {
      const f = it.next();
      seen++;
      if (done.indexOf(f.getId()) !== -1 || SCAN_MIME.indexOf(String(f.getMimeType())) === -1) continue;
      const created = f.getDateCreated().getTime();
      if (created < since) continue;
      out.files.push({ file: f, id: f.getId(), name: f.getName(), created: created });
    }
  } catch (e) {
    console.error('スキャンのフォルダを読めません: ' + (e && e.stack ? e.stack : e));
    out.error = 'スキャンのフォルダを読めませんでした（' + String(e && e.message ? e.message : e).slice(0, 80) + '）。少し待ってから、もう一度「今すぐ確かめる」を押してください。';
  }
  out.files.sort(function (x, y) { return x.created - y.created; });
  return out;
}

/**
 * フォルダを見て、新しいスキャンを付ける（ロックの外で呼ぶ）。
 *   v0.162.0：速くした。新しいスキャンが無い時（ほとんどの確かめ）は、ロックもシートも使わず、ドライブを見るだけで返す。
 *   見つかった時だけロックを取り、待ちを読み直してから付ける。
 * @return {{attached: Object[], waits: Object[], inbox: Object[], error: string}}
 */
function scanWatchCore_() {
  const st0 = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), Date.now());
  if (!st0.waits.length) return { attached: [], waits: [], inbox: st0.inbox, error: '' };
  const found = scanFindFiles_(st0.waits, scanJsonGet_(SCAN_DONE_PROPERTY, []));
  if (!found.files.length) return { attached: [], waits: st0.waits, inbox: st0.inbox, error: found.error };
  return withLock_(function () {
    const nowMs = Date.now();
    const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), nowMs);
    const done = scanJsonGet_(SCAN_DONE_PROPERTY, []);
    const files = found.files.filter(function (f) { return done.indexOf(f.id) === -1; });     // 待っている間に、別の確かめが付けたもの
    const res = { attached: [], waits: st.waits, inbox: st.inbox, error: found.error };
    const m = matchScanFiles_(st.waits, files);
    m.assign.forEach(function (p) {
      const f = files[p[0]];
      done.push(f.id);
      if (f.file.getSize() > SCAN_FILE_MAX_BYTES) { res.error = '「' + f.name + '」は大きすぎるので付けませんでした（20MBまで）。'; return; }
      try { res.attached.push(attachScanFile_(f.file, p[1])); } catch (e) { res.error = '「' + f.name + '」を付けられませんでした：' + (e && e.message ? e.message : e); }
    });
    m.ambiguous.forEach(function (p) {
      const f = files[p[0]];
      done.push(f.id);
      st.inbox.push({ fileId: f.id, name: f.name, created: f.created, found: nowMs, cands: p[1].map(function (w) { return { targetId: w.targetId, customerId: w.customerId, custName: w.custName, staff: w.staff }; }) });
    });
    scanJsonSet_(SCAN_DONE_PROPERTY, done.slice(-SCAN_DONE_MAX));
    scanJsonSet_(SCAN_WAIT_PROPERTY, st.waits);
    scanJsonSet_(SCAN_INBOX_PROPERTY, st.inbox);
    return res;
  });
}

function scanStateForClient_(res) {
  const folderId = driveFolderId_(getSettings_()['報告書スキャンのフォルダ']);
  return {
    folderUrl: scanFolderUrl_(folderId),
    waits: res.waits.map(function (w) { return { id: w.id, targetId: w.targetId, customerId: w.customerId, custName: w.custName, staff: w.staff, at: w.at, until: w.until }; }),
    inbox: res.inbox.map(function (x) { return { fileId: x.fileId, name: x.name, created: x.created, cands: x.cands, url: 'https://drive.google.com/file/d/' + x.fileId + '/view' }; }),
    attached: res.attached, error: res.error || ''
  };
}

/**
 * スキャン待ちを作る。@param {{token:string, customerId:string, summary:string, maintenanceId:string}} params
 *   v0.159.0：今日の保守の記録（顧客ごと・機器なし）が無ければ、ここで作る（画面からの呼び出しを1回にして、待ちを短く）。
 *   同じ保守の記録の待ちがあれば、10分延ばすだけ。
 */
function startScanWait(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token);
    const folderId = driveFolderId_(getSettings_()['報告書スキャンのフォルダ']);
    if (!folderId) throw appError_('setup', '設定「報告書スキャンのフォルダ」が空です。管理者に、スキャンを保存する共通フォルダのURLを入れてもらってください。');
    const wantId = cleanText_(p.maintenanceId);
    // v0.161.0：記録を探す・作る・待ちを作る、を1回のロックで（番号が見つからなくても、顧客の今日の記録で進める）
    const out = withLock_(function () {
      const row = scanMaintRow_(cleanText_(p.customerId), wantId, me.name, cleanText_(p.summary));
      const maintId = String(row['実施ID']), cid = String(row['顧客ID']);
      const cust = findById_(SHEET_CUSTOMERS, '顧客ID', cid);
      const nowMs = Date.now();
      const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), nowMs);
      const until = nowMs + SCAN_WAIT_MINUTES * 60 * 1000;
      // 同じ顧客の待ちは1つにまとめる（古い番号の待ちが残っていても、今の記録に向け直す）
      st.waits = st.waits.filter(function (w) { return String(w.customerId) !== cid; });
      st.waits.push({
        id: 'SW' + nowMs, target: 'maintenance', targetId: maintId, customerId: cid, custName: cust ? String(cust['顧客名']) : '',
        staff: me.name, staffId: me.id, at: nowMs, until: until
      });
      scanJsonSet_(SCAN_WAIT_PROPERTY, st.waits);
      scanJsonSet_(SCAN_INBOX_PROPERTY, st.inbox);
      const res = scanStateForClient_({ waits: st.waits, inbox: st.inbox, attached: [], error: '' });
      res.maintenanceId = maintId;
      if (row._created) { const r = Object.assign({}, row); delete r._created; res.record = toClient_('maintenance', r); }
      if (wantId && wantId !== maintId) res.staleId = wantId;
      return res;
    });
    try { ensureScanTrigger_(); } catch (e) { console.error('スキャンの見張りを作れません: ' + e); }    // 作れなくても、画面に戻った時の確かめで付く
    out.v = FILE_VERSIONS_['Scan.gs'];
    return out;
  });
}

/** 画面に戻った時・「確かめる」で呼ぶ。新しいスキャンがあれば付ける。@param {{token:string}} params */
function checkScanWait(params) {
  return api_(function () {
    requireSession_((params || {}).token);
    try { return scanStateForClient_(scanWatchCore_()); } catch (e) {
      if (e && e.appCode) throw e;
      console.error('スキャンの確かめでエラー: ' + (e && e.stack ? e.stack : e));
      throw appError_('server', 'スキャンを確かめられませんでした（' + String(e && e.message ? e.message : e).slice(0, 80) + '）');
    }
  });
}

/** スキャン待ちをやめる。@param {{token:string, id:string}} params */
function cancelScanWait(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    return withLock_(function () {
      const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), Date.now());
      st.waits = st.waits.filter(function (w) { return w.id !== String(p.id || ''); });
      scanJsonSet_(SCAN_WAIT_PROPERTY, st.waits);
      return scanStateForClient_({ waits: st.waits, inbox: st.inbox, attached: [], error: '' });
    });
  });
}

/**
 * 振り分け待ちのスキャンを、選んだ顧客の今日の保守の記録に付ける（customerId が空なら、付けずに外す）。
 * @param {{token:string, fileId:string, customerId:string}} params
 */
function assignScanFile(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token);
    return withLock_(function () {
      const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), Date.now());
      const item = st.inbox.filter(function (x) { return x.fileId === String(p.fileId || ''); })[0];
      if (!item) throw appError_('notfound', 'そのスキャンは、もう振り分け済みです。');
      const attached = [];
      // v0.161.0：候補は顧客で選ぶ（その顧客の今日の保守の記録に付ける。無ければ作る）
      const pick = String(p.customerId || '');
      if (pick) {
        const cand = item.cands.filter(function (c) { return String(c.customerId) === pick; })[0];
        if (!cand) throw appError_('invalid', '候補の顧客から選んでください。');
        let file;
        try { file = DriveApp.getFileById(item.fileId); } catch (e) { throw appError_('notfound', 'スキャンのファイルがドライブから見つかりません。'); }
        attached.push(attachScanFile_(file, { customerId: pick, targetId: cand.targetId, staff: me.name, staffId: me.id }));
      }
      st.inbox = st.inbox.filter(function (x) { return x !== item; });
      scanJsonSet_(SCAN_INBOX_PROPERTY, st.inbox);
      return scanStateForClient_({ waits: st.waits, inbox: st.inbox, attached: attached, error: '' });
    });
  });
}

/** 1分ごとのトリガーから呼ばれる。スキャン待ちが無くなったら、トリガーを消す */
function runScanWatch(e) {
  const uid = e && typeof e.triggerUid === 'string' ? e.triggerUid : '';
  if (!uid) return;
  const real = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === SCAN_TRIGGER_FUNCTION && String(t.getUniqueId()) === uid; });
  if (!real || !isSetupDone_()) return;
  try {
    const waits = scanJsonGet_(SCAN_WAIT_PROPERTY, []);
    if (!waits.some(function (w) { return w && w.until > Date.now(); })) {
      scanJsonSet_(SCAN_WAIT_PROPERTY, []);
      deleteScanTrigger_();
      return;
    }
    scanWatchCore_();
  } catch (err) {
    console.error('スキャンの見張りでエラー: ' + (err && err.stack ? err.stack : err));
  }
}
