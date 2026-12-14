var FILE_VERSIONS_ = (typeof FILE_VERSIONS_ !== 'undefined' && FILE_VERSIONS_) || {}; FILE_VERSIONS_['Scan.gs'] = '0.166.0';   // このファイルの版（差し替え漏れの確かめ）
/**
 * スキャンした保守の報告書を、あとから保守の記録に付ける（v0.166.0）
 *
 *   1. Google ドライブのアプリで、共通のフォルダに報告書をスキャンして保存する（いつでもよい）
 *   2. 保守の画面（スマホ）か、保守の記録の窓で「スキャンから選んで付ける」を押す
 *   3. 共通フォルダにある、まだ付けていないPDF・画像が新しい順に出るので、選んで付ける
 *      付けたファイルは、添付のフォルダへ移す（共通フォルダには残らない＝一覧から消える）
 *
 *   v0.154.0〜0.165.0 は「スキャン待ち（10分）」を作り、1分ごとのトリガーで自動で付けていた。
 *   待ちの時間に間に合わない・別の顧客と重なると振り分けが要る、で使いにくかったので、選んで付ける形にした。
 */

const SCAN_OLD_PROPERTIES = ['SCAN_WAITS', 'SCAN_INBOX'];     // v0.165.0 までの「スキャン待ち」の残り（見つけたら消す）
const SCAN_DONE_PROPERTY = 'SCAN_DONE_FILES';
const SCAN_TRIGGER_FUNCTION = 'runScanWatch';
const SCAN_DONE_MAX = 300;             // 付けたファイルIDを覚えておく数（移せずにコピーした元が、共通フォルダに残った時のため）
const SCAN_LIST_DAYS = 60;             // 一覧に出す、共通フォルダのファイルの古さ
const SCAN_LIST_MAX = 60;              // 一覧に出す数
const SCAN_LINK_MAX = 20;              // 1回で付けられる数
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
  logAudit_(ent.label + '追加', rec['実施ID'], cid, '', '', 'スキャンを付ける', staff || '');
  return Object.assign({ _created: true }, rec);
}

/** ドライブのファイルを、保守の記録の添付にする（添付のフォルダへ移す）。to: {customerId, targetId, staff, staffId} */
function attachScanFile_(file, to) {
  const row = scanMaintRow_(to.customerId, to.targetId, to.staff, '');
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
    'お客様に見せる': NO, '登録者': to.staff || '', '登録日時': nowStamp_(), '対象区分': t.label, '対象ID': t.id, 'サムネイル': '', '登録者ID': to.staffId || ''
  });
  logAudit_('スキャン取り込み', id, t.customerId, t.label + ' ' + t.id, '', name, to.staff || '');
  return { attachId: id, name: name, targetId: t.id, customerId: t.customerId };
}

/** v0.165.0 までの「スキャン待ち」のトリガーとプロパティを片づける（あれば） */
function cleanupOldScanWait_() {
  try {
    const props = PropertiesService.getScriptProperties();
    SCAN_OLD_PROPERTIES.forEach(function (k) { if (props.getProperty(k) !== null) props.deleteProperty(k); });
    ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === SCAN_TRIGGER_FUNCTION) ScriptApp.deleteTrigger(t); });
  } catch (e) { console.warn('前のスキャン待ちを片づけられませんでした: ' + e); }
}

/** 共通フォルダ（設定「報告書スキャンのフォルダ」）を開く。開けなければ appError_ */
function scanFolder_() {
  const folderId = driveFolderId_(getSettings_()['報告書スキャンのフォルダ']);
  if (!folderId) throw appError_('setup', '設定「報告書スキャンのフォルダ」が空です。管理者に、スキャンを保存する共通フォルダのURLを入れてもらってください。');
  try { return DriveApp.getFolderById(folderId); } catch (e) {
    throw appError_('setup', 'スキャンのフォルダが開けません。設定「報告書スキャンのフォルダ」と、フォルダの共有を確かめてください。');
  }
}

/**
 * 一覧に出すファイルを選んで並べる（テストできるように、ドライブを使わない形で）。
 *   付けたもの（done）・PDFと画像でないもの・古いものを外し、新しい順に max 件まで。
 * @param {Array<{id:string, mime:string, created:number}>} files
 */
function pickScanFiles_(files, done, sinceMs, max) {
  return files.filter(function (f) { return done.indexOf(f.id) === -1 && SCAN_MIME.indexOf(f.mime) !== -1 && f.created >= sinceMs; })
    .sort(function (a, b) { return b.created - a.created; })
    .slice(0, max);
}

/**
 * 共通フォルダにある、まだ付けていないスキャンの一覧。@param {{token:string}} params
 * @return {{folderUrl:string, files:Array<{id,name,created,size,mime,url}>, more:boolean}}
 */
function listScanFiles(params) {
  return api_(function () {
    requireSession_((params || {}).token);
    cleanupOldScanWait_();
    const folder = scanFolder_();
    const since = Date.now() - SCAN_LIST_DAYS * 24 * 3600 * 1000;
    const done = scanJsonGet_(SCAN_DONE_PROPERTY, []);
    const q = "modifiedDate > '" + Utilities.formatDate(new Date(since), 'UTC', "yyyy-MM-dd'T'HH:mm:ss") + "' and trashed = false";
    const raw = [];
    try {
      const it = folder.searchFiles(q);
      while (it.hasNext() && raw.length < 300) {
        const f = it.next();
        raw.push({ id: f.getId(), name: f.getName(), mime: String(f.getMimeType()), created: f.getDateCreated().getTime(), size: f.getSize() });
      }
    } catch (e) {
      console.error('スキャンのフォルダを読めません: ' + (e && e.stack ? e.stack : e));
      throw appError_('server', 'スキャンのフォルダを読めませんでした（' + String(e && e.message ? e.message : e).slice(0, 80) + '）。少し待ってから、もう一度開いてください。');
    }
    const all = pickScanFiles_(raw, done, since, SCAN_LIST_MAX + 1);
    return {
      folderUrl: scanFolderUrl_(folder.getId()),
      files: all.slice(0, SCAN_LIST_MAX).map(function (f) {
        return { id: f.id, name: f.name, created: f.created, size: f.size, mime: f.mime, url: 'https://drive.google.com/file/d/' + f.id + '/view' };
      }),
      more: all.length > SCAN_LIST_MAX,
      v: FILE_VERSIONS_['Scan.gs']
    };
  });
}

/**
 * 選んだスキャンを、保守の記録に付ける。
 *   maintenanceId があればその記録に、無ければ その顧客の今日の保守の記録（無ければ作る）に付ける。
 * @param {{token:string, fileIds:string[], customerId:string, maintenanceId:string, summary:string}} params
 */
function linkScanFiles(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token);
    const ids = (Array.isArray(p.fileIds) ? p.fileIds : []).map(function (x) { return String(x || '').trim(); })
      .filter(function (x, i, all) { return /^[A-Za-z0-9_-]{10,}$/.test(x) && all.indexOf(x) === i; });
    if (!ids.length) throw appError_('invalid', '付けるスキャンを選んでください。');
    if (ids.length > SCAN_LINK_MAX) throw appError_('invalid', '1回で付けられるのは' + SCAN_LINK_MAX + '件までです。');
    const folder = scanFolder_(), folderId = folder.getId();
    const wantId = cleanText_(p.maintenanceId);
    return withLock_(function () {
      const row = scanMaintRow_(cleanText_(p.customerId), wantId, me.name, cleanText_(p.summary));
      const to = { customerId: String(row['顧客ID']), targetId: String(row['実施ID']), staff: me.name, staffId: me.id };
      const done = scanJsonGet_(SCAN_DONE_PROPERTY, []);
      const res = { attached: [], errors: [], maintenanceId: to.targetId };
      ids.forEach(function (id) {
        let file = null;
        try { file = DriveApp.getFileById(id); } catch (e) { file = null; }
        if (!file || file.isTrashed()) { res.errors.push('スキャンが見つかりません（別の人が付けたか、消されました）。'); return; }
        const name = file.getName();
        // 共通フォルダの中のファイルだけ（ほかのドライブのファイルは動かさない）
        let inFolder = false;
        const parents = file.getParents();
        while (parents.hasNext()) { if (parents.next().getId() === folderId) { inFolder = true; break; } }
        if (!inFolder || done.indexOf(id) !== -1) { res.errors.push('「' + name + '」は、もう付けてあるか、共通フォルダにありません。'); return; }
        if (SCAN_MIME.indexOf(String(file.getMimeType())) === -1) { res.errors.push('「' + name + '」は PDF・画像ではないので付けられません。'); return; }
        if (file.getSize() > SCAN_FILE_MAX_BYTES) { res.errors.push('「' + name + '」は大きすぎるので付けませんでした（20MBまで）。'); return; }
        try {
          res.attached.push(attachScanFile_(file, to));
          done.push(id);
        } catch (e) {
          res.errors.push('「' + name + '」を付けられませんでした：' + (e && e.message ? e.message : e));
        }
      });
      scanJsonSet_(SCAN_DONE_PROPERTY, done.slice(-SCAN_DONE_MAX));
      if (row._created) { const r = Object.assign({}, row); delete r._created; res.record = toClient_('maintenance', r); }
      if (wantId && wantId !== to.targetId) res.staleId = wantId;
      return res;
    });
  });
}

/** v0.165.0 までの1分ごとのトリガーが残っていた時に呼ばれる。もう使わないので、トリガーを消すだけ */
function runScanWatch(e) {
  const uid = e && typeof e.triggerUid === 'string' ? e.triggerUid : '';
  if (!uid) return;
  const real = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === SCAN_TRIGGER_FUNCTION && String(t.getUniqueId()) === uid; });
  if (!real) return;
  cleanupOldScanWait_();
}
