var FILE_VERSIONS_ = (typeof FILE_VERSIONS_ !== 'undefined' && FILE_VERSIONS_) || {}; FILE_VERSIONS_['Scan.gs'] = '0.160.0';   // このファイルの版（差し替え漏れの確かめ）
/**
 * スキャンした保守の報告書を、その場で保守の記録に付ける（v0.154.0）
 *
 *   1. スマホの保守画面で「ドライブでスキャン」を押す → この顧客の今日の保守の記録に「スキャン待ち」を作る（10分）
 *   2. Google ドライブのアプリで、共通のフォルダにスキャンを保存する
 *   3. 1分ごとのトリガー（スキャン待ちがある間だけ動く）か、画面に戻った時の確かめで、
 *      フォルダに新しく入ったPDF・画像を見つけ、待っている保守の記録に添付する（ファイルは添付のフォルダへコピー。元はそのまま）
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
 *   同じ保守の記録への待ちが重なっていても、1つとして数える。
 * @return {{assign: Array<[number, Object]>, ambiguous: Array<[number, Object[]]>}}
 */
function matchScanFiles_(waits, files) {
  const out = { assign: [], ambiguous: [] };
  files.forEach(function (f, i) {
    const hit = [];
    waits.forEach(function (w) {
      if (f.created >= w.at - SCAN_EARLY_SECONDS * 1000 && f.created <= w.until &&
          !hit.some(function (h) { return h.targetId === w.targetId; })) hit.push(w);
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

/** ドライブのファイルを、保守の記録の添付にする（コピーを添付のフォルダへ） */
function attachScanFile_(file, wait) {
  const t = photoTarget_('maintenance', wait.targetId);
  const have = photoRows_(t.label, t.id).length;
  if (have >= PHOTO_MAX_PER_RECORD) throw appError_('invalid', '1つの記録に付けられる添付ファイルは' + PHOTO_MAX_PER_RECORD + '件までです。');
  const mime = String(file.getMimeType());
  const ext = mime === 'application/pdf' ? 'pdf' : mime === 'image/png' ? 'png' : 'jpg';
  const cust = findById_(SHEET_CUSTOMERS, '顧客ID', t.customerId);
  const cname = String(cust ? cust['顧客名'] : t.customerId).replace(/[\n\\\/:*?"<>|]/g, '_').slice(0, 40);
  const name = cname + '_保守報告書_' + todayYmd_() + '_' + t.id + '_' + (have + 1) + '.' + ext;
  const copy = file.makeCopy(name, filesFolder_());
  const shared = getSettings_()['添付をリンクで共有する'] !== NO;
  if (shared) copy.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  const id = nextId_(SHEET_ATTACH, '添付ID', 'F', 5);
  appendRecord_(SHEET_ATTACH, {
    '添付ID': id, '顧客ID': t.customerId, 'ファイル名': name, 'DriveファイルID': copy.getId(), 'サイズ': file.getSize(), '種類': mime,
    'お客様に見せる': NO, '登録者': wait.staff || '', '登録日時': nowStamp_(), '対象区分': t.label, '対象ID': t.id, 'サムネイル': '', '登録者ID': wait.staffId || ''
  });
  logAudit_('スキャン取り込み', id, t.customerId, t.label + ' ' + t.id, '', name, wait.staff || '');
  return { attachId: id, name: name, targetId: t.id, customerId: t.customerId };
}

/**
 * フォルダを見て、新しいスキャンを付ける。ロックの中で呼ぶこと。
 * @return {{attached: Object[], waits: Object[], inbox: Object[], error: string}}
 */
function scanWatchCore_() {
  const nowMs = Date.now();
  const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), nowMs);
  const res = { attached: [], waits: st.waits, inbox: st.inbox, error: '' };
  if (st.waits.length) {
    const folderId = driveFolderId_(getSettings_()['報告書スキャンのフォルダ']);
    let folder = null;
    try { folder = folderId ? DriveApp.getFolderById(folderId) : null; } catch (e) { folder = null; }
    if (!folder) res.error = 'スキャンのフォルダが開けません。設定「報告書スキャンのフォルダ」と、フォルダの共有を確かめてください。';
    else {
      const done = scanJsonGet_(SCAN_DONE_PROPERTY, []);
      const since = Math.min.apply(null, st.waits.map(function (w) { return w.at; })) - SCAN_EARLY_SECONDS * 1000;
      // v0.159.0：DriveApp の検索は、作成日（createdDate）では探せない（エラーになっていた）。
      //   更新日で探してから、作成日で絞る（スキャンしたファイルは、作った時に更新日も同じになる）
      const q = "modifiedDate > '" + Utilities.formatDate(new Date(since), 'UTC', "yyyy-MM-dd'T'HH:mm:ss") + "' and trashed = false";
      const files = [];
      try {
        const it = folder.searchFiles(q);
        let seen = 0;
        while (it.hasNext() && files.length < 30 && seen < 200) {
          const f = it.next();
          seen++;
          if (done.indexOf(f.getId()) !== -1 || SCAN_MIME.indexOf(String(f.getMimeType())) === -1) continue;
          const created = f.getDateCreated().getTime();
          if (created < since) continue;
          files.push({ file: f, id: f.getId(), name: f.getName(), created: created });
        }
      } catch (e) {
        console.error('スキャンのフォルダを読めません: ' + (e && e.stack ? e.stack : e));
        res.error = 'スキャンのフォルダを読めませんでした（' + String(e && e.message ? e.message : e).slice(0, 80) + '）。少し待ってから、もう一度「今すぐ確かめる」を押してください。';
      }
      files.sort(function (a, b) { return a.created - b.created; });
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
    }
  }
  scanJsonSet_(SCAN_WAIT_PROPERTY, st.waits);
  scanJsonSet_(SCAN_INBOX_PROPERTY, st.inbox);
  return res;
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
    let created = null, maintId = cleanText_(p.maintenanceId), staleId = '';
    const cid = cleanText_(p.customerId), today = todayYmd_();
    // v0.160.0：画面が覚えていた記録が、もう無い（別の画面で消した・スマホの控えが古い）時は、使わずに探し直す
    if (maintId) {
      const given = findById_(SHEET_MAINT, '実施ID', maintId);
      if (!given || (cid && String(given['顧客ID']) !== cid)) { staleId = maintId; maintId = ''; }
    }
    if (!maintId) {
      if (!cid || !findById_(SHEET_CUSTOMERS, '顧客ID', cid)) throw appError_('notfound', '顧客が見つかりません。画面を更新してから、もう一度押してください。');
      const have = readTable_(SHEET_MAINT).rows.filter(function (m) { return String(m['顧客ID']) === cid && String(m['実施日']) === today && !m['機器ID']; })[0];
      if (have) maintId = String(have['実施ID']);
      else {
        created = saveEntity_('maintenance', { token: p.token, data: {
          '顧客ID': cid, '実施日': today, '種別': MAINT_KIND_REGULAR, '内容': cleanText_(p.summary).slice(0, 2000), '担当スタッフ': me.name
        } }).record;
        maintId = String(created['実施ID']);
      }
    }
    const out = withLock_(function () {
      const t = photoTarget_('maintenance', maintId);
      const cust = findById_(SHEET_CUSTOMERS, '顧客ID', t.customerId);
      const nowMs = Date.now();
      const st = pruneScanState_(scanJsonGet_(SCAN_WAIT_PROPERTY, []), scanJsonGet_(SCAN_INBOX_PROPERTY, []), nowMs);
      const until = nowMs + SCAN_WAIT_MINUTES * 60 * 1000;
      const same = st.waits.filter(function (w) { return w.targetId === t.id; })[0];
      if (same) same.until = until;
      else {
        st.waits.push({
          id: 'SW' + nowMs, target: 'maintenance', targetId: t.id, customerId: t.customerId, custName: cust ? String(cust['顧客名']) : '',
          staff: me.name, staffId: me.id, at: nowMs, until: until
        });
      }
      scanJsonSet_(SCAN_WAIT_PROPERTY, st.waits);
      scanJsonSet_(SCAN_INBOX_PROPERTY, st.inbox);
      return scanStateForClient_({ waits: st.waits, inbox: st.inbox, attached: [], error: '' });
    });
    try { ensureScanTrigger_(); } catch (e) { console.error('スキャンの見張りを作れません: ' + e); }    // 作れなくても、画面に戻った時の確かめで付く
    out.maintenanceId = maintId;
    if (created) out.record = created;
    if (staleId) out.staleId = staleId;
    return out;
  });
}

/** 画面に戻った時・「確かめる」で呼ぶ。新しいスキャンがあれば付ける。@param {{token:string}} params */
function checkScanWait(params) {
  return api_(function () {
    requireSession_((params || {}).token);
    return withLock_(function () {
      try { return scanStateForClient_(scanWatchCore_()); } catch (e) {
        if (e && e.appCode) throw e;
        console.error('スキャンの確かめでエラー: ' + (e && e.stack ? e.stack : e));
        throw appError_('server', 'スキャンを確かめられませんでした（' + String(e && e.message ? e.message : e).slice(0, 80) + '）');
      }
    });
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
 * 振り分け待ちのスキャンを、選んだ保守の記録に付ける（maintenanceId が空なら、付けずに外す）。
 * @param {{token:string, fileId:string, maintenanceId:string}} params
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
      if (p.maintenanceId) {
        if (!item.cands.some(function (c) { return c.targetId === String(p.maintenanceId); })) throw appError_('invalid', '候補の保守の記録から選んでください。');
        let file;
        try { file = DriveApp.getFileById(item.fileId); } catch (e) { throw appError_('notfound', 'スキャンのファイルがドライブから見つかりません。'); }
        attached.push(attachScanFile_(file, { targetId: String(p.maintenanceId), staff: me.name, staffId: me.id }));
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
    withLock_(function () { scanWatchCore_(); });
  } catch (err) {
    console.error('スキャンの見張りでエラー: ' + (err && err.stack ? err.stack : err));
  }
}
