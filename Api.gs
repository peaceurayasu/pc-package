var FILE_VERSIONS_ = (typeof FILE_VERSIONS_ !== 'undefined' && FILE_VERSIONS_) || {}; FILE_VERSIONS_['Api.gs'] = '0.181.0';   // このファイルの版（差し替え漏れの確かめ）
/**
 * Api.gs … 管理画面を Cloudflare Pages などの別のサイトから出す時の入口（v0.169.0）
 *
 *   GAS の画面（google.script.run）と同じ関数を、JSON の POST で呼べるようにする。
 *   送り方： POST {ウェブアプリURL}?api=1  本文 {"fn":"関数名","p":{…}}（Content-Type: text/plain）
 *   返事：  関数の返事（{ok:true,…} か {ok:false,error,message}）を JSON で
 *
 *   呼べるのは、下の一覧の関数だけ（管理画面が使うもの）。初期設定・トリガー・移行の関数は呼べない。
 *   ログインの確かめは、今までどおり各関数の中（トークン）で行う。
 */

/** 管理画面から呼べる関数（画面で call(…) しているもの。テストで、画面と食い違っていないか確かめる） */
const ADMIN_API_FNS = [
  'addAllocation', 'addOption', 'changeMyPassword', 'convertProject', 'createLayout', 'deleteActivity', 'deleteAttachment',
  'deleteCredential', 'deleteDevice', 'deleteLayout', 'deleteLicense', 'deleteLoan', 'deleteMaintenance', 'deleteMaker',
  'deleteMemo', 'deleteNetDevice', 'deleteNotice', 'deleteProject', 'deleteRental', 'deleteRepair', 'deleteSalesLog',
  'deleteWinInfo', 'ensurePendingCustomer', 'getAlerts', 'getAuditLog', 'getBootstrap', 'getCalendarDrafts', 'getCalendarWeek', 'getChanges', 'getDeviceDiagnostics',
  'getDiagReport', 'getDiagReportPdf', 'getLayout', 'getMonthlyReport', 'getPhoto', 'getPortalUrl', 'getReceiveInfo',
  'getShellInfo', 'getToolRelease', 'getViewChanges', 'importWinInfo', 'issuePortalToken', 'issueReceiveToken', 'linkScanFiles',
  'listActivities', 'listAttachments', 'listCredentials', 'listLayouts', 'listNetDevices', 'listPhotos', 'listScanFiles',
  'listStaff', 'login', 'loginWithRemember', 'logout', 'moveDevice', 'pinWinInfo', 'planMaintenance', 'publishReport',
  'refreshFeed', 'registerMaintenancePlan', 'removeAllocation', 'removeLayoutImage', 'renameLayout', 'renewResume',
  'resetStaffPassword', 'resolveAlert', 'resumeSession', 'revealCredential', 'saveActivity', 'saveCredential', 'saveCustomer',
  'saveDevice', 'saveLayout', 'saveLayoutImage', 'saveLicense', 'saveLicenseBulk', 'saveLoan', 'saveLogo', 'saveMaintenance',
  'saveMaker', 'saveMemo', 'saveMyStartView', 'saveMyView', 'saveNetDevice', 'saveNotice', 'saveProject', 'saveRental',
  'saveRepair', 'saveSalesLog', 'saveSettings', 'saveStaff', 'saveToolRelease', 'saveWinInfo', 'sendAlertMailNow', 'sendChatTest',
  'setAttachmentVisible', 'setOptionActive', 'unresolveAlert', 'uploadAttachment', 'uploadPhoto', 'warmAfterSave',
];

/** doPost から呼ぶ。?api=1 の時だけ */
function isAdminApiRequest_(e) {
  return !!(e && e.parameter && e.parameter.api === '1');
}

/** 本文を読んで、決めた関数を呼ぶ。返すのは JSON にできるオブジェクト */
function adminApiCore_(e) {
  let req = null;
  try { req = JSON.parse((e && e.postData && e.postData.contents) || 'null'); } catch (err) { req = null; }
  if (!req || typeof req !== 'object' || typeof req.fn !== 'string') return { ok: false, error: 'invalid', message: '呼び出しの形が正しくありません。' };
  const fn = req.fn;
  if (ADMIN_API_FNS.indexOf(fn) === -1) return { ok: false, error: 'invalid', message: '使えない呼び出しです。' };
  const target = globalThis[fn];
  if (typeof target !== 'function') return { ok: false, error: 'invalid', message: '使えない呼び出しです。サーバーのファイルが古いかもしれません。' };
  const p = req.p && typeof req.p === 'object' && !Array.isArray(req.p) ? req.p : {};
  try {
    const r = target(p);
    return r === undefined ? null : r; // google.script.run と同じく、返事なしは null
  } catch (err) {
    console.error('API で予期しないエラー（' + fn + '）: ' + (err && err.stack ? err.stack : err));
    return { ok: false, error: 'server', message: 'サーバーでエラーが起きました。少し待ってからもう一度試してください。' };
  }
}

/**
 * 画面を出す前に要る、会社名・ロゴ・版（ログインの前でも見られるもの。GAS の画面ではテンプレートに入れていた値）
 */
function getShellInfo() {
  return api_(function () {
    const brand = isSetupDone_() ? brandCached_() : { company: '', logo: '' };
    return { company: brand.company, logo: brand.logo, appName: APP_NAME, appVersion: APP_VERSION, rememberDays: REMEMBER_DAYS };
  });
}
