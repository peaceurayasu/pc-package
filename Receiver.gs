/**
 * Receiver.gs … PC情報収集ツール（PCInfoTool）からの受信
 *
 * ツールの設定
 *   送信先URL   … このウェブアプリのURL（.../exec）
 *   APIトークン … 顧客ごとに発行した「受信トークン」
 *
 * 動き
 *   - 受信トークンで顧客を決める。トークンが無い・違う送信は受け付けない
 *   - 同じ顧客の中で、シリアルが同じ機器を探す。無ければ機器を自動で登録する
 *   - 台帳（機器シート）の手入力した内容は上書きしない。空いている メーカー・機種名・シリアル だけ埋める
 *   - ツールの値は「機器診断」シートに、1機器1行で最新の値を持つ
 *
 * 公開関数：doPost / issueReceiveToken / getReceiveInfo / getDeviceDiagnostics / listNetDevices / saveNetDevice / deleteNetDevice
 */
var FILE_VERSIONS_ = (typeof FILE_VERSIONS_ !== 'undefined' && FILE_VERSIONS_) || {}; FILE_VERSIONS_['Receiver.gs'] = '0.181.0';   // このファイルの版（差し替え漏れの確かめ。v0.111.0）

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 収集ツールからの送信を受ける（?api=1 の時は、管理画面の呼び出し） */
function doPost(e) {
  // v0.169.0：管理画面（Cloudflare Pages など）からの呼び出しは Api.gs へ
  if (isAdminApiRequest_(e)) return jsonOutput_(adminApiCore_(e));
  let result;
  try {
    result = receiveCore_(e);
    result.ok = true;
    try { flushChatQueue_(); } catch (err) { console.warn('チャットの通知を送れませんでした: ' + err); }      // v0.176.0
  } catch (err) {
    if (err && err.appCode) {
      result = { ok: false, error: err.appCode, message: err.message };
    } else {
      console.error('受信で予期しないエラー: ' + (err && err.stack ? err.stack : err));
      result = { ok: false, error: 'server', message: 'サーバーでエラーが起きました。' };
    }
  }
  return jsonOutput_(result);
}

function isJunkSerial_(serial) {
  return !serial || serial.length < 5 || JUNK_SERIAL.test(serial);
}

/** ツールが取ってきたメーカー名を、選択肢の値に当てはめる。当てはまらなければ '' */
function normalizeMaker_(raw, options) {
  const s = String(raw || '').toLowerCase();
  if (!s) return '';
  const active = (options['メーカー'] || []).filter(function (o) { return o.active; }).map(function (o) { return o.value; });
  for (let i = 0; i < active.length; i++) {
    if (active[i].toLowerCase() === s) return active[i];
  }
  for (let i = 0; i < MAKER_ALIASES.length; i++) {
    const key = MAKER_ALIASES[i][0];
    // 'hp' や 'nec' のような短い語は、語の区切りで一致した時だけ当てはめる
    const hit = key.length <= 3 ? new RegExp('(^|[^a-z])' + key + '([^a-z]|$)').test(s) : s.indexOf(key) !== -1;
    if (hit && active.indexOf(MAKER_ALIASES[i][1]) !== -1) return MAKER_ALIASES[i][1];
  }
  return '';
}

/** バッテリーの情報から、ノートかデスクトップかを推測する。分からなければ '' */
function guessDeviceKind_(batteryText, options) {
  const s = String(batteryText || '');
  if (!s) return '';
  const guess = s.indexOf('バッテリーなし') !== -1 ? 'デスクトップ' : 'ノート';
  const ok = (options['機器種類'] || []).some(function (o) { return o.active && o.value === guess; });
  return ok ? guess : '';
}

/** 「仮受付（未割り当て）」の顧客のID。無ければ作る（withLock_ の中で呼ぶ） */
function pendingCustomerId_(actor) {
  return withLock_(function () {
    const found = readTable_(SHEET_CUSTOMERS).rows.filter(function (c) { return c['顧客名'] === PENDING_CUSTOMER_NAME; })[0];
    if (found) return String(found['顧客ID']);
    const now = nowStamp_();
    const id = nextId_(SHEET_CUSTOMERS, '顧客ID', ENTITIES.customer.prefix, ENTITIES.customer.digits);
    appendRecord_(SHEET_CUSTOMERS, {
      '顧客ID': id, '顧客名': PENDING_CUSTOMER_NAME, '状態': '有効', '保守契約': 'なし',
      '備考': 'トークンなしで届いたPCの置き場。機器を開いて、顧客を選び直して振り分ける。', '登録日時': now, '更新日時': now
    });
    logAudit_('顧客自動登録', id, id, '', '', PENDING_CUSTOMER_NAME, actor || '収集ツール（トークンなし）');
    return id;
  });
}

/**
 * 機器を「仮受付（未割り当て）」に戻す時に使う、仮受付の顧客を返す（無ければ作る。管理者・v0.179.0）。
 *   戻す処理そのものは、ふつうの「機器の顧客を移す」（moveDevice）で行う。
 * @param {{token:string}} params
 */
function ensurePendingCustomer(params) {
  return api_(function () {
    const me = requireSession_((params || {}).token, true);
    const id = pendingCustomerId_(me.name);
    return { customer: toClient_('customer', findById_(SHEET_CUSTOMERS, '顧客ID', id)), warm: SHEET_CUSTOMERS };
  });
}

function receiveCore_(e) {
  if (!isSetupDone_()) throw appError_('setup', '初期設定が終わっていません。');
  const body = e && e.postData && e.postData.contents;
  if (typeof body !== 'string' || !body) throw appError_('invalid', '送信の中身がありません。');
  if (body.length > REPORT_MAX_CHARS) throw appError_('invalid', '送信が大きすぎます。');
  let payload;
  try { payload = JSON.parse(body); } catch (err) { throw appError_('invalid', '送信の形式が正しくありません。'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw appError_('invalid', '送信の形式が正しくありません。');
  const isReport = payload.kind === 'report';
  // レポート（v0.25.0）だけは大きくてよい。ふつうの送信は、これまでどおりの上限
  if (!isReport && body.length > RECEIVE_MAX_CHARS) throw appError_('invalid', '送信が大きすぎます。');

  const denied = function () { return appError_('unauthorized', 'APIトークンが正しくありません。'); };
  const token = payload.token;
  const cache = CacheService.getScriptCache();
  const tokenless = token === undefined || token === null || token === '';
  let customerId;
  if (tokenless) {
    // トークンなしの仮受付（v0.54.0）：管理者が設定「トークンなしの仮受付」を「はい」にしている間だけ。
    //   届いたPCは「仮受付（未割り当て）」の顧客に入れる（管理者が、機器ごとに本当の顧客へ移す）。
    //   間違ったトークンは、仮受付を開いていても断る。制限：全体で10分に60回・6時間に新しい機器30台まで。
    if (getSettings_()['トークンなしの仮受付'] !== YES) throw denied();
    const pcount = Number(cache.get('rcv_pending')) || 0;
    if (pcount >= PENDING_MAX_PER_10MIN) throw appError_('busy', '送信が多すぎます。しばらく待ってください。');
    cache.put('rcv_pending', String(pcount + 1), 600);
    customerId = pendingCustomerId_();
  } else {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw denied();
    const customer = readTable_(SHEET_CUSTOMERS).rows.filter(function (r) { return r['受信トークン'] === token; })[0];
    if (!customer || customer['状態'] !== '有効') throw denied();
    customerId = String(customer['顧客ID']);

    // 同じ顧客からの送りすぎを止める（トークンが漏れた時に、機器を大量に作られないように）
    const rateKey = 'rcv_' + customerId;
    const count = Number(cache.get(rateKey)) || 0;
    if (count >= RECEIVE_MAX_PER_10MIN) throw appError_('busy', '送信が多すぎます。しばらく待ってください。');
    cache.put(rateKey, String(count + 1), 600);
  }

  if (isReport) return receiveReport_(customerId, payload, tokenless);
  if (payload.kind === 'netscan') return receiveNetScan_(customerId, payload, tokenless);

  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : {};
  const text = function (v, max) {
    if (v === null || v === undefined || typeof v === 'object') return '';
    return cleanText_(v, max);
  };

  // 機器診断シートに入れる値
  const diag = {};
  DIAG_MAP.forEach(function (m) {
    const raw = data[m[0]];
    if (m[2] === 'number') {
      const n = parseInt(raw, 10);
      diag[m[1]] = isFinite(n) && n >= 0 && n < 1e9 ? n : '';
    } else if (m[2] === 'text') {
      diag[m[1]] = text(raw, m[3]).replace(/\n/g, ' ');
    } else {
      diag[m[1]] = text(raw, m[3]);
    }
  });
  const serial = (text(payload.serial, 100) || diag['シリアル']).replace(/\n/g, ' ');
  diag['シリアル'] = serial;
  const computerName = diag['コンピューター名'];
  const junk = isJunkSerial_(serial);
  if (junk && !computerName) throw appError_('invalid', 'シリアルもコンピューター名も取れていないので、機器を見分けられません。');

  return withLock_(function () {
    const options = getOptions_();
    const allDevices = readTable_(SHEET_DEVICES).rows;
    const mine = allDevices.filter(function (d) { return String(d['顧客ID']) === customerId; });
    const preferLive = function (list) {
      return list.filter(function (d) { return d['状況'] !== '廃棄'; })[0] || list[0] || null;
    };
    let device = null;
    if (!junk) {
      const key = serial.toLowerCase();
      const bySerial = function (list) { return preferLive(list.filter(function (d) { return String(d['シリアル']).trim().toLowerCase() === key; })); };
      // トークンなし（仮受付）の時は、振り分け済みの機器も含めて、シリアルが同じ機器を探す（v0.66.0）。
      //   見つかれば、その機器（元の顧客のまま）の診断を更新する。仮受付に重複して作らない
      device = bySerial(tokenless ? allDevices : mine);
    } else {
      // シリアルが使えない時は、前に同じコンピューター名で受けた機器を探す
      const name = computerName.toLowerCase();
      const ids = {};
      readTable_(SHEET_DIAGNOSTICS).rows.forEach(function (r) {
        if (String(r['コンピューター名']).toLowerCase() === name) ids[String(r['機器ID'])] = true;
      });
      device = preferLive(mine.filter(function (d) { return ids[String(d['機器ID'])]; }));
    }

    // v0.181.0：顧客のトークンで届いて、その顧客に無い時は、仮受付（未割り当て）の機器も探す。
    //   見つかれば、新しく作らずに、その機器を（対応・修理なども一緒に）この顧客へ移す（前は顧客側に二重に作っていた）
    let movedFromPending = false;
    if (!device && !tokenless) {
      const pend = readTable_(SHEET_CUSTOMERS).rows.filter(function (c) { return c['顧客名'] === PENDING_CUSTOMER_NAME; })[0];
      const pendDevs = pend ? allDevices.filter(function (d) { return String(d['顧客ID']) === String(pend['顧客ID']) && d['状況'] !== '廃棄'; }) : [];
      if (pendDevs.length) {
        let hit = null;
        if (!junk) {
          const skey = serial.toLowerCase();
          hit = pendDevs.filter(function (d) { return String(d['シリアル']).trim().toLowerCase() === skey; })[0] || null;
        } else if (computerName) {
          const cname = computerName.toLowerCase(), pids = {};
          pendDevs.forEach(function (d) { pids[String(d['機器ID'])] = true; });
          const g = readTable_(SHEET_DIAGNOSTICS, DIAG_LEAN_SKIP).rows.filter(function (r) { return pids[String(r['機器ID'])] && String(r['コンピューター名']).toLowerCase() === cname; })[0];
          hit = g ? pendDevs.filter(function (d) { return String(d['機器ID']) === String(g['機器ID']); })[0] : null;
        }
        if (hit) {
          moveDeviceCore_(hit, customerId, '収集ツール（仮受付から自動で移動）');
          hit['顧客ID'] = customerId;
          device = hit;
          movedFromPending = true;
        }
      }
    }

    if (device) customerId = String(device['顧客ID']);
    const now = nowStamp_();
    const maker = normalizeMaker_(diag['メーカー（取得値）'], options);
    const model = /^(取得失敗|不明)$/.test(diag['機種名（取得値）']) ? '' : diag['機種名（取得値）'];
    let created = false;
    let deviceId;
    if (!device) {
      if (tokenless) {
        const made = Number(cache.get('rcv_pending_new')) || 0;
        if (made >= PENDING_MAX_NEW_PER_6H) throw appError_('busy', '仮受付で新しく作れる機器の数（6時間に' + PENDING_MAX_NEW_PER_6H + '台）に達しました。');
        cache.put('rcv_pending_new', String(made + 1), 21600);
      }
      deviceId = nextId_(SHEET_DEVICES, '機器ID', ENTITIES.device.prefix, ENTITIES.device.digits);
      appendRecord_(SHEET_DEVICES, {
        '機器ID': deviceId, '顧客ID': customerId, '状況': '使用中',
        '種類': guessDeviceKind_(diag['バッテリー状態'], options),
        'メーカー': maker, '機種名': model, 'シリアル': junk ? '' : serial,
        '備考': tokenless ? '収集ツールから自動で登録（トークンなし・仮受付。本当の顧客を選んでください）' : '収集ツールから自動で登録', '登録日時': now, '更新日時': now
      });
      logAudit_('機器自動登録', deviceId, customerId, '', '', [computerName, model, junk ? '' : serial].filter(function (x) { return x; }).join(' / '), tokenless ? '収集ツール（トークンなし）' : '収集ツール');
      created = true;
      queueChat_('pc_new', '🖥 新しいPCが届きました：' + chatCustName_(customerId) + '｜' + [computerName, maker, model].filter(function (x) { return x; }).join(' ') + '（' + deviceId + '）');
    } else {
      deviceId = String(device['機器ID']);
      const fill = {};
      if (!device['メーカー'] && maker) fill['メーカー'] = maker;
      if (!device['機種名'] && model) fill['機種名'] = model;
      if (!device['シリアル'] && !junk) fill['シリアル'] = serial;
      if (Object.keys(fill).length) {
        fill['更新日時'] = now;
        updateRecord_(SHEET_DEVICES, device._row, fill);
      }
    }

    diag['機器ID'] = deviceId;
    diag['受信日時'] = now;
    const existing = findById_(SHEET_DIAGNOSTICS, '機器ID', deviceId);
    if (existing) updateRecord_(SHEET_DIAGNOSTICS, existing._row, diag);
    else appendRecord_(SHEET_DIAGNOSTICS, diag);
    // 登録先の顧客名も返す（ツールがログに出す。どこに入ったかを、PC側で確かめられるように。v0.66.1）
    const owner = readTable_(SHEET_CUSTOMERS).rows.filter(function (c) { return String(c['顧客ID']) === customerId; })[0];
    if (movedFromPending) queueChat_('pc_new', '🖥 仮受付のPCを、送ってきた顧客へ移しました：' + chatCustName_(customerId) + '｜' + [computerName, maker, model].filter(function (x) { return x; }).join(' ') + '（' + deviceId + '）');
    return { deviceId: deviceId, created: created, customerName: owner ? String(owner['顧客名']) : '', movedFromPending: movedFromPending };
  });
}

// ---------------------------------------------------------------------------
// 収集ツールのレポート（v0.25.0）
//   ツール v1.7.0〜 は、ふつうの送信の後に、作ったレポート（HTML）を kind:'report' で送ってくる。
//   その顧客の機器のうち、シリアル（取れない時はコンピューター名）が合う機器に貼り付ける。
//   ファイルは共有しない（画面からは getDiagReport で中身を読んで、枠の中に出す）。1台に3つまで残す。
// ---------------------------------------------------------------------------
function receiveReport_(customerId, payload, tokenless) {
  const serial = cleanText_(payload.serial, 100).replace(/\n/g, ' ');
  const computerName = cleanText_(payload.computerName, 60).replace(/\n/g, ' ');
  if (typeof payload.base64 !== 'string' || !payload.base64) throw appError_('invalid', 'レポートの中身がありません。');
  const bytes = decodeUpload_(payload.base64, REPORT_MAX_BYTES);
  const head = bytesToAscii_(bytes.slice(0, 600)).toLowerCase();
  if (head.indexOf('<html') === -1 && head.indexOf('<!doctype html') === -1) throw appError_('invalid', 'レポートの形式が正しくありません。');

  return withLock_(function () {
    // トークンなしの時は、振り分け済みの機器にも貼り付ける（v0.66.0）
    const devices = readTable_(SHEET_DEVICES).rows.filter(function (d) { return tokenless || String(d['顧客ID']) === customerId; });
    const devIds = {};
    devices.forEach(function (d) { devIds[String(d['機器ID'])] = d; });
    const diags = readTable_(SHEET_DIAGNOSTICS, DIAG_LEAN_SKIP).rows.filter(function (g) { return devIds[String(g['機器ID'])]; });
    let diag = null;
    if (!isJunkSerial_(serial)) {
      const key = serial.toLowerCase();
      diag = diags.filter(function (g) { return String(g['シリアル']).trim().toLowerCase() === key; })[0] || null;
    }
    if (!diag && computerName) {
      const name = computerName.toLowerCase();
      diag = diags.filter(function (g) { return String(g['コンピューター名']).toLowerCase() === name; })[0] || null;
    }
    if (!diag) throw appError_('notfound', 'このPCの情報がまだ届いていないので、レポートを貼り付けられません。');
    const deviceId = String(diag['機器ID']);
    customerId = String(devIds[deviceId]['顧客ID']);
    const now = nowStamp_();
    const stamp = now.replace(/[^0-9]/g, '').slice(0, 12);
    const name = 'レポート_' + (computerName || deviceId).replace(/[\n\\\/:*?"<>|]/g, '_').slice(0, 40) + '_' + stamp + '.html';
    const file = filesFolder_().createFile(Utilities.newBlob(bytes, 'text/html', customerId + '_' + name));
    const id = nextId_(SHEET_ATTACH, '添付ID', 'F', 5);
    appendRecord_(SHEET_ATTACH, {
      '添付ID': id, '顧客ID': customerId, 'ファイル名': name, 'DriveファイルID': file.getId(), 'サイズ': bytes.length, '種類': 'text/html',
      'お客様に見せる': NO, '登録者': '収集ツール', '登録日時': now, '対象区分': REPORT_TARGET_LABEL, '対象ID': deviceId, '登録者ID': ''
    });
    updateRecord_(SHEET_DIAGNOSTICS, diag._row, { 'レポート添付ID': id, 'レポート受信日時': now });
    // 古いレポートを消す（新しいものから3つ残す）。下の行から消す
    const olds = attachRows_().filter(function (r) { return r['対象区分'] === REPORT_TARGET_LABEL && String(r['対象ID']) === deviceId; })
      .sort(function (a, b) { return String(b['登録日時']) < String(a['登録日時']) ? -1 : String(b['登録日時']) > String(a['登録日時']) ? 1 : b._row - a._row; })
      .slice(REPORT_KEEP_PER_DEVICE)
      .sort(function (a, b) { return b._row - a._row; });
    olds.forEach(function (r) { trashFile_(r['DriveファイルID']); trashReportPdf_(r['添付ID']); deleteRecord_(SHEET_ATTACH, r._row); });
    logAudit_('収集レポート受信', id, customerId, '', '', name, '収集ツール');
    return { deviceId: deviceId, attachmentId: id };
  });
}

// ---------------------------------------------------------------------------
// ネットワーク機器台帳（v0.163.0）
//   収集ツール v1.16.0〜 の「ネットワーク診断」→「機器スキャン」の結果を kind:'netscan' で受ける。
//   送ってきたPC（シリアル、取れない時はコンピューター名）が入っている顧客の台帳に入れる。
//   同じ機器は MAC アドレスで見分ける（MAC が取れない時は、ネットワーク＋IP）。見つけるたびに最終発見日時を更新する。
//   スマホなどのランダムな MAC と、スキャンしたPC自身は入れない。シートは最初の受信で作る（初期設定は要らない）。
// ---------------------------------------------------------------------------
const NETSCAN_MAX_DEVICES = 300;          // 1回の送信で受ける機器の数
const NETDEV_MAX_PER_CUSTOMER = 1000;     // 1顧客の台帳に入れる上限（これを超える新しい機器は入れない）
const NETDEV_SKIP_KINDS = ['このPC', 'スマホ・タブレット（推定）'];

function normalizeMac_(v) {
  const hex = String(v === null || v === undefined ? '' : v).toUpperCase().replace(/[^0-9A-F]/g, '');
  if (hex.length !== 12 || /^0{12}$|^F{12}$/.test(hex)) return '';
  return hex.match(/../g).join('-');
}
/** ランダム（プライベート）MAC。スマホ・タブレットが Wi-Fi ごとに変えるので、台帳には入れない */
function isRandomMac_(mac) { return /^.[26AE]/.test(String(mac || '')); }
function cleanIpv4_(v) {
  const s = String(v === null || v === undefined ? '' : v).trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return '';
  return s.split('.').every(function (n) { return Number(n) <= 255; }) ? s.split('.').map(Number).join('.') : '';
}

/**
 * 送られてきたスキャン結果を、決めた形にそろえる（テストする）。
 * @return {{network:string, devices:Array<{ip:string, mac:string, host:string, kind:string, title:string, server:string, ports:string, vendor:string}>}}
 */
function cleanNetScan_(payload) {
  const p = payload || {};
  const net = p.network && typeof p.network === 'object' ? p.network : {};
  const myIp = cleanIpv4_(net.ip);
  const prefix = parseInt(net.prefix, 10);
  let network = '';
  if (myIp && prefix >= 8 && prefix <= 32) {
    const n = myIp.split('.').reduce(function (a, b) { return a * 256 + Number(b); }, 0);
    const size = Math.pow(2, 32 - prefix);
    const base = Math.floor(n / size) * size;
    network = [base >>> 24 & 255, base >>> 16 & 255, base >>> 8 & 255, base & 255].join('.') + '/' + prefix;
  }
  const text = function (v, max) { return v === null || v === undefined || typeof v === 'object' ? '' : cleanText_(v, max).replace(/\n/g, ' ').trim(); };
  const list = Array.isArray(p.devices) ? p.devices.slice(0, NETSCAN_MAX_DEVICES) : [];
  const seen = {};
  const out = [];
  list.forEach(function (d) {
    if (!d || typeof d !== 'object') return;
    const ip = cleanIpv4_(d.ip);
    if (!ip || ip === myIp) return;
    const kind = text(d.kind, 40);
    if (NETDEV_SKIP_KINDS.indexOf(kind) !== -1) return;
    const mac = normalizeMac_(d.mac);
    if (mac && isRandomMac_(mac)) return;
    const key = mac ? 'm:' + mac : 'i:' + ip;
    if (seen[key]) return;
    seen[key] = true;
    const ports = (Array.isArray(d.ports) ? d.ports : String(d.ports || '').split(/[^0-9]+/))
      .map(function (x) { return parseInt(x, 10); }).filter(function (x) { return x > 0 && x < 65536; })
      .filter(function (x, i, a) { return a.indexOf(x) === i; }).sort(function (a, b) { return a - b; }).slice(0, 20);
    out.push({ ip: ip, mac: mac, host: text(d.host, 120), kind: kind || '不明', title: text(d.title, 120), server: text(d.server, 120), ports: ports.join(' '), vendor: text(d.vendor, 60),
      risks: d.risks === undefined || d.risks === null ? null : text(d.risks, 300) });     // risks：v1.18.0〜のツールだけ送る（null ＝ 送ってこない。消さない）
  });
  return { network: network, devices: out };
}

/**
 * 台帳の行（その顧客のもの）と、そろえたスキャン結果から、書き換える行と足す行を決める（テストする）。
 * @return {{updates:Array<{row:Object, changes:Object}>, adds:Array<Object>}} adds は ID なし
 */
function mergeNetScan_(rows, scan, now, pcName) {
  const byMac = {}, byIp = {};
  rows.forEach(function (r) {
    const mac = normalizeMac_(r['MACアドレス']);
    if (mac) byMac[mac] = r;
    else byIp[String(r['ネットワーク']) + '|' + String(r['IPアドレス'])] = r;
  });
  const updates = [], adds = [];
  const used = {};
  scan.devices.forEach(function (d) {
    let row = d.mac ? byMac[d.mac] : null;
    // MAC の無い行（前に MAC が取れなかった時の行）が同じネットワーク＋IP にあれば、その行に MAC を入れて使う
    if (!row) {
      const r2 = byIp[scan.network + '|' + d.ip];
      if (r2 && !used[r2._row]) row = r2;
    }
    if (row && used[row._row]) return;
    if (row) {
      used[row._row] = true;
      const ch = { 'IPアドレス': d.ip, 'ネットワーク': scan.network || row['ネットワーク'], '見つけたPC': pcName, '最終発見日時': now, '更新日時': now };
      if (d.mac) ch['MACアドレス'] = d.mac;
      if (d.host) ch['ホスト名'] = d.host;
      if (d.title) ch['機種・画面名'] = d.title;
      if (d.server) ch['サーバー'] = d.server;
      if (d.ports) ch['ポート'] = d.ports;
      if (d.vendor) ch['メーカー'] = d.vendor;
      if (d.risks !== null && d.risks !== undefined) ch['注意点'] = d.risks;      // 直したら消える
      if (row['種類を固定'] !== YES && d.kind && d.kind !== '不明') ch['種類'] = d.kind;
      updates.push({ row: row, changes: ch });
    } else {
      adds.push({
        '顧客ID': '', '名前': '', '種類': d.kind, '種類を固定': '', 'IPアドレス': d.ip, 'MACアドレス': d.mac, 'ホスト名': d.host,
        '機種・画面名': d.title, 'サーバー': d.server, 'ポート': d.ports, 'ネットワーク': scan.network, '見つけたPC': pcName,
        '初回発見日時': now, '最終発見日時': now, '備考': '', '登録日時': now, '更新日時': now, 'メーカー': d.vendor || '', '注意点': d.risks || ''
      });
    }
  });
  return { updates: updates, adds: adds };
}

/**
 * ツールへ返す、台帳で付けた名前・直した種類・備考（v0.165.0。ツールの一覧と図に出す。テストする）。
 * MAC のある行は MAC で、MAC の無い行は同じネットワークの IP で結びつける。
 */
function netNamesFor_(rows, network) {
  return rows.filter(function (r) {
    if (!(r['名前'] || r['種類を固定'] === YES || r['備考'])) return false;
    return !!normalizeMac_(r['MACアドレス']) || String(r['ネットワーク']) === network;
  }).slice(0, NETSCAN_MAX_DEVICES).map(function (r) {
    return {
      mac: normalizeMac_(r['MACアドレス']), ip: String(r['IPアドレス'] || ''), name: String(r['名前'] || ''),
      kind: r['種類を固定'] === YES ? String(r['種類'] || '') : '', note: String(r['備考'] || '').replace(/\s+/g, ' ').slice(0, 60)
    };
  });
}

/** 台帳の要対応は、機器の要対応（機器診断を見ている控え）の中で作るので、台帳を書いたら機器診断の印も変える（v0.165.0） */
function netAlertsDirty_() { markDirty_(SHEET_DIAGNOSTICS); }

function netDeviceRows_() {
  return getSs_().getSheetByName(SHEET_NETDEVICES) ? readTable_(SHEET_NETDEVICES).rows : [];
}

function receiveNetScan_(customerId, payload, tokenless) {
  const serial = cleanText_(payload.serial, 100).replace(/\n/g, ' ');
  const computerName = cleanText_(payload.computerName, 60).replace(/\n/g, ' ');
  const scan = cleanNetScan_(payload);
  return withLock_(function () {
    // 送ってきたPCを探して、その顧客の台帳に入れる（レポートと同じ探し方。トークンなしの時は振り分け済みの機器も含める）
    const devices = readTable_(SHEET_DEVICES).rows.filter(function (d) { return tokenless || String(d['顧客ID']) === customerId; });
    const devIds = {};
    devices.forEach(function (d) { devIds[String(d['機器ID'])] = d; });
    const diags = readTable_(SHEET_DIAGNOSTICS, DIAG_LEAN_SKIP).rows.filter(function (g) { return devIds[String(g['機器ID'])]; });
    let diag = null;
    if (!isJunkSerial_(serial)) {
      const key = serial.toLowerCase();
      diag = diags.filter(function (g) { return String(g['シリアル']).trim().toLowerCase() === key; })[0] || null;
    }
    if (!diag && computerName) {
      const name = computerName.toLowerCase();
      diag = diags.filter(function (g) { return String(g['コンピューター名']).toLowerCase() === name; })[0] || null;
    }
    if (!diag) throw appError_('notfound', 'このPCの情報がまだ届いていないので、どの顧客の台帳に入れるか決められません。先に「情報を送る」を実行してください。');
    customerId = String(devIds[String(diag['機器ID'])]['顧客ID']);

    ensureSheet_(SHEET_NETDEVICES);
    ensureColumns_(SHEET_NETDEVICES);     // v0.163.0 で作ったシートに、後から増えた列（メーカー）を足す
    const mine = netDeviceRows_().filter(function (r) { return String(r['顧客ID']) === customerId; });
    const owner = readTable_(SHEET_CUSTOMERS).rows.filter(function (c) { return String(c['顧客ID']) === customerId; })[0];
    const customerName = owner ? String(owner['顧客名']) : '';
    // 自動スキャン（週1回）は、台帳にもうあるネットワークの時だけ入れる（持ち出したノートPCが、よそのネットワークを入れないように。v0.165.0）
    if (payload.auto === true && !mine.some(function (r) { return String(r['ネットワーク']) === scan.network; })) {
      return { customerName: customerName, added: 0, updated: 0, skipped: 0, total: mine.length, unknownNetwork: true, names: [] };
    }
    const names = netNamesFor_(mine, scan.network);
    const now = nowStamp_();
    const m = mergeNetScan_(mine, scan, now, computerName);
    let adds = m.adds;
    const room = Math.max(0, NETDEV_MAX_PER_CUSTOMER - mine.length);
    const skipped = Math.max(0, adds.length - room);
    adds = adds.slice(0, room);
    // 書き換えは1行ずつ、決めた列をまとめて1回で書く
    const cols = SCHEMA[SHEET_NETDEVICES].map(function (c) { return c[0]; });
    m.updates.forEach(function (u) {
      const full = {};
      cols.forEach(function (h) { if (h !== 'ネット機器ID' && h !== '顧客ID') full[h] = u.changes[h] !== undefined ? u.changes[h] : u.row[h]; });
      updateRecord_(SHEET_NETDEVICES, u.row._row, full);
    });
    if (adds.length) {
      const first = nextId_(SHEET_NETDEVICES, 'ネット機器ID', 'N', 5);
      let n = Number(first.slice(1));
      adds.forEach(function (a) {
        let s = String(n++); while (s.length < 5) s = '0' + s;
        a['ネット機器ID'] = 'N' + s;
        a['顧客ID'] = customerId;
      });
      appendRecords_(SHEET_NETDEVICES, adds);
      logAudit_('ネットワーク機器の発見', adds.length + '台', customerId, '', '', adds.map(function (a) { return a['種類'] + ' ' + a['IPアドレス']; }).slice(0, 10).join(' / '), tokenless ? '収集ツール（トークンなし）' : '収集ツール');
    }
    netAlertsDirty_();
    return { customerName: customerName, added: adds.length, updated: m.updates.length, skipped: skipped, total: mine.length + adds.length, names: names };
  });
}

/** 顧客のネットワーク機器台帳。@param {{token:string, customerId:string}} params */
function listNetDevices(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    const customerId = cleanText_(p.customerId);
    const rows = netDeviceRows_().filter(function (r) { return String(r['顧客ID']) === customerId; });
    return { devices: rows.map(function (r) { return publicRecord_(r); }) };
  });
}

/** 名前・種類・備考を直す。@param {{token:string, id:string, name:string, kind:string, note:string}} params */
function saveNetDevice(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token);
    return withLock_(function () {
      if (!getSs_().getSheetByName(SHEET_NETDEVICES)) throw appError_('notfound', '台帳がまだありません。');
      const row = findById_(SHEET_NETDEVICES, 'ネット機器ID', p.id);
      if (!row) throw appError_('notfound', 'この機器は見つかりません（削除された可能性があります）。');
      const ch = { '更新日時': nowStamp_() };
      if (p.name !== undefined) ch['名前'] = cleanText_(p.name, 80).replace(/\n/g, ' ');
      if (p.note !== undefined) ch['備考'] = cleanText_(p.note, 500);
      if (p.kind !== undefined) {
        const kind = cleanText_(p.kind, 40).replace(/\n/g, ' ').trim();
        // 種類を直したら、次のスキャンで上書きしない。空にしたら、またツールの判定に任せる
        if (kind) { ch['種類'] = kind; ch['種類を固定'] = YES; } else { ch['種類を固定'] = ''; }
      }
      updateRecord_(SHEET_NETDEVICES, row._row, ch);
      netAlertsDirty_();
      logAudit_('ネットワーク機器の編集', String(row['ネット機器ID']), String(row['顧客ID']), '', '', [ch['名前'], ch['種類']].filter(function (x) { return x; }).join(' / '), me.name);
      return { device: publicRecord_(findById_(SHEET_NETDEVICES, 'ネット機器ID', p.id)) };
    });
  });
}

/** 台帳から1台消す（撤去した機器など。また見つかれば、新しく入る）。@param {{token:string, id:string}} params */
function deleteNetDevice(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token);
    return withLock_(function () {
      if (!getSs_().getSheetByName(SHEET_NETDEVICES)) throw appError_('notfound', '台帳がまだありません。');
      const row = findById_(SHEET_NETDEVICES, 'ネット機器ID', p.id);
      if (!row) return { id: String(p.id) };
      deleteRecord_(SHEET_NETDEVICES, row._row);
      netAlertsDirty_();
      logAudit_('ネットワーク機器の削除', String(row['ネット機器ID']), String(row['顧客ID']), '', [row['種類'], row['IPアドレス'], row['MACアドレス']].join(' / '), '', me.name);
      return { id: String(row['ネット機器ID']) };
    });
  });
}

function bytesToAscii_(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) { const b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i]; s += b < 128 ? String.fromCharCode(b) : ' '; }
  return s;
}

/**
 * 機器に貼り付けた収集レポートの中身（HTML）。画面では、スクリプトを動かさない枠の中に出す。
 * @param {{token:string, id:string}} params  id は添付ID
 */
function getDiagReport(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    const row = attachById_(p.id);
    if (!row || row['対象区分'] !== REPORT_TARGET_LABEL) throw appError_('notfound', 'レポートが見つかりません。');
    let html;
    try { html = DriveApp.getFileById(String(row['DriveファイルID'])).getBlob().getDataAsString('UTF-8'); }
    catch (e) { throw appError_('notfound', 'レポートのファイルが見つかりません（ドライブから消された可能性があります）。'); }
    return { id: String(row['添付ID']), deviceId: String(row['対象ID']), name: String(row['ファイル名']), at: String(row['登録日時']), html: html.replace(/^\uFEFF/, '') };
  });
}

// ---------------------------------------------------------------------------
// レポートの PDF（v0.156.0）
//   「レポートを見る」で、すぐ PDF のプレビューを出すため、収集ツールの HTML を PDF にして添付のフォルダに置く。
//   名前は「レポート_添付ID.pdf」。1回作れば、次からはそれを使う（新しいレポートが届いたら、古い PDF は消す）。
// ---------------------------------------------------------------------------
function reportPdfName_(attachId) { return 'レポート_' + String(attachId) + '.pdf'; }

function trashReportPdf_(attachId) {
  try {
    const it = filesFolder_().getFilesByName(reportPdfName_(attachId));
    while (it.hasNext()) it.next().setTrashed(true);
  } catch (e) { /* 無ければそれでよい */ }
}

/** レポートの PDF（無ければ作る）。@param {{token:string, id:string}} params */
function getDiagReportPdf(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    const row = attachById_(p.id);
    if (!row || row['対象区分'] !== REPORT_TARGET_LABEL) throw appError_('notfound', 'レポートが見つかりません。');
    const shared = getSettings_()['添付をリンクで共有する'] !== NO;
    // リンクで共有しない設定だと、スマホでプレビューが開けないので、今までの HTML の表示にする
    if (!shared) return { id: String(row['添付ID']), shared: false };
    const folder = filesFolder_(), name = reportPdfName_(row['添付ID']);
    const found = folder.getFilesByName(name);
    let file = found.hasNext() ? found.next() : null;
    if (!file) {
      let html;
      try { html = DriveApp.getFileById(String(row['DriveファイルID'])).getBlob().getDataAsString('UTF-8'); }
      catch (e) { throw appError_('notfound', 'レポートのファイルが見つかりません（ドライブから消された可能性があります）。'); }
      html = html.replace(/^\uFEFF/, '').replace(/<script[\s\S]*?<\/script\s*>/gi, '');
      const pdf = Utilities.newBlob(html, 'text/html', 'report.html').getAs('application/pdf').setName(name);
      file = folder.createFile(pdf);
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    }
    const fid = file.getId();
    return {
      id: String(row['添付ID']), deviceId: String(row['対象ID']), at: String(row['登録日時']), shared: true,
      previewUrl: 'https://drive.google.com/file/d/' + fid + '/preview', viewUrl: 'https://drive.google.com/file/d/' + fid + '/view'
    };
  });
}

// ---------------------------------------------------------------------------
// 受信トークン（管理者）
// ---------------------------------------------------------------------------
/**
 * 顧客の受信トークンを発行する。発行し直すと、前のトークンを入れたツールからは届かなくなる。
 * @param {{token:string, customerId:string}} params
 */
function issueReceiveToken(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token, true);
    return withLock_(function () {
      const c = findById_(SHEET_CUSTOMERS, '顧客ID', p.customerId);
      if (!c) throw appError_('notfound', '顧客が見つかりません。');
      if (tableHead_(SHEET_CUSTOMERS).headers.indexOf('受信トークン') === -1) throw appError_('setup', '顧客のシートに「受信トークン」の列がありません。スプレッドシートのメニューから「初期設定」をもう一度実行してください。');
      const receiveToken = newToken_();
      const had = !!c['受信トークン'];
      updateRecord_(SHEET_CUSTOMERS, c._row, { '受信トークン': receiveToken, '更新日時': nowStamp_() });
      logAudit_(had ? '受信トークン再発行' : '受信トークン発行', c['顧客ID'], c['顧客ID'], '', '', '', me.name);
      const url = webAppUrl_();
      return {
        receiveToken: receiveToken, url: url, needsUrlSetting: !url,
        record: toClient_('customer', findById_(SHEET_CUSTOMERS, '顧客ID', c['顧客ID']))
      };
    });
  });
}

/**
 * 発行済みの受信トークンと、ツールに入れる送信先URLを返す。
 * @param {{token:string, customerId:string}} params
 */
function getReceiveInfo(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token, true);
    const c = findById_(SHEET_CUSTOMERS, '顧客ID', p.customerId);
    if (!c) throw appError_('notfound', '顧客が見つかりません。');
    const url = webAppUrl_();
    return { receiveToken: c['受信トークン'] || '', issued: !!c['受信トークン'], url: url, needsUrlSetting: !url };
  });
}

/**
 * 機器1台の、収集ツールから届いた最新の値。まだ届いていなければ diagnostics は null。
 * @param {{token:string, deviceId:string}} params
 */
function getDeviceDiagnostics(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    const row = findById_(SHEET_DIAGNOSTICS, '機器ID', p.deviceId);
    return { diagnostics: row ? publicRecord_(row) : null };
  });
}

// =============================================================================
// ここから：元 Release.gs（v0.93.0 でファイルをまとめた。中身は同じ）
// =============================================================================
/**
 * Release.gs … 収集ツール（PCInfoTool）の自動更新の配布
 *
 * しくみ
 *   - 管理者が、Google ドライブに置いた新しい PCInfoTool.exe を「設定」→「収集ツールの配布」で登録する
 *     （ドライブのファイルは、このウェブアプリを動かしているアカウントが開けること。共有は「制限付き」のままでよい）
 *   - 登録の時に SHA-256 を計算して ScriptProperties に持つ（シートには書かない）
 *   - ツール（v1.2.0 以降）は GET で問い合わせる
 *       .../exec?action=version&token=受信トークン   … {ok, version, sha256, notes, published}
 *       .../exec?action=download&token=受信トークン  … {ok, version, sha256, data(Base64)}
 *     トークンは、どれかの有効な顧客の「受信トークン」と同じ時だけ答える
 *
 * 公開関数：getToolRelease / saveToolRelease（どちらも管理者だけ）
 * doGet からの入口は toolUpdateGet_（Code.gs）
 */

const RELEASE_PROPERTY = 'TOOL_RELEASE';
const RELEASE_MAX_BYTES = 5 * 1024 * 1024;    // 配る exe の上限。ダウンロードのたびに中身を読んで Base64 にするので小さめに（ps2exe の exe はふつう1MB未満）
const RELEASE_VERSION_MAX_PER_10MIN = 1000;   // 1顧客あたり、10分間に答える「版の問い合わせ」の回数
const RELEASE_DOWNLOAD_MAX_PER_10MIN = 30;    // 1顧客あたり、10分間に答えるダウンロードの回数

/** 登録されている配布の情報。無ければ null */
function readRelease_() {
  const raw = PropertiesService.getScriptProperties().getProperty(RELEASE_PROPERTY);
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (!r || typeof r !== 'object' || !r.version || !r.fileId || !r.sha256) return null;
    return r;
  } catch (e) { return null; }
}

/** ドライブのファイルの URL か ID から、ファイルIDを取り出す */
function releaseFileId_(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const m = /\/file\/d\/([A-Za-z0-9_-]{10,100})/.exec(s) || /[?&]id=([A-Za-z0-9_-]{10,100})/.exec(s) || /^([A-Za-z0-9_-]{10,100})$/.exec(s);
  return m ? m[1] : '';
}

/** 符号付きバイト列（-128〜127）の SHA-256 を、大文字の16進で */
function bytesSha256Hex_(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').toUpperCase();
}

/** 画面に見せる形（ファイルIDは管理者だけが見る画面なので出す） */
function releaseForClient_(r) {
  if (!r) return null;
  return { version: r.version, fileId: r.fileId, fileName: r.fileName || '', size: r.size || 0, sha256: r.sha256,
    notes: r.notes || '', published: r.published || '', by: r.by || '' };
}

/**
 * 今配っている版。
 * @param {{token:string}} params
 */
function getToolRelease(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token, true);
    // v0.109.0：PCごとの収集ツールの版（最後に届いた版）を数える。古い版が残っていないか、入れ替わったかを見るため
    const versions = {};
    try {
      readTable_(SHEET_DIAGNOSTICS).rows.forEach(function (r) {
        const v = String(r['ツールバージョン'] || '').trim() || '不明';
        versions[v] = (versions[v] || 0) + 1;
      });
    } catch (e) { /* 数えられなくても、配布の情報は返す */ }
    return { release: releaseForClient_(readRelease_()), versions: versions };
  });
}

/**
 * 配る版を登録する。file を空にすると、配るのをやめる（ツールは更新しなくなる）。
 * @param {{token:string, file:string, version:string, notes:string}} params
 */
function saveToolRelease(params) {
  return api_(function () {
    const p = params || {};
    const me = requireSession_(p.token, true);
    const props = PropertiesService.getScriptProperties();
    const fileText = typeof p.file === 'string' ? p.file.trim() : '';
    if (!fileText) {
      // 変更履歴はシートに書くので、ロックの中で（v0.19.0）
      return withLock_(function () {
        const before = readRelease_();
        props.deleteProperty(RELEASE_PROPERTY);
        if (before) logAudit_('収集ツールの配布を停止', 'v' + before.version, '', '', before.version, '', me.name);
        return { release: null };
      });
    }

    const fileId = releaseFileId_(fileText);
    if (!fileId) throw appError_('invalid', 'ドライブのファイルのURLかIDを入れてください。');
    const version = typeof p.version === 'string' ? p.version.trim() : '';
    if (!/^\d{1,5}(\.\d{1,5}){1,3}$/.test(version)) throw appError_('invalid', 'バージョンは 1.3.0 のように、数字とピリオドで入れてください。');
    const notes = cleanText_(typeof p.notes === 'string' ? p.notes : '', 300);

    let file;
    try { file = DriveApp.getFileById(fileId); } catch (err) {
      throw appError_('invalid', 'そのファイルを開けません。このアプリを動かしているアカウントのドライブにあるか（共有されているか）確かめてください。');
    }
    if (file.isTrashed && file.isTrashed()) throw appError_('invalid', 'そのファイルはゴミ箱に入っています。');
    const name = String(file.getName() || '');
    if (!/\.exe$/i.test(name)) throw appError_('invalid', '.exe のファイルを選んでください（今のファイル名：' + name + '）。');
    const size = file.getSize();
    if (!size) throw appError_('invalid', 'ファイルが空です。');
    if (size > RELEASE_MAX_BYTES) throw appError_('invalid', 'ファイルが大きすぎます（5MBまで）。');

    const bytes = file.getBlob().getBytes();
    const release = {
      version: version, fileId: fileId, fileName: name, size: bytes.length, sha256: bytesSha256Hex_(bytes),
      notes: notes, published: nowStamp_(), by: me.name
    };
    return withLock_(function () {
      const before = readRelease_();
      props.setProperty(RELEASE_PROPERTY, JSON.stringify(release));
      logAudit_('収集ツールの配布を登録', 'v' + version, '', 'ファイル', before ? before.version : '', version + '（' + name + '）', me.name);
      return { release: releaseForClient_(release) };
    });
  });
}

/**
 * doGet の ?action=version / ?action=download（収集ツールからの問い合わせ）。
 * 画面のエラー文は出さず、いつも JSON で答える。
 */
function toolUpdateGet_(p) {
  const action = String(p.action || '');
  const deny = function (code) { return jsonOutput_({ ok: false, error: code }); };
  try {
    const token = typeof p.token === 'string' ? p.token : '';
    // v0.109.0：トークンなし（仮受付から入って、トークンを設定していないPC）でも、更新は受けられる。
    //   前は断っていたので、トークンの無いPCは「最新バージョンです」のまま入れ替わらなかった。
    //   配る exe は秘密ではない（中身はツールそのもの）。混雑を防ぐため、トークンなしは全体で回数を絞る。
    let rateId = '_anon';
    if (token) {
      if (!/^[0-9a-f]{64}$/.test(token)) return deny('unauthorized');
      const customer = readTable_(SHEET_CUSTOMERS).rows.filter(function (r) { return r['受信トークン'] === token; })[0];
      if (!customer || customer['状態'] !== '有効') return deny('unauthorized');
      rateId = String(customer['顧客ID']);
    }

    const isDownload = action === 'download';
    const cache = CacheService.getScriptCache();
    const rateKey = (isDownload ? 'updd_' : 'updv_') + rateId;
    const count = Number(cache.get(rateKey)) || 0;
    const limit = isDownload ? RELEASE_DOWNLOAD_MAX_PER_10MIN * (token ? 1 : 2) : RELEASE_VERSION_MAX_PER_10MIN * (token ? 1 : 3);
    if (count >= limit) return deny('busy');
    cache.put(rateKey, String(count + 1), 600);

    const r = readRelease_();
    if (!isDownload) {
      if (!r) return jsonOutput_({ ok: true, version: '' });     // 配っていない
      return jsonOutput_({ ok: true, version: r.version, sha256: r.sha256, notes: r.notes || '', published: r.published || '' });
    }
    if (!r) return deny('norelease');
    let bytes;
    try { bytes = DriveApp.getFileById(r.fileId).getBlob().getBytes(); } catch (err) {
      console.error('配布ファイルを読めません: ' + err);
      return deny('download');
    }
    // 登録の後にファイルを差し替えられた場合は配らない（ツール側の検証でも止まるが、ここで先に止める）
    if (bytesSha256Hex_(bytes) !== r.sha256) {
      console.error('配布ファイルが登録の後に変わっています。登録し直してください。');
      return deny('changed');
    }
    return jsonOutput_({ ok: true, version: r.version, sha256: r.sha256, data: Utilities.base64Encode(bytes) });
  } catch (err) {
    console.error('更新の問い合わせで予期しないエラー: ' + (err && err.stack ? err.stack : err));
    return deny('server');
  }
}

// =============================================================================
// ここから：元 Feed.gs（v0.93.0 でファイルをまとめた。中身は同じ）
// =============================================================================
/**
 * Feed.gs … Windows情報と Tips の自動更新のまとめ役（v0.76.0 で、ドライブの配信フォルダーは廃止した）
 *
 * 今の自動更新は RSS だけ（Rss.gs）。このファイルには、次のものがある。
 *   - addWinInfoRows_ … Windows情報をまとめて足す（RSS と「まとめて貼り付け」が使う）
 *   - addTipRows_ / tipsForClient_ … Tips の追加と、画面に渡す Tips
 *   - refreshFeed … 画面を開いた時に、裏で呼ばれる（新しい Tips を足す・RSS を読む）
 *
 * 取り込んだ Windows情報は、「顧客に見せる：いいえ」で入る。スタッフが確かめてから「はい」にする。
 *
 * 公開関数：refreshFeed
 */
const TIPS_CACHE_KEY = 'tips';

/**
 * Windows情報を、まとめてシートに足す（withLock_ の中で呼ぶこと）。同じ日付・同じタイトルのものは飛ばす。
 * @param {Array<Object>} items 画面や配信ファイルから来た値
 * @param {string} visible 「顧客に見せる」に入れる値
 * @return {{added:number, skipped:number, errors:Array<{line:number, message:string}>, firstId:string, lastId:string}}
 */
function addWinInfoRows_(items, visible, me) {
  const ent = ENTITIES.wininfo;
  const have = Object.create(null);
  readTable_(SHEET_WININFO).rows.forEach(function (r) { have[r['日付'] + '\n' + r['タイトル']] = true; });
  const records = [], errors = [];
  let skipped = 0;
  items.forEach(function (item, i) {
    try {
      if (!item) throw appError_('invalid', '「日付｜種類｜重要度｜タイトル」が足りません。');
      const values = validateEntity_('wininfo', Object.assign({}, item, { '顧客に見せる': visible }), null, me);
      if (!values['日付']) throw appError_('invalid', '日付は 2026-10-04 の形で入れてください。');
      const k = values['日付'] + '\n' + values['タイトル'];
      if (have[k]) { skipped++; return; }
      have[k] = true;
      records.push(values);
    } catch (e) {
      if (!e || !e.appCode) throw e;
      errors.push({ line: i + 1, message: e.message });
    }
  });
  const out = { added: records.length, skipped: skipped, errors: errors, firstId: '', lastId: '' };
  if (!records.length) return out;
  const now = nowStamp_();
  let n = Number(String(nextId_(SHEET_WININFO, '情報ID', ent.prefix, ent.digits)).slice(ent.prefix.length));
  const rows = records.map(function (v) {
    const rec = { '登録日時': now, '更新日時': now };
    let num = String(n++);
    while (num.length < ent.digits) num = '0' + num;
    rec['情報ID'] = ent.prefix + num;
    Object.keys(v).forEach(function (key) { rec[key] = v[key]; });
    return rec;
  });
  appendRecords_(SHEET_WININFO, rows);
  forgetSheet_(SHEET_WININFO);
  out.firstId = rows[0]['情報ID']; out.lastId = rows[rows.length - 1]['情報ID'];
  return out;
}

/**
 * Tips を、まとめてシートに足す（withLock_ の中で呼ぶこと）。同じ見出しのものは飛ばす。
 * @return {{added:number, full:number}} 足した数と、いっぱいで入れられなかった数
 */
function addTipRows_(tips) {
  const rows = readTable_(SHEET_TIPS).rows;
  const have = Object.create(null);
  rows.forEach(function (r) { have[String(r['見出し']).trim()] = true; });
  const room = Math.max(0, TIPS_MAX - rows.length);
  const fresh = [];
  let full = 0;
  tips.forEach(function (t) {
    const title = cleanText_(t[0]).replace(/\n/g, ' ').slice(0, TIPS_TITLE_MAX);
    const body = cleanText_(t[1]).replace(/\n/g, ' ').slice(0, TIPS_BODY_MAX);
    if (!title || !body || have[title]) return;
    if (fresh.length >= room) { full++; return; }
    have[title] = true;
    fresh.push([title, body]);
  });
  if (!fresh.length) return { added: 0, full: full };
  const now = nowStamp_();
  let n = Number(String(nextId_(SHEET_TIPS, 'TipID', 'T', 4)).slice(1));
  appendRecords_(SHEET_TIPS, fresh.map(function (t) {
    let num = String(n++);
    while (num.length < 4) num = '0' + num;
    return { 'TipID': 'T' + num, '見出し': t[0], '説明': t[1], '有効': YES, '登録日時': now };
  }));
  forgetSheet_(SHEET_TIPS);
  CacheService.getScriptCache().remove(TIPS_CACHE_KEY);
  return { added: fresh.length, full: full };
}

/**
 * 画面に渡す Tips [{t, b}]。Tips のシートから読む（1件も無ければ、最初から入っている文を使う）。
 * 開くたびにシートを読まないように、10分おぼえておく。
 */
function tipsForClient_(settings) {
  if (settings['Tipsを出す'] === NO) return [];
  const cache = CacheService.getScriptCache();
  const hit = cache.get(TIPS_CACHE_KEY);
  if (hit) {
    try { const list = JSON.parse(hit); if (Array.isArray(list) && list.length) return list; } catch (e) { /* 壊れていたら読み直す */ }
  }
  let list = [];
  try {
    list = readTable_(SHEET_TIPS).rows
      .filter(function (r) { return r['有効'] !== NO && String(r['見出し']).trim() && String(r['説明']).trim(); })
      .slice(0, TIPS_MAX)
      .map(function (r) { return { t: String(r['見出し']).slice(0, TIPS_TITLE_MAX), b: String(r['説明']).slice(0, TIPS_BODY_MAX) }; });
  } catch (e) { list = []; }
  if (!list.length) list = WINDOWS_TIPS.map(function (x) { return { t: x[0], b: x[1] }; });
  // キャッシュに入る大きさ（日本語は1文字が3バイトほど）の時だけ、おぼえておく。入らなくても、画面は出す
  const json = JSON.stringify(list);
  if (json.length < 30000) {
    try { cache.put(TIPS_CACHE_KEY, json, 600); } catch (e) { /* おぼえられなくても続ける */ }
  }
  return list;
}

/** RSS を確かめる間隔（秒）。設定「配信を確かめる間隔（時間）」1〜6、変なら6時間（force で読む時は待たない） */
function feedCheckSeconds_(settings) {
  const h = parseInt(settings && settings['配信を確かめる間隔（時間）'], 10);
  return isFinite(h) && h >= 1 && h <= 6 ? h * 3600 : 21600;
}

/** 管理画面に出す、自動更新（RSS）の状態 */
function feedForClient_(settings) {
  return { hours: feedCheckSeconds_(settings) / 3600,
    rss: { on: settings['RSSで自動取得する'] !== NO && settings['Windows情報を取り込む'] !== NO, status: rssStatus_() } };
}

/**
 * 廃止したものの残りを、1回だけ片づける（v0.76.0・v0.77.0）。スクリプトのプロパティ（配信フォルダーの記録・結果）と、設定シートの「配信フォルダー」の行。
 */
function dropOldFeedLeftovers_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('FEED_CLEANED') === '2') return;
  props.deleteProperty('FEED_DONE');
  props.deleteProperty('FEED_STATUS');
  withLock_(function () {
    readTable_(SHEET_SETTINGS).rows.filter(function (r) { const k = String(r['キー']).trim(); return k === '配信フォルダー'; })
      .sort(function (a, b) { return b._row - a._row; }).forEach(function (r) { deleteRecord_(SHEET_SETTINGS, r._row); });
  });
  props.setProperty('FEED_CLEANED', '2');
}

/**
 * 新しい Tips を足し、RSS を読む（毎朝の通知の処理と「いますぐ更新」。画面を開いた時には読まない。v0.77.0）。
 * @return {{added:number, tips:number, rss:Object, message:string}} added は足した Windows情報、tips は足した Tips
 */
function refreshFeedCore_(force) {
  let newTips = 0;
  try { dropOldFeedLeftovers_(); } catch (e) { console.error('配信フォルダーの残りを片づけられませんでした: ' + (e && e.message ? e.message : e)); }
  try { newTips = syncNewTips_(); } catch (e) { console.error('新しいTipsを足せませんでした: ' + (e && e.message ? e.message : e)); }
  const r = refreshRssCore_(force);
  return { added: r.added, tips: newTips, rss: r, message: r.message };
}

/**
 * 自動更新を確かめる（スタッフ）。画面を開いた時に、裏で呼ばれる。force:true は「いますぐ更新」。
 * @param {{token:string, force:boolean}} params
 */
function refreshFeed(params) {
  return api_(function () {
    const p = params || {};
    requireSession_(p.token);
    const r = refreshFeedCore_(p.force !== false);
    const settings = getSettings_();
    const out = { checked: r.rss.checked, added: r.added, addedTips: r.tips, message: r.message, feed: feedForClient_(settings) };
    // 何か足した時だけ、新しい一覧を返す
    out.wininfo = sortWinInfo_(readTable_(SHEET_WININFO).rows).map(function (x) { return publicRecord_(x); });
    out.tips = tipsForClient_(settings);
    return out;
  });
}

// =============================================================================
// ここから：元 Rss.gs（v0.93.0 でファイルをまとめた。中身は同じ）
// =============================================================================
/**
 * Rss.gs … Windows情報を、ニュースサイトの RSS から自動で取り込む（v0.73.0。v0.75.0 で言葉を設定にした）
 *
 * しくみ
 *   1. 下の RSS_SOURCES にある媒体の RSS を、アプリが直接読みにいく。
 *   2. 記事のタイトル・概要に、設定の「RSSの言葉」（不具合・ドライバー／セキュリティ／PCパーツ）が入っているものだけを選ぶ。
 *      どの媒体がどの言葉を使うかは、媒体ごとの groups で決める。言葉は設定で変えられる。
 *   3. 日付＋タイトルが同じものは入れない。入るのは「顧客に見せる：いいえ」（スタッフが確かめてから「はい」）。
 *   4. 確かめるのは、スタッフが画面を開いたとき（設定の間隔に1回まで）と、毎朝の通知の処理の時。
 *
 * 使えないもの
 *   X（旧Twitter）… 無料で安定して使える RSS が無い。
 *   Windows リリース正常性 … Microsoft が RSS を出していない。代わりに、窓の杜・PC Watch・ITmedia の不具合の記事と、
 *   IPA・JPCERT/CC・Security NEXT・ITmedia セキュリティの記事を使う。
 *
 * 初回は、Apps Script の「外部サービスへの接続」の承認が1回だけ要る（メニュー「RSSを使えるようにする」）。
 *
 * 公開関数：authorizeRss（承認用）
 */
const RSS_CACHE_KEY = 'rssChecked';
const RSS_STATUS_PROPERTY = 'RSS_STATUS';
const RSS_MAX_AGE_DAYS = 14;        // これより古い記事は取り込まない
const RSS_MAX_TOTAL = 40;           // 1回に取り込む件数の上限
const RSS_MAX_BYTES = 1500000;      // 1つの RSS から読む大きさ（文字数）
const RSS_SEEN_PROPERTY = 'RSS_SEEN';   // 取り込んだ記事の印（日付＋タイトルの短い値）。スタッフが消した記事が、次の確認で戻ってこないように
const RSS_SEEN_MAX = 500;
const RSS_EXTRA_MAX = 3;            // 自分で足せる RSS の数
const RSS_URGENT_WORDS = /不具合|既知の問題|障害|緊急|ゼロデイ|脆弱性|悪用|サポート終了|終了|停止|起動しない|ブルースクリーン/;

// 設定の名前（言葉のグループ）。bug＝Windows の不具合・ドライバー、sec＝セキュリティ、parts＝PCパーツの価格・在庫
const RSS_WORD_SETTINGS = { bug: 'RSSの言葉（不具合・ドライバー）', sec: 'RSSの言葉（セキュリティ）', parts: 'RSSの言葉（PCパーツ）' };

// groups … その媒体で使う言葉のグループ。'all' は言葉で選ばない（全部取り込む）
const RSS_SOURCES = [
  { id: 'madonomori', name: '窓の杜', tag: '窓の杜', url: 'https://forest.watch.impress.co.jp/data/rss/1.0/wf/feed.rdf', groups: ['bug', 'sec'], max: 8 },
  { id: 'pcwatch', name: 'PC Watch', tag: 'PC Watch', url: 'https://pc.watch.impress.co.jp/data/rss/1.0/pcw/feed.rdf', groups: ['bug', 'sec', 'parts'], max: 8 },
  { id: 'pcuser', name: 'ITmedia PC USER', tag: 'PC USER', url: 'https://rss.itmedia.co.jp/rss/2.0/pcuser.xml', groups: ['bug', 'sec', 'parts'], max: 8 },
  { id: 'jpcert', name: 'JPCERT/CC', tag: 'JPCERT', url: 'https://www.jpcert.or.jp/rss/jpcert.rdf', groups: ['sec'], max: 6 },
  { id: 'ipa', name: 'IPA 重要なセキュリティ情報', tag: 'IPA', url: 'https://www.ipa.go.jp/security/alert-rss.rdf', groups: ['sec'], max: 5 },
  { id: 'securitynext', name: 'Security NEXT', tag: 'SecNEXT', url: 'https://www.security-next.com/feed', groups: ['sec'], max: 6 },
  { id: 'itmsec', name: 'ITmedia セキュリティ', tag: 'ITmedia', url: 'https://rss.itmedia.co.jp/rss/2.0/news_security.xml', groups: ['sec'], max: 6 },
  { id: 'akiba', name: 'AKIBA PC Hotline!', tag: 'AKIBA', url: 'https://akiba-pc.watch.impress.co.jp/data/rss/1.0/ah/feed.rdf', groups: ['parts'], max: 8 }
];

/** XML の文字を、ふつうの文字にする（CDATA・文字参照・タグ） */
function rssText_(s) {
  const decode = function (t) {
    return t.replace(/&#x([0-9a-fA-F]+);/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  };
  // 本文が &lt;p&gt; のように入っている RSS が多いので、「タグを取る→文字参照を戻す」を2回する
  const strip = function (t) { return t.replace(/<[^>]*>/g, ' '); };
  const raw = String(s === null || s === undefined ? '' : s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decode(strip(decode(strip(raw)))).replace(/\s+/g, ' ').trim();
}

function rssTag_(block, name) {
  const m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(block);
  return m ? m[1] : '';
}

/** RSS 1.0 / 2.0 の記事を取り出す。[{title, link, date:'yyyy-MM-dd', desc, stamp}]（日付が読めないものは捨てる） */
function parseRss_(xml) {
  const out = [];
  const re = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  const text = String(xml || '').slice(0, RSS_MAX_BYTES);
  let m;
  const tz = scriptTz_();
  while ((m = re.exec(text)) && out.length < 400) {
    const b = m[1];
    const title = rssText_(rssTag_(b, 'title'));
    let link = rssText_(rssTag_(b, 'link')) || rssText_(rssTag_(b, 'guid'));
    const when = new Date(rssText_(rssTag_(b, 'dc:date')) || rssText_(rssTag_(b, 'pubDate')) || rssText_(rssTag_(b, 'a10:updated')));
    if (!title || isNaN(when.getTime())) continue;
    if (!WININFO_LINK.test(link)) link = '';
    out.push({ title: title, link: link, desc: rssText_(rssTag_(b, 'description') || rssTag_(b, 'content:encoded')), stamp: when.getTime(), date: Utilities.formatDate(when, tz, 'yyyy-MM-dd') });
  }
  if (!out.length) {
    // Atom（<entry>）の形も読む
    const reA = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
    while ((m = reA.exec(text)) && out.length < 400) {
      const b = m[1];
      const title = rssText_(rssTag_(b, 'title'));
      let link = '';
      (b.match(/<link\b[^>]*>/gi) || []).forEach(function (tag) {
        const href = /href=["']([^"']+)["']/i.exec(tag), rel = /rel=["']([^"']+)["']/i.exec(tag);
        if (href && !link && (!rel || rel[1] === 'alternate')) link = rssText_(href[1]);
      });
      const when = new Date(rssText_(rssTag_(b, 'updated')) || rssText_(rssTag_(b, 'published')));
      if (!title || isNaN(when.getTime())) continue;
      if (!WININFO_LINK.test(link)) link = '';
      out.push({ title: title, link: link, desc: rssText_(rssTag_(b, 'summary') || rssTag_(b, 'content')), stamp: when.getTime(), date: Utilities.formatDate(when, tz, 'yyyy-MM-dd') });
    }
  }
  return out;
}

/** 種類を決める */
function rssKind_(text) {
  if (/ドライバ|driver|BIOS|ファームウェア|firmware/i.test(text)) return 'ドライバー';
  if (/KB\d{6,8}|更新プログラム|Windows Update|セキュリティ更新|パッチ|脆弱性|アップデート|CVE-/i.test(text)) return '更新プログラム';
  return 'その他';
}

/** 設定の除外ワード（カンマ区切り）に当たるか */
function rssExcluded_(text, words) {
  return words.some(function (w) { return w && text.toLowerCase().indexOf(w.toLowerCase()) !== -1; });
}

/** 設定の言葉（カンマ・読点・改行で区切る）を、配列にする */
function rssWordList_(v) {
  return String(v || '').split(/[,、，\n]/).map(function (x) { return x.trim(); }).filter(function (x) { return x; }).slice(0, 60);
}

/** 本文に、言葉のどれかが入っているか（大文字小文字は区別しない） */
function rssHasWord_(text, words) {
  const t = String(text).toLowerCase();
  return words.some(function (w) { return t.indexOf(w.toLowerCase()) !== -1; });
}

/** その媒体で使う言葉（設定のグループをまとめたもの）。['all'] は全部取り込む */
function rssKeepWords_(src, settings) {
  if (src.groups.indexOf('all') !== -1) return null;
  let words = [];
  src.groups.forEach(function (g) { words = words.concat(rssWordList_(settings[RSS_WORD_SETTINGS[g]])); });
  return words;
}

/** 1つの媒体の記事を、Windows情報の形にする。 */
function rssPick_(src, items, excluded, keepWords) {
  const base = new Date(todayYmd_() + 'T23:59:59+09:00').getTime();      // 今日の終わり（日本時間）
  const since = base - RSS_MAX_AGE_DAYS * 86400000;
  const ahead = base + 2 * 86400000;
  const fresh = items.filter(function (x) {
    return x.stamp >= since && x.stamp <= ahead && !rssExcluded_(x.title, excluded) &&
      (keepWords === null || rssHasWord_(x.title + ' ' + x.desc.slice(0, 120), keepWords));
  }).sort(function (a, b) { return b.stamp - a.stamp; });
  return fresh.slice(0, src.max).map(function (x) {
    return { '日付': x.date, '種類': rssKind_(x.title + ' ' + x.desc.slice(0, 120)), '重要度': RSS_URGENT_WORDS.test(x.title) ? '重要' : '通常',
      'タイトル': ('【' + src.tag + '】' + x.title).slice(0, 60), '内容': x.desc.slice(0, 300), 'リンク': x.link };
  });
}

function rssStatus_() {
  let st = null;
  try { st = JSON.parse(propCached_(RSS_STATUS_PROPERTY) || 'null'); } catch (e) { st = null; }
  if (!st || typeof st !== 'object') return null;
  return { at: String(st.at || ''), ok: !!st.ok, message: String(st.message || ''), added: Number(st.added) || 0,
    sources: (Array.isArray(st.sources) ? st.sources : []).slice(0, 12).map(function (s) { return { name: String(s.name || ''), ok: !!s.ok, n: Number(s.n) || 0, err: String(s.err || '') }; }) };
}

/** 使う媒体。設定の「RSSを止める媒体」に入っている言葉が、名前かIDに入る媒体は外す。「RSSの追加URL」の RSS を足す */
function rssSources_(settings) {
  const off = rssWordList_(settings['RSSを止める媒体']);
  const list = RSS_SOURCES.filter(function (x) { return !rssHasWord_(x.id + ' ' + x.name + ' ' + x.tag, off); });
  rssWordList_(String(settings['RSSの追加URL'] || '').replace(/\s+/g, ',')).slice(0, RSS_EXTRA_MAX).forEach(function (u, i) {
    if (!WININFO_LINK.test(u)) return;
    const host = (/^https:\/\/([^\/]+)/.exec(u) || [])[1] || '追加';
    list.push({ id: 'extra' + (i + 1), name: '追加したRSS（' + host + '）', tag: host.replace(/^www\./, '').slice(0, 14), url: u, groups: ['all'], max: 5 });
  });
  return list;
}

/**
 * RSS を読んで、Windows情報に足す。
 * @return {{on:boolean, checked:boolean, added:number, message:string}}
 */
function refreshRssCore_(force) {
  const settings = getSettings_();
  const none = { on: false, checked: false, added: 0, message: '' };
  if (settings['RSSで自動取得する'] === NO || settings['Windows情報を取り込む'] === NO) return none;
  const cache = CacheService.getScriptCache();
  if (!force && cache.get(RSS_CACHE_KEY)) return { on: true, checked: false, added: 0, message: '' };
  cache.put(RSS_CACHE_KEY, '1', feedCheckSeconds_(settings));
  const words = rssWordList_(settings['RSSの除外ワード']);
  const showInfo = settings['取り込んだWindows情報をお客様に見せる'] === YES ? YES : NO;
  const props = PropertiesService.getScriptProperties();

  // 媒体を全部一緒に読む（順番に読むと遅い）。fetchAll が丸ごと失敗したら、1つずつ読み直して、どこがだめか分ける
  const sources = rssSources_(settings);
  const request = function (src) { return { url: src.url, muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PCKanri-RSS)' } }; };
  let responses = null;
  try { responses = UrlFetchApp.fetchAll(sources.map(request)); } catch (e) { responses = null; }
  const picked = [], report = [];
  sources.forEach(function (src, i) {
    try {
      const res = responses ? responses[i] : UrlFetchApp.fetch(src.url, request(src));
      const code = res.getResponseCode();
      if (code < 200 || code >= 300) throw new Error('HTTP ' + code);
      const items = rssPick_(src, parseRss_(res.getContentText('UTF-8')), words, rssKeepWords_(src, settings));
      items.forEach(function (x) { picked.push(x); });
      report.push({ name: src.name, ok: true, n: items.length });
    } catch (e) {
      console.error('RSSを読めませんでした（' + src.name + '）: ' + (e && e.message ? e.message : e));
      report.push({ name: src.name, ok: false, n: 0, err: String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 120) });
    }
  });
  const okCount = report.filter(function (r) { return r.ok; }).length;
  const save = function (ok, message, added) {
    propCachedSet_(RSS_STATUS_PROPERTY, JSON.stringify({ at: nowStamp_(), ok: ok, message: message, added: added, sources: report }));
    return { on: true, checked: true, added: added, message: message };
  };
  if (!okCount) {
    const first = (report[0] && report[0].err) || '';
    const perm = /permission|権限|authori|承認|script\.external_request/i.test(first);
    return save(false, perm ? '外部サービスへの接続が承認されていません。メニュー「' + APP_NAME + '」→「RSSを使えるようにする」を実行してください。' : 'RSSを読めませんでした。理由：' + first, 0);
  }
  const me = { id: 'rss', name: 'RSS自動取得', role: ROLE_STAFF, isAdmin: false };
  // 前に取り込んだ記事（スタッフが消したものも）は、もう入れない。重要なもの・新しいものを先にして、件数の上限で切る
  let seen = [];
  try { seen = JSON.parse(props.getProperty(RSS_SEEN_PROPERTY) || '[]'); } catch (e) { seen = []; }
  if (!Array.isArray(seen)) seen = [];
  const seenSet = Object.create(null);
  seen.forEach(function (k) { seenSet[k] = true; });
  const mark = function (x) { return sha256Hex_(x['日付'] + '\n' + x['タイトル']).slice(0, 10); };
  const fresh = picked.filter(function (x) { return !seenSet[mark(x)]; })
    .sort(function (a, b) { return (b['重要度'] === '重要') - (a['重要度'] === '重要') || (a['日付'] < b['日付'] ? 1 : a['日付'] > b['日付'] ? -1 : 0); })
    .slice(0, RSS_MAX_TOTAL);
  return withLock_(function () {
    {
      const r = addWinInfoRows_(fresh, showInfo, me);
      if (r.added) logAudit_('RSSの取り込み', 'Windows情報', '', '', '', r.added + '件', me.name);
      fresh.forEach(function (x) { const k = mark(x); if (!seenSet[k]) { seenSet[k] = true; seen.push(k); } });
      props.setProperty(RSS_SEEN_PROPERTY, JSON.stringify(seen.slice(-RSS_SEEN_MAX)));
      const ng = report.length - okCount;
      return save(true, 'RSS ' + okCount + '媒体を読み、Windows情報を ' + r.added + '件足しました。' + (ng ? '（読めなかった媒体 ' + ng + '）' : ''), r.added);
    }
  });
}

/**
 * 「外部サービスへの接続」の承認を出す（v0.73.1）。スプレッドシートのメニュー、または Apps Script のエディタで
 * この関数を選んで「実行」すると、承認の画面が出る。承認した後、窓の杜の RSS を1回読んで、結果を知らせる。
 */
function authorizeRss() {
  let msg;
  try {
    const res = UrlFetchApp.fetch(RSS_SOURCES[0].url, { muteHttpExceptions: true });
    msg = '外部サービスへの接続は使えます（' + RSS_SOURCES[0].name + ' の応答：' + res.getResponseCode() + '）。RSS は、画面を開いたときと毎朝の処理で自動で読まれます。';
  } catch (e) {
    console.error('外部接続の権限を確かめられませんでした: ' + (e && e.stack ? e.stack : e));
    msg = '外部サービスへ接続できませんでした。\n' + String(e && e.message ? e.message : e).slice(0, 200);
  }
  console.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { /* エディタやウェブからは画面が使えない。ログだけ */ }
}

// ---------------------------------------------------------------------------
// 機器の健康スコア（v0.147.0）
//   収集ツールが送ってきた最新の値から、0〜100点と3段階（良好・注意・要対応）を出す。
//   100点から、見つかった問題の分を引く。届いていない項目（古いツールなど）は引かない。
//   色（段階）は点数だけで決める（v0.153.0：92点なのに「注意」と出て紛らわしかったため）。
//   ただし「要対応」の問題が1つでもあれば、点数を「要対応」の帯（60点未満）まで下げる（壊れかけのディスクを見落とさない）。
//   戻り値：{ s: 点数, l: 'good'|'warn'|'bad', c: [調べた項目], i: [[項目, 'warn'|'bad'|'info', 説明]] }
//   項目：disk（ディスクの状態）cap（空き容量）diskev（ディスクの異常イベント）crash（ブルースクリーン）
//         event（イベントログ）av（ウイルス対策）bitlocker wu（Windows Update）battery uptime
// ---------------------------------------------------------------------------
const HEALTH_GOOD_MIN = 80;     // この点以上で「良好」
const HEALTH_WARN_MIN = 60;     // この点以上で「注意」、未満は「要対応」

function deviceHealth_(g, today) {
  if (!g) return null;
  const has = function (k) { return g[k] !== undefined && g[k] !== null && String(g[k]).trim() !== ''; };
  const text = function (k) { return has(k) ? String(g[k]) : ''; };
  const failed = function (t) { return /^(取得失敗|取得不可|確認していません)/.test(t); };
  const num = function (v) { const n = Number(String(v).replace(/[^0-9.\-]/g, '')); return String(v).trim() !== '' && isFinite(n) ? n : null; };
  const day = today || todayYmd_();
  const checked = [];
  const items = [];
  let minus = 0;
  const add = function (cat, lv, msg, points) { items.push([cat, lv, msg]); minus += points; };

  // ディスクの状態（S.M.A.R.T.）と使用率。ディスクが複数なら一番悪いものを見る
  const st = text('ストレージ');
  if (st && !failed(st) && !/^なし/.test(st)) {
    checked.push('disk');
    const hm = /健康状態:\s*(Unhealthy|Warning)/i.exec(st);
    if (hm) add('disk', 'bad', 'ディスクの健康状態が「' + hm[1] + '」です。早めのバックアップと交換を', 40);
    let wear = null;
    (st.match(/推定消耗度:\s*\d+(?:\.\d+)?%/g) || []).forEach(function (m) { const n = num(m.replace(/^[^:]*:/, '')); if (n !== null && (wear === null || n > wear)) wear = n; });
    if (wear !== null && wear >= 90) add('disk', 'bad', 'SSDの消耗が ' + wear + '% です（交換の目安）', 30);
    else if (wear !== null && wear >= 70) add('disk', 'warn', 'SSDの消耗が ' + wear + '% です', 10);
  }
  // 空き容量：Cドライブの空き（GB）と、ディスクの使用率の、悪いほう
  let used = null;
  (st.match(/使用率:\s*\d+(?:\.\d+)?%/g) || []).forEach(function (m) { const n = num(m.replace(/^[^:]*:/, '')); if (n !== null && (used === null || n > used)) used = n; });
  const freeC = has('Cドライブ空き') ? num(g['Cドライブ空き']) : null;
  if (freeC !== null || used !== null) {
    checked.push('cap');
    if (freeC !== null && freeC < 5) add('cap', 'bad', 'Cドライブの空きが ' + freeC + 'GB しかありません', 25);
    else if (freeC !== null && freeC < 15) add('cap', 'warn', 'Cドライブの空きが ' + freeC + 'GB です', 12);
    else if (used !== null && used >= 90) add('cap', 'warn', 'ディスクの使用率が ' + used + '% です', 12);
  }
  // ディスクの異常イベント（不良ブロック・I/Oエラーなど）
  const de = text('ディスク関連イベント');
  if (de && !failed(de)) {
    checked.push('diskev');
    if (!/^(なし|重大な異常はなし)/.test(de)) {
      // ツールは新しい10件だけ書き、残りは「…ほか N 件」と添える
      const more = /ほか\s*(\d+)\s*件/.exec(de);
      const n = (de.match(/■ EventID/g) || []).length + (more ? Number(more[1]) : 0);
      add('diskev', 'bad', 'ディスクの異常イベントが出ています' + (n ? '（' + n + '件）' : '') + '。故障の前ぶれのことがあります', 35);
    }
  }
  // ブルースクリーン（クラッシュダンプ）。30日以内のものは重く、古いものは軽く
  const cr = text('クラッシュダンプ');
  if (cr && !failed(cr)) {
    checked.push('crash');
    const m = /(\d+)件検出（最新:\s*(\d{4})\/(\d{2})\/(\d{2})/.exec(cr);
    if (m) {
      const ago = dayDiff_(m[2] + '-' + m[3] + '-' + m[4], day);
      if (ago !== null && ago <= 30) add('crash', 'warn', '最近ブルースクリーンが起きています（' + m[1] + '件、最新 ' + m[2] + '/' + m[3] + '/' + m[4] + '）', 15);
      else add('crash', 'info', '前にブルースクリーンの記録があります（' + m[1] + '件、最新 ' + m[2] + '/' + m[3] + '/' + m[4] + '）', 3);
    }
  }
  // イベントログ（重大・エラーの件数）
  const crit = has('イベント重大') ? num(g['イベント重大']) : null;
  const err = has('イベントエラー') ? num(g['イベントエラー']) : null;
  if ((crit !== null && crit >= 0) || (err !== null && err >= 0)) {
    checked.push('event');
    if (crit !== null && crit >= 10) add('event', 'warn', '重大なイベントが ' + crit + '件あります', 15);
    else if (crit !== null && crit >= 3) add('event', 'warn', '重大なイベントが ' + crit + '件あります', 8);
    if (err !== null && err >= 200) add('event', 'warn', 'エラーのイベントが ' + err + '件あります', 8);
  }
  // ウイルス対策
  const av = text('ウイルス対策ソフト');
  if (av && !/^取得失敗/.test(av)) {
    checked.push('av');
    if (/^検出されませんでした/.test(av)) add('av', 'bad', 'ウイルス対策ソフトが見つかりません', 25);
    else if (av.indexOf('有効の可能性') === -1 && av.indexOf('無効の可能性') !== -1) add('av', 'bad', 'ウイルス対策ソフトが無効になっている可能性があります', 25);
  }
  // BitLocker（Cドライブが暗号化されていない）。会社の方針によるので、点は少しだけ・全体の段階は変えない
  const bl = text('BitLocker');
  if (bl && !failed(bl) && !/^(利用不可|なし)/.test(bl)) {
    checked.push('bitlocker');
    if (/■\s*C:\s*\n\s*保護状態:\s*Off/i.test(bl)) add('bitlocker', 'info', 'Cドライブが暗号化（BitLocker）されていません', 5);
  }
  // Windows Update
  const wu = text('Windows Update');
  if (wu && !failed(wu)) {
    checked.push('wu');
    if (/再起動待ち:\s*あり/.test(wu)) add('wu', 'warn', '更新のあとの再起動が済んでいません', 5);
    const pm = /保留中の更新:\s*(\d+)/.exec(wu);
    if (pm && Number(pm[1]) >= 5) add('wu', 'warn', '入っていない更新が ' + pm[1] + '件あります', 8);
  }
  // バッテリー（ノートPC）
  const bt = text('バッテリー状態');
  const bm = /設計容量比\s*(\d+(?:\.\d+)?)%/.exec(bt);
  if (bm) {
    checked.push('battery');
    const pct = Number(bm[1]);
    if (pct < 50) add('battery', 'bad', 'バッテリーが ' + pct + '% まで劣化しています（交換の目安）', 15);
    else if (pct < 70) add('battery', 'warn', 'バッテリーが ' + pct + '% まで劣化しています', 8);
  }
  // 稼働時間（長く再起動していない）
  const um = /約\s*(\d+(?:\.\d+)?)\s*日/.exec(text('稼働時間'));
  if (um) {
    checked.push('uptime');
    if (Number(um[1]) >= 30) add('uptime', 'warn', Math.floor(Number(um[1])) + '日 再起動していません', 5);
  }

  if (!checked.length) return null;
  let score = Math.max(0, Math.min(100, 100 - minus));
  if (items.some(function (x) { return x[1] === 'bad'; })) score = Math.min(score, HEALTH_WARN_MIN - 1);
  const level = score >= HEALTH_GOOD_MIN ? 'good' : score >= HEALTH_WARN_MIN ? 'warn' : 'bad';
  return { s: score, l: level, c: checked, i: items };
}
