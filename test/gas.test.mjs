// サーバー側（.gs）の、Google のサービスを使わない部分のテスト。実行：npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { loadGas } from './gas.mjs';

const G = loadGas();
// 別の場所（vm）で作った配列・オブジェクトを、比べられる形にする
const plain = (v) => JSON.parse(JSON.stringify(v));

test('日付：parseYmd_ は形をそろえ、ない日付は弾く', () => {
  assert.equal(G.parseYmd_('2026-1-5'), '2026-01-05');
  assert.equal(G.parseYmd_('2026/12/31'), '2026-12-31');
  assert.equal(G.parseYmd_('2026-02-29'), null);      // うるう年でない
  assert.equal(G.parseYmd_('2028-02-29'), '2028-02-29');
  assert.equal(G.parseYmd_('2026-13-01'), null);
  assert.equal(G.parseYmd_('1899-01-01'), null);
  assert.equal(G.parseYmd_('きょう'), null);
});

test('日付：parseYmdHm_ は区切りに空白かTを受け、秒は落とす', () => {
  assert.equal(G.parseYmdHm_('2026-10-04 9:05'), '2026-10-04 09:05');
  assert.equal(G.parseYmdHm_('2026-10-04T23:59:30'), '2026-10-04 23:59');
  assert.equal(G.parseYmdHm_('2026-10-04 24:00'), null);
  assert.equal(G.parseYmdHm_('2026-10-04'), null);
});

test('日付：dayDiff_ は月・年・うるう年をまたいでも合う', () => {
  assert.equal(G.dayDiff_('2026-01-31', '2026-02-01'), 1);
  assert.equal(G.dayDiff_('2026-12-31', '2027-01-01'), 1);
  assert.equal(G.dayDiff_('2028-02-28', '2028-03-01'), 2);
  assert.equal(G.dayDiff_('2026-03-10', '2026-03-01'), -9);
  assert.equal(G.dayDiff_('2026-03-10 12:00', '2026-03-11'), 1);   // 時刻は見ない
});

test('シートに書く値：先頭が = + - @ の文字は、数式にならないよう印を付ける', () => {
  assert.equal(G.toCell_('text', '=HYPERLINK("x")'), "'=HYPERLINK(\"x\")");
  assert.equal(G.toCell_('text', '-1'), "'-1");
  assert.equal(G.toCell_('text', '@user'), "'@user");
  assert.equal(G.toCell_('text', '普通の文'), '普通の文');
  assert.equal(G.toCell_('number', '12'), 12);
  assert.equal(G.toCell_('date', 'だめ'), '');
});

test('シートから読む値：fromCell_ は型ごとにそろえる', () => {
  assert.equal(G.fromCell_('date', '2026/1/2'), '2026-01-02');
  assert.equal(G.fromCell_('date', '2026-01-02 10:00'), '2026-01-02');
  assert.equal(G.fromCell_('datetime', '2026-01-02'), '2026-01-02 00:00');
  assert.equal(G.fromCell_('number', ' 7 '), 7);
  assert.equal(G.fromCell_('number', 'abc'), '');
  assert.equal(G.fromCell_('text', ''), '');
  // 日付の値（Date）は、スクリプトのタイムゾーン（東京）で読む
  assert.equal(G.fromCell_('datetime', new Date(Date.UTC(2026, 0, 1, 15, 30))), '2026-01-02 00:30');
});

test('入力の整え：cleanText_ は制御文字を落とし、改行をそろえ、長さで切る', () => {
  assert.equal(G.cleanText_('  あ\u0000い\r\nう\rえ  '), 'あい\nう\nえ');
  assert.equal(G.cleanText_('abcdef', 3), 'abc');
  assert.equal(G.cleanText_(null), '');
  assert.equal(G.cleanText_(12), '12');
});

test('パスワード：作ったハッシュで確かめられ、違うパスワード・壊れた値は通らない', () => {
  const hash = G.makePasswordHash_('correct horse');
  assert.match(hash, /^v1\$\d+\$[0-9a-f]{16}\$[0-9a-f]{64}$/);
  assert.equal(G.verifyPassword_('correct horse', hash), true);
  assert.equal(G.verifyPassword_('correct horsE', hash), false);
  assert.equal(G.verifyPassword_('x', 'v1$999999$salt$00'), false);   // 回数が多すぎる
  assert.equal(G.verifyPassword_('x', ''), false);
  assert.notEqual(G.makePasswordHash_('correct horse'), hash);         // ソルトが毎回違う
});

test('仮パスワード：決めた長さで、読みまちがえやすい文字を使わない', () => {
  for (let i = 0; i < 20; i++) {
    const pw = G.randomPassword_(10);
    assert.equal(pw.length, 10);
    assert.doesNotMatch(pw, /[ilo01IO]/);
  }
});

test('スタッフID：英数字で始まり、メールアドレスの形も使える', () => {
  assert.equal(G.isValidStaffId_('admin'), true);
  assert.equal(G.isValidStaffId_('yu-ya@example.jp'), true);
  assert.equal(G.isValidStaffId_('ab'), false);
  assert.equal(G.isValidStaffId_('.admin'), false);
  assert.equal(G.isValidStaffId_('a b c'), false);
});

test('画面の状態：cleanViewState_ は決めた形だけ残す', () => {
  const v = plain(G.cleanViewState_({
    q: { 'act.text': '印刷', 'bad key': 'x', 'act.long': 'x'.repeat(101) },
    sort: { acts: { i: 2, dir: -1 }, bad: { i: 99, dir: 1 }, x: { i: 1, dir: 0 } },
    per: { act: { mode: 'week' }, rep: { mode: 'year' } },
    extra: 'drop'
  }));
  assert.deepEqual(v, { q: { 'act.text': '印刷' }, sort: { acts: { i: 2, dir: -1 } }, per: { act: { mode: 'week' } } });
  assert.deepEqual(plain(G.cleanViewState_('壊れた値')), { q: {}, sort: {}, per: {} });
});

test('収集ツール：使えないシリアルを見分ける', () => {
  for (const s of ['', 'abc', 'Default string', 'To be filled by O.E.M.', '0000000', '取得失敗', 'System Serial Number']) assert.equal(G.isJunkSerial_(s), true, s);
  assert.equal(G.isJunkSerial_('5CD1234XYZ'), false);
});

test('収集ツール：メーカー名を選択肢に当てはめる（短い名前は語の区切りで）', () => {
  const options = { 'メーカー': ['HP', 'Dell', 'NEC', '富士通', 'Dynabook'].map((value) => ({ value, active: true })) };
  assert.equal(G.normalizeMaker_('Hewlett-Packard', options), 'HP');
  assert.equal(G.normalizeMaker_('HP', options), 'HP');
  assert.equal(G.normalizeMaker_('Dell Inc.', options), 'Dell');
  assert.equal(G.normalizeMaker_('NEC Corporation', options), 'NEC');
  assert.equal(G.normalizeMaker_('TOSHIBA', options), 'Dynabook');
  assert.equal(G.normalizeMaker_('Connecting', options), '');     // 'nec' を含むが、語の区切りではない
  assert.equal(G.normalizeMaker_('Lenovo', options), '');          // 選択肢に無い
});

test('ネットワーク台帳：スキャン結果をそろえる（自分・スマホ・重複・おかしな値は捨てる）', () => {
  const r = plain(G.cleanNetScan_({
    network: { ip: '192.168.10.23', prefix: 24 },
    devices: [
      { ip: '192.168.10.1', mac: '00:a0:de:00:11:22', kind: 'ルーター（ゲートウェイ）', title: 'RTX830', ports: [443, 80, 80, 99999], vendor: 'YAMAHA' },
      { ip: '192.168.10.23', mac: '00-11-22-33-44-55', kind: 'このPC' },
      { ip: '192.168.10.50', mac: '12-34-56-78-9A-BC', kind: 'PC・NAS' },          // 2文字目が 2 … ランダムMAC
      { ip: '192.168.10.60', mac: 'DA-00-00-00-00-01', kind: 'スマホ・タブレット（推定）' },
      { ip: '192.168.10.70', mac: '', kind: 'プリンター・複合機', ports: '9100,80' },
      { ip: '192.168.10.71', mac: '00-A0-DE-00-11-22', kind: 'NAS' },             // 1件目と同じ MAC
      { ip: '300.1.1.1', kind: 'NAS' },
      'x', null
    ]
  }));
  assert.equal(r.network, '192.168.10.0/24');
  assert.deepEqual(r.devices.map((d) => d.ip), ['192.168.10.1', '192.168.10.70']);
  assert.equal(r.devices[0].mac, '00-A0-DE-00-11-22');
  assert.equal(r.devices[0].ports, '80 443');
  assert.equal(r.devices[1].ports, '80 9100');
  assert.equal(r.devices[0].vendor, 'YAMAHA');
  assert.equal(r.devices[1].vendor, '');          // 古いツール（v1.16）は送ってこない
  assert.equal(G.normalizeMac_('000000000000'), '');
});

test('ネットワーク台帳：MAC で同じ機器を見分け、固定した種類は上書きしない', () => {
  const rows = [
    { _row: 2, 'MACアドレス': '00-A0-DE-00-11-22', 'IPアドレス': '192.168.10.1', 'ネットワーク': '192.168.10.0/24', '種類': 'UTM', '種類を固定': 'はい' },
    { _row: 3, 'MACアドレス': '', 'IPアドレス': '192.168.10.70', 'ネットワーク': '192.168.10.0/24', '種類': '不明', '種類を固定': '' }
  ];
  const scan = { network: '192.168.10.0/24', devices: [
    { ip: '192.168.10.2', mac: '00-A0-DE-00-11-22', host: '', kind: 'ルーター（ゲートウェイ）', title: 'RTX830', server: '', ports: '80' },
    { ip: '192.168.10.70', mac: '00-80-77-11-22-33', host: 'BRN001', kind: 'プリンター・複合機', title: '', server: '', ports: '9100' },
    { ip: '192.168.10.80', mac: '00-11-32-AA-BB-CC', host: '', kind: 'NAS', title: 'DS220+', server: '', ports: '5000', vendor: 'Synology' }
  ] };
  const m = plain(G.mergeNetScan_(rows, scan, '2026-12-09 10:00', 'PC-01'));
  assert.equal(m.updates.length, 2);
  assert.equal(m.updates[0].row._row, 2);
  assert.equal(m.updates[0].changes['IPアドレス'], '192.168.10.2');
  assert.equal(m.updates[0].changes['種類'], undefined);          // 固定しているので変えない
  assert.equal(m.updates[1].row._row, 3);                          // MAC の無かった行に MAC を入れて使う
  assert.equal(m.updates[1].changes['MACアドレス'], '00-80-77-11-22-33');
  assert.equal(m.updates[1].changes['種類'], 'プリンター・複合機');
  assert.equal(m.adds.length, 1);
  assert.equal(m.adds[0]['初回発見日時'], '2026-12-09 10:00');
  assert.equal(m.adds[0]['見つけたPC'], 'PC-01');
  assert.equal(m.adds[0]['メーカー'], 'Synology');
  assert.equal(m.updates[0].changes['メーカー'], undefined);      // 送ってこなかったメーカーは消さない
  assert.ok(G.SCHEMA[G.SHEET_NETDEVICES].some((c) => c[0] === 'メーカー'));
  assert.ok(G.LAYOUT_NET_KINDS.includes('cam') && G.LAYOUT_NET_KINDS.includes('pc'));
});

test('ネットワーク台帳：注意点は送ってきた時だけ書き換え、台帳の名前をツールへ返す', () => {
  const c = plain(G.cleanNetScan_({ network: { ip: '10.0.0.5', prefix: 24 }, devices: [
    { ip: '10.0.0.1', mac: '00-A0-DE-00-00-01', kind: 'ルーター（ゲートウェイ）', risks: '[中] SNMP が public' },
    { ip: '10.0.0.2', mac: '00-A0-DE-00-00-02', kind: 'NAS' }
  ] }));
  assert.equal(c.devices[0].risks, '[中] SNMP が public');
  assert.equal(c.devices[1].risks, null);           // 古いツール（v1.17 まで）は送ってこない
  const rows = [
    { _row: 2, 'MACアドレス': '00-A0-DE-00-00-01', 'IPアドレス': '10.0.0.1', 'ネットワーク': '10.0.0.0/24', '種類': 'UTM', '種類を固定': 'はい', '名前': '本社UTM', '注意点': '' },
    { _row: 3, 'MACアドレス': '00-A0-DE-00-00-02', 'IPアドレス': '10.0.0.2', 'ネットワーク': '10.0.0.0/24', '種類': 'NAS', '種類を固定': '', '名前': '', '注意点': '[高] Telnet' },
    { _row: 4, 'MACアドレス': '', 'IPアドレス': '10.0.0.9', 'ネットワーク': '10.0.0.0/24', '種類': 'その他', '種類を固定': '', '名前': '受付の機械', '備考': '保守：ABC社' },
    { _row: 5, 'MACアドレス': '', 'IPアドレス': '192.168.0.9', 'ネットワーク': '192.168.0.0/24', '種類': 'その他', '種類を固定': '', '名前': '別の拠点' }
  ];
  const m = plain(G.mergeNetScan_(rows, c, '2026-12-10 10:00', 'PC-01'));
  assert.equal(m.updates[0].changes['注意点'], '[中] SNMP が public');
  assert.equal(m.updates[1].changes['注意点'], undefined);        // 送ってこなかったので消さない
  const names = plain(G.netNamesFor_(rows, '10.0.0.0/24'));
  assert.deepEqual(names.map((x) => x.name), ['本社UTM', '受付の機械']);   // 名前の無い行・よそのネットワークの MAC 無しの行は返さない
  assert.equal(names[0].kind, 'UTM');
  assert.equal(names[0].mac, '00-A0-DE-00-00-01');
  assert.equal(names[1].note, '保守：ABC社');
});

test('ネットワーク台帳の要対応：見つからない大事な機器と、新しい機器', () => {
  const rows = [
    // 前のスキャンからある機器
    { 'ネット機器ID': 'N00001', '顧客ID': 'C1', 'ネットワーク': 'n1', '種類': 'NAS', 'IPアドレス': '10.0.0.10', '初回発見日時': '2026-11-01 10:00', '最終発見日時': '2026-12-01 10:00' },
    { 'ネット機器ID': 'N00002', '顧客ID': 'C1', 'ネットワーク': 'n1', '種類': 'PC（Windows）', 'IPアドレス': '10.0.0.20', '初回発見日時': '2026-11-01 10:00', '最終発見日時': '2026-12-01 10:00' },
    { 'ネット機器ID': 'N00003', '顧客ID': 'C1', 'ネットワーク': 'n1', '種類': 'ルーター（ゲートウェイ）', 'IPアドレス': '10.0.0.1', '初回発見日時': '2026-11-01 10:00', '最終発見日時': '2026-12-08 10:00' },
    { 'ネット機器ID': 'N00004', '顧客ID': 'C1', 'ネットワーク': 'n1', '種類': 'その他', 'IPアドレス': '10.0.0.77', '初回発見日時': '2026-12-08 10:00', '最終発見日時': '2026-12-08 10:00' },
    { 'ネット機器ID': 'N00005', '顧客ID': 'C1', 'ネットワーク': 'n1', '種類': 'プリンター・複合機', 'IPアドレス': '10.0.0.30', '初回発見日時': '2026-01-01 10:00', '最終発見日時': '2026-03-01 10:00' },   // 60日より前に消えた
    // 初めてのスキャンしかない顧客（全部「新しい」にしない）
    { 'ネット機器ID': 'N00006', '顧客ID': 'C2', 'ネットワーク': 'n2', '種類': 'NAS', 'IPアドレス': '10.1.0.10', '初回発見日時': '2026-12-08 10:00', '最終発見日時': '2026-12-08 10:00' },
    // 無効な顧客
    { 'ネット機器ID': 'N00007', '顧客ID': 'C9', 'ネットワーク': 'n9', '種類': 'NAS', 'IPアドレス': '10.9.0.10', '初回発見日時': '2026-11-01 10:00', '最終発見日時': '2026-11-02 10:00' },
    { 'ネット機器ID': 'N00008', '顧客ID': 'C9', 'ネットワーク': 'n9', '種類': 'NAS', 'IPアドレス': '10.9.0.11', '初回発見日時': '2026-11-01 10:00', '最終発見日時': '2026-12-02 10:00' }
  ];
  const out = [];
  G.netAlerts_(rows, (id) => id !== 'C9', (category, targetType, targetId, customerId, level, title, detail, sig) => out.push({ category, targetType, targetId, customerId, level, title, sig }));
  const got = plain(out);
  assert.deepEqual(got.map((a) => a.category + ':' + a.targetId), ['netgone:N00001', 'netnew:C1']);
  assert.equal(got[0].level, 'danger');
  assert.equal(got[0].targetType, 'netdevice');
  assert.equal(got[0].sig, '2026-12-01 10:00');
  assert.equal(got[1].sig, 'N00004');
  assert.ok(G.ALERT_CATEGORIES.some((c) => c[0] === 'netgone'));
});

test('ファイルの中身の先頭が、拡張子と合っているか', () => {
  const bytes = (...b) => b.map((x) => (x > 127 ? x - 256 : x));
  assert.equal(G.looksLike_(bytes(0x25, 0x50, 0x44, 0x46, 0x2d), 'pdf'), true);
  assert.equal(G.looksLike_(bytes(0xff, 0xd8, 0xff), 'jpg'), true);
  assert.equal(G.looksLike_(bytes(0x4d, 0x5a, 0x90), 'jpg'), false);    // exe を jpg と名乗っている
  assert.equal(G.looksLike_(bytes(0x50, 0x4b, 0x03, 0x04), 'xlsx'), true);
  assert.equal(G.looksLike_(bytes(0x89, 0x50, 0x4e, 0x47), 'png'), true);
});

test('画像の data URL：決めた形で、中身も画像のものだけ通す', () => {
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64');
  assert.equal(G.cleanImageDataUrl_(png, 1000), png);
  assert.equal(G.cleanImageDataUrl_('data:image/svg+xml;base64,PHN2Zz4=', 1000), '');
  assert.equal(G.cleanImageDataUrl_('data:image/png;base64,' + Buffer.from('<html>').toString('base64'), 1000), '');
  assert.equal(G.cleanImageDataUrl_(png, 10), '');      // 長すぎる
});

test('要対応：出さない種類は外し、danger を先に、種類の順に並べる', () => {
  const list = [
    { key: 'repair:R1', category: 'repair', level: 'warn' },
    { key: 'license:L1', category: 'license', level: 'warn' },
    { key: 'disk:D1', category: 'disk', level: 'danger' },
    { key: 'stale:D2', category: 'stale', level: 'warn' },
    { key: 'license:L0', category: 'license', level: 'danger' }
  ];
  const out = plain(G.finishAlerts_(list, { '要対応に出さない種類': 'stale, ないもの' }));
  assert.deepEqual(out.map((a) => a.key), ['disk:D1', 'license:L0', 'license:L1', 'repair:R1']);
});

test('要対応：ライセンスなど期限のある種類は、期限の早い順', () => {
  const list = [
    { key: 'license:L1', category: 'license', level: 'warn', sig: '2027-03-01|近い' },
    { key: 'license:L2', category: 'license', level: 'warn', sig: '2027-01-15|近い' },
    { key: 'license:L3', category: 'license', level: 'danger', sig: '2026-11-30|切れ' },
    { key: 'license:L4', category: 'license', level: 'danger', sig: '2026-06-01|切れ' },
    { key: 'repair:R2', category: 'repair', level: 'warn', sig: '受付' },
    { key: 'repair:R1', category: 'repair', level: 'warn', sig: '修理中' }
  ];
  const out = plain(G.finishAlerts_(list, {}));
  assert.deepEqual(out.map((a) => a.key), ['license:L4', 'license:L3', 'license:L2', 'license:L1', 'repair:R1', 'repair:R2']);
});

test('要対応：「対応済み」は、判定値が同じで、再表示日数のあいだだけ', () => {
  const alert = { sig: '2026-10-01|近い' };
  const state = { '判定値': '2026-10-01|近い', '対応済み日時': '2026-10-01 09:00' };
  const settings = { 'アラートの再表示日数': '30' };
  assert.equal(G.isAlertResolved_(alert, state, settings, '2026-10-30'), true);
  assert.equal(G.isAlertResolved_(alert, state, settings, '2026-10-31'), false);     // 30日たった
  assert.equal(G.isAlertResolved_({ sig: '2026-10-01|切れ' }, state, settings, '2026-10-02'), false);   // 状況が変わった
  assert.equal(G.isAlertResolved_(alert, state, { 'アラートの再表示日数': '0' }, '2030-01-01'), true);   // 0は出し直さない
  assert.equal(G.isAlertResolved_(alert, null, settings, '2026-10-02'), false);
});

test('月次レポート：月の指定を確かめ、月末を出す', () => {
  assert.equal(G.monthEnd_('2026-02'), '2026-02-28');
  assert.equal(G.monthEnd_('2028-02'), '2028-02-29');
  assert.equal(G.monthEnd_('2026-12'), '2026-12-31');
  assert.throws(() => G.checkReportMonth_('2026-13'));
  assert.throws(() => G.checkReportMonth_('2999-01'));      // 先の月
  assert.equal(G.checkReportMonth_('2025-04'), '2025-04');
});

test('レイアウト図：知らない種類・ほかの顧客の機器は捨て、値は決めた範囲にする', () => {
  // sanitizeLayoutElements_ は機器のシートを読むので、その部分だけ差し替える
  const g = G.$global, real = g.readTable_;
  g.readTable_ = () => ({ rows: [{ '機器ID': 'D1', '顧客ID': 'C1' }, { '機器ID': 'D9', '顧客ID': 'C2' }] });
  try {
    const out = plain(G.sanitizeLayoutElements_([
      { type: 'pin', x: 10, y: 10, deviceId: 'D1' },
      { type: 'pin', x: 10, y: 10, deviceId: 'D9' },                       // ほかの顧客の機器
      { type: 'desk', x: 500, y: -99, w: 0, h: 8, color: 'red', text: '机', r: 370 },
      { type: 'script', x: 1, y: 1 },                                         // 知らない種類
      { type: 'text', x: 1, y: 1, text: '' },                                 // 空の文字
      { type: 'poly', points: [[0, 0], [10, 'a']] },                          // 形が違う点
      { type: 'icon', x: 1, y: 1, icon: '<b>', size: 20 }                      // 決めたアイコンでない
    ], 'C1'));
    assert.deepEqual(out, [
      { type: 'pin', x: 10, y: 10, deviceId: 'D1' },
      { type: 'desk', x: 120, y: -20, w: 1, h: 8, color: '', text: '机', r: 10 }
    ]);
    assert.throws(() => G.sanitizeLayoutElements_('壊れた値', 'C1'));
  } finally {
    g.readTable_ = real;
  }
});

test('設定の既定値と、画面から変えられる種類が食い違っていない', () => {
  const keys = new Set(plain(G.SETTING_DEFAULTS).map((d) => d[0]));
  for (const k of Object.keys(plain(G.SETTING_TYPES))) assert.ok(keys.has(k), '既定値が無い設定：' + k);
});

test('キャッシュの部品：もとになるシートは、どれも実在するシート名', () => {
  const order = new Set(plain(G.SHEET_ORDER));
  for (const [part, sheets] of Object.entries(plain(G.CACHE_DEPS))) {
    for (const s of sheets) assert.ok(order.has(s), part + ' → ' + s);
  }
  for (const name of order) assert.ok(plain(G.SCHEMA)[name], '列の定義が無いシート：' + name);
});


test('ドライブのURL・IDから、ファイルのIDを取り出す（収集ツールの配布）', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUv';
  assert.equal(G.releaseFileId_('https://drive.google.com/file/d/' + id + '/view'), id);
  assert.equal(G.releaseFileId_('https://drive.google.com/open?id=' + id), id);
  assert.equal(G.releaseFileId_(id), id);
  assert.equal(G.releaseFileId_('短い'), '');
});

test('RSS：記事の文字から、タグ・CDATA・文字参照を取りのぞく', () => {
  assert.equal(G.rssText_('<![CDATA[<p>Windows &amp; Office</p>]]>'), 'Windows & Office');
  assert.equal(G.rssText_('&lt;b&gt;太字&lt;/b&gt;'), '太字');
  assert.equal(G.rssText_('&#x30C6;&#12473;&#x30C8;'), 'テスト');
  assert.equal(G.rssText_(null), '');
});

test('RSS：RSS 2.0 と Atom の記事を読み、日付の読めない記事と https 以外のリンクは捨てる', () => {
  const rss = '<rss><channel>' +
    '<item><title>KB5001234 で印刷できない</title><link>https://example.com/a</link><pubDate>Mon, 03 Nov 2026 10:00:00 +0900</pubDate><description>回避策あり</description></item>' +
    '<item><title>日付なし</title><link>https://example.com/b</link></item>' +
    '<item><title>http のリンク</title><link>http://example.com/c</link><pubDate>Tue, 04 Nov 2026 09:00:00 +0900</pubDate></item>' +
    '</channel></rss>';
  const items = plain(G.parseRss_(rss));
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'KB5001234 で印刷できない');
  assert.equal(items[0].date, '2026-11-03');
  assert.equal(items[0].link, 'https://example.com/a');
  assert.equal(items[1].link, '');
  const atom = plain(G.parseRss_('<feed><entry><title>Atom の記事</title><link rel="alternate" href="https://example.com/x"/><updated>2026-11-05T01:00:00Z</updated></entry></feed>'));
  assert.equal(atom.length, 1);
  assert.equal(atom[0].link, 'https://example.com/x');
});

test('RSS：記事の種類を決める', () => {
  assert.equal(G.rssKind_('Intel のドライバー更新'), 'ドライバー');
  assert.equal(G.rssKind_('KB5001234 を配信'), '更新プログラム');
  assert.equal(G.rssKind_('新しいノートPCが発売'), 'その他');
});

test('ファイルの版：FILE_MANIFEST のファイルが全部あり、中の版の印と一致する（差し替え漏れ・古いファイルの混入を見つける）', () => {
  const manifest = plain(G.FILE_MANIFEST);
  assert.ok(Object.keys(manifest).length > 0);
  const versions = plain(G.FILE_VERSIONS_);
  for (const [name, want] of Object.entries(manifest)) {
    assert.ok(existsSync(name), name + ' が無い');
    const got = name.endsWith('.gs') ? versions[name] : ((/@file-version (\d+\.\d+\.\d+)/.exec(readFileSync(name, 'utf8')) || [])[1]);
    assert.equal(got, want, name + ' の版が FILE_MANIFEST と違う');
  }
  // FILE_MANIFEST の版の、いちばん新しいものが APP_VERSION
  const newest = Object.values(manifest).sort((a, b) => a.split('.').map(Number).reduce((r, v, i) => r || v - b.split('.').map(Number)[i], 0)).pop();
  assert.equal(G.APP_VERSION, newest);
});

test('管理画面：Admin.html が読み込む部品は、どれも実在し、中に <? が入っていない', () => {
  const admin = readFileSync('Admin.html', 'utf8');
  const used = [...admin.matchAll(/<\?!= include_\('(\w+)'\) \?>/g)].map((m) => m[1]);
  assert.ok(used.includes('AdminCss') && used.includes('AdminCore'));
  for (const name of used) {
    assert.ok(existsSync(name + '.html'), name + '.html が無い');
    assert.ok(!readFileSync(name + '.html', 'utf8').includes('<?'), name + '.html の中に <? があると、そのまま画面に出てしまう');
  }
});

test('仮パスワード：出したパスワードのままなら「仮」、本人が変えたら「仮」でなくなる', () => {
  const hash = G.makePasswordHash_('Temp12345x');
  const staff = { 'スタッフID': 'Yamada', 'パスワードハッシュ': hash };
  assert.equal(G.isTempPassword_(staff), false);                    // 印がまだ無い
  G.markTempPassword_('yamada', hash);                              // ID の大文字・小文字は区別しない
  assert.equal(G.isTempPassword_(staff), true);
  assert.equal(G.isTempPassword_({ 'スタッフID': 'yamada', 'パスワードハッシュ': G.makePasswordHash_('MyOwnPass99') }), false);   // 本人が変えた
  assert.equal(G.isTempPassword_({ 'スタッフID': 'suzuki', 'パスワードハッシュ': hash }), false);   // ほかの人
  G.clearTempPassword_('yamada', G.makePasswordHash_('MyOwnPass99'));
  assert.equal(G.isTempPassword_(staff), false);
  assert.equal(G.isTempPassword_(null), false);
  assert.equal(G.isTempPassword_({ 'スタッフID': 'x' }), false);
});

test('仮パスワード：印が無い人は、変更履歴のいちばん新しい記録で見分け、結果を印に残す', () => {
  const g = G.$global, real = g.rowsWhere_;
  const audit = [];
  let reads = 0;
  g.rowsWhere_ = (sheet, col, value) => { reads++; return audit.filter((r) => r['対象'] === value); };
  const row = (n, at, kind, target) => ({ _row: n, '日時': at, '種別': kind, '対象': target });
  try {
    // 再設定のあと、本人が変えていない → 仮パスワードのまま
    audit.push(row(2, '2026-10-01 09:00', 'スタッフ追加', 'tanaka'), row(3, '2026-10-02 09:00', 'パスワード変更', 'tanaka'), row(9, '2026-11-01 10:00', 'パスワード再設定', 'Tanaka'));
    const tanaka = { 'スタッフID': 'Tanaka', 'パスワードハッシュ': G.makePasswordHash_('Temp9999aa') };
    assert.equal(G.isTempPassword_(tanaka), true);
    const before = reads;
    assert.equal(G.isTempPassword_(tanaka), true);
    assert.equal(reads, before);                       // 2回めは変更履歴を読まない（印から）
    // 本人が変えたあと → 出ない
    const tanakaOwn = G.makePasswordHash_('MyOwnPass99');
    G.clearTempPassword_('tanaka', tanakaOwn);
    assert.equal(G.isTempPassword_({ 'スタッフID': 'Tanaka', 'パスワードハッシュ': tanakaOwn }), false);
    // 最後が本人の変更 → 仮パスワードではない
    audit.push(row(4, '2026-10-05 09:00', 'パスワード再設定', 'sato'), row(5, '2026-10-06 09:00', 'パスワード変更', 'sato'));
    assert.equal(G.isTempPassword_({ 'スタッフID': 'sato', 'パスワードハッシュ': G.makePasswordHash_('SatoPass123') }), false);
    // 変更履歴に何も無い → 仮パスワードとは見なさない
    assert.equal(G.isTempPassword_({ 'スタッフID': 'nobody', 'パスワードハッシュ': G.makePasswordHash_('Whatever12') }), false);
  } finally {
    g.rowsWhere_ = real;
  }
});

test('仮パスワード：「仮ではない」と覚えたあとに、印を付けない方法で再設定されても、変更履歴で見直して出す（admin の例）', () => {
  const g = G.$global, real = g.rowsWhere_;
  const audit = [];
  g.rowsWhere_ = (sheet, col, value) => audit.filter((r) => r['対象'] === value);
  try {
    // 1. admin が自分のパスワードでログイン → 仮ではない、と覚える
    audit.push({ _row: 2, '日時': '2026-11-01 09:00', '種別': 'パスワード変更', '対象': 'admin' });
    const own = { 'スタッフID': 'admin', 'パスワードハッシュ': G.makePasswordHash_('AdminOwn123') };
    assert.equal(G.isTempPassword_(own), false);
    // 2. 古い Setup.gs のメニューで再設定（印は付かない）。変更履歴には残る
    audit.push({ _row: 3, '日時': '2026-11-21 10:00', '種別': 'パスワード再設定', '対象': 'admin' });
    const temp = { 'スタッフID': 'admin', 'パスワードハッシュ': G.makePasswordHash_('Temp7777zz') };
    assert.equal(G.isTempPassword_(temp), true);        // パスワードが変わったので、見直して「仮」
    // 3. 本人が変えたら出ない。同じパスワードのままなら、見直さずに「仮ではない」
    const mine = G.makePasswordHash_('AdminNew456');
    G.clearTempPassword_('admin', mine);
    audit.push({ _row: 4, '日時': '2026-11-21 10:05', '種別': 'パスワード変更', '対象': 'admin' });
    assert.equal(G.isTempPassword_({ 'スタッフID': 'admin', 'パスワードハッシュ': mine }), false);
  } finally {
    g.rowsWhere_ = real;
  }
});

test('スマホに渡す対応履歴：完了していないものと、直近90日のものだけ', () => {
  const today = G.todayYmd_();
  const p = today.split('-').map(Number);
  const ago = (n) => { const d = new Date(p[0], p[1] - 1, p[2] - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const list = [
    { '対応ID': 'A1', '受付日': ago(5), 'ステータス': '完了' },
    { '対応ID': 'A2', '受付日': ago(90), 'ステータス': '完了' },
    { '対応ID': 'A3', '受付日': ago(91), 'ステータス': '完了' },
    { '対応ID': 'A4', '受付日': ago(400), 'ステータス': '対応中' }
  ];
  assert.deepEqual(plain(G.liteActivities_(list)).map((a) => a['対応ID']), ['A1', 'A2', 'A4']);
});

test('スマホに渡す修理：終わっていないものと、直近90日に受け付けた・終わったものだけ', () => {
  const today = G.todayYmd_();
  const p = today.split('-').map(Number);
  const ago = (n) => { const d = new Date(p[0], p[1] - 1, p[2] - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const list = [
    { '修理ID': 'R1', '受付日': ago(5), '完了日': ago(1), 'ステータス': '完了' },
    { '修理ID': 'R2', '受付日': ago(200), '完了日': ago(30), 'ステータス': '完了' },
    { '修理ID': 'R3', '受付日': ago(200), '完了日': ago(150), 'ステータス': '完了' },
    { '修理ID': 'R4', '受付日': ago(400), '完了日': '', 'ステータス': '対応中' }
  ];
  assert.deepEqual(plain(G.liteRepairs_(list)).map((r) => r['修理ID']), ['R1', 'R2', 'R4']);
});

test('新しい番号：覚えた番号の次を使い、手で足した大きい番号があれば列を全部読む', () => {
  const g = G.$global, realHead = g.tableHead_;
  const ids = ['X0001', 'X0002', 'X0003'];
  let fullReads = 0;
  const sheet = {
    getLastRow: () => ids.length + 1,
    getRange: (r, c, nr) => ({
      getValue: () => ids[r - 2],
      getValues: () => { fullReads++; return ids.slice(r - 2, r - 2 + (nr || 1)).map((v) => [v]); },
      createTextFinder: (want) => ({ matchCase() { return this; }, matchEntireCell() { return this; }, findNext: () => (ids.indexOf(want) !== -1 ? { getRow: () => 0 } : null) })
    })
  };
  g.tableHead_ = () => ({ sheet, headers: ['ID'] });
  try {
    assert.equal(G.nextId_('テスト', 'ID', 'X', 4), 'X0004');       // 初めては、列を全部読む
    assert.equal(fullReads, 1);
    ids.push('X0004');
    assert.equal(G.nextId_('テスト', 'ID', 'X', 4), 'X0005');       // 2回めからは、覚えた番号の次（全部は読まない）
    assert.equal(fullReads, 1);
    ids.push('X0005', 'X0009');                                     // 手で大きい番号を足した
    ids.splice(ids.indexOf('X0009'), 1); ids.splice(2, 0, 'X0009');  // しかも、いちばん下の行ではない
    assert.equal(G.nextId_('テスト', 'ID', 'X', 4), 'X0006');       // 空いている番号なので、そのまま使う（かぶらないことが大事）
    ids.push('X0006', 'X0007', 'X0008');                           // ほかの方法で、まとめて足した（覚えた番号は 6 のまま）
    assert.equal(G.nextId_('テスト', 'ID', 'X', 4), 'X0010');       // いちばん下の 8 の次は 9 だが、もうある → 全部読んで 10
    assert.equal(fullReads, 2);
  } finally { g.tableHead_ = realHead; }
});

test('韓国語の翻訳：ハングルの行だけを訳し、長い文の欄は原文を下に残す。訳したものを直した時は、新しい行だけ', () => {
  const g = G.$global;
  const calls = [];
  g.LanguageApp = { translate: (t, from, to, o) => { const sep = o && o.contentType === 'html' ? '<br>' : '\n'; calls.push([t, from, to]); return t.split(sep).map((l) => '訳:' + l).join(sep); } };
  try {
    const data = { '内容': '日本語の行\n안녕하세요\nもう1行\n감사합니다', '件名': 'x' };
    assert.deepEqual(plain(G.translateKorean_('activity', data, {})), ['内容']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'ko');
    const mark = G.TRANSLATE_MARK;
    assert.equal(data['内容'], '日本語の行\n訳:안녕하세요\nもう1行\n訳:감사합니다\n\n' + mark + '\n안녕하세요\n감사합니다');
    // 訳した文に、韓国語の行を足して直した
    const again = { '内容': data['内容'].replace('もう1行', 'もう1行\n좋아요') };
    G.translateKorean_('activity', again, {}, { '内容': data['内容'] });      // 前と同じ行（訳した後もハングルが残る行も）は訳し直さない
    assert.equal(again['内容'], '日本語の行\n訳:안녕하세요\nもう1行\n訳:좋아요\n訳:감사합니다\n\n' + mark + '\n안녕하세요\n감사합니다\n좋아요');
    // 設定で「いいえ」・対象外の記録・ハングルなし は何もしない
    const off = { '内容': '안녕' };
    assert.deepEqual(plain(G.translateKorean_('activity', off, { '韓国語を日本語に訳す': 'いいえ' })), []);
    assert.deepEqual(plain(G.translateKorean_('customer', { '備考': '안녕' }, {})), []);
    assert.deepEqual(plain(G.translateKorean_('repair', { '内容': 'ふつうの日本語' }, {})), []);
  } finally { delete g.LanguageApp; }
});

test('お客様に見せる文：原文（韓国語）の所は外す', () => {
  const mark = G.TRANSLATE_MARK;
  assert.equal(G.withoutOriginal_('訳した文\n\n' + mark + '\n안녕'), '訳した文');
  assert.equal(G.withoutOriginal_('ふつうの文'), 'ふつうの文');
  assert.deepEqual(plain(G.forCustomer_({ '内容': 'a\n' + mark + '\nb', '受付日': '2026-01-01' })), { '内容': 'a', '受付日': '2026-01-01' });
});

test('翻訳の言い換え：訳す前に PC の言葉を置き換え、ハングルが無くなった行は訳さない。訳した後の言い方もそろえる', () => {
  const g = G.$global;
  const calls = [];
  g.LanguageApp = { translate: (t, f, to, o) => { const sep = o && o.contentType === 'html' ? '<br>' : '\n'; calls.push(t); return t.split(sep).map((l) => l.replace('을 했습니다', 'をリブートしました')).join(sep); } };
  try {
    const gl = { pre: [['재부팅', '再起動'], ['프린터', 'プリンター']], post: [['リブート', '再起動']] };
    const out = plain(G.koToJa_(['프린터', '프린터 재부팅을 했습니다'], gl));
    assert.equal(out[0], 'プリンター');                     // 置き換えだけで済んだので、訳していない
    assert.equal(calls.length, 1);
    assert.equal(calls[0].replace(/<[^>]+>/g, ''), 'プリンター 再起動을 했습니다');
    assert.equal(out[1], 'プリンター 再起動をを再起動しました'.replace('をを再起動', 'を再起動'));
    // 最初から入っている言い換えは、長いものが先
    const def = G.translateGlossary_();
    assert.ok(def.pre.findIndex((x) => x[0] === '윈도우 업데이트') < def.pre.findIndex((x) => x[0] === '윈도우'));
  } finally { delete g.LanguageApp; }
});

test('翻訳：英数字（型番・Windows 11・IPアドレスなど）は訳さずに残し、HTML の記号も元に戻す', () => {
  const g = G.$global;
  let sent = '';
  // 英数字を勝手に変える翻訳のつもり（translate="no" の中は変えない）
  g.LanguageApp = { translate: (t, f, to, o) => {
    sent = t;
    assert.equal(o && o.contentType, 'html');
    return t.replace(/(<span translate="no">[^<]*<\/span>)|Windows|Excel/g, (m, keep) => keep || 'ウィンドウズ').replace(/윈도우 재설치/g, '再インストール');
  } };
  try {
    const out = plain(G.translateKeepAscii_(['Windows 11 윈도우 재설치 (IP 192.168.0.10, Excel & Word)', 'X1 Carbon <Gen 9>']));
    assert.ok(sent.indexOf('<span translate="no">Windows 11</span>') !== -1);
    assert.equal(out[0], 'Windows 11 再インストール (IP 192.168.0.10, Excel & Word)');
    assert.equal(out[1], 'X1 Carbon <Gen 9>');
  } finally { delete g.LanguageApp; }
});

test('Office 付きのPC：キッティング日から3か月後を期限にしたライセンスを1台に1つ作り、その機器に割り当てる', () => {
  assert.equal(G.addMonthsYmd_('2026-11-30', 3), '2027-02-28');      // 月末を越える日は、その月の最後の日
  assert.equal(G.addMonthsYmd_('2026-01-15', 3), '2026-04-15');
  const g = G.$global;
  const saved = { lic: [], alloc: [] };
  const keep = {};
  ['readTable_', 'nextId_', 'appendRecord_', 'ensureColumns_', 'logAudit_', 'echoRow_', 'toClient_', 'publicRecord_'].forEach((k) => { keep[k] = g[k]; });
  g.readTable_ = (sheet) => ({ rows: sheet === G.SHEET_LICENSES ? saved.lic : [] });
  g.nextId_ = (sheet) => (sheet === G.SHEET_LICENSES ? 'L' + (saved.lic.length + 1) : 'LA' + (saved.alloc.length + 1));
  g.appendRecord_ = (sheet, rec) => { (sheet === G.SHEET_LICENSES ? saved.lic : saved.alloc).push(rec); };
  g.ensureColumns_ = () => {}; g.logAudit_ = () => {};
  g.echoRow_ = (s, b, r) => r; g.toClient_ = (k, r) => r; g.publicRecord_ = (r) => r;
  try {
    assert.deepEqual(plain(G.officeTrialLicense_({ '機器ID': 'D1', 'Officeお試し': 'いいえ' })), {});
    const r = plain(G.officeTrialLicense_({ '機器ID': 'D1', '顧客ID': 'C9', '購入日': '2026-11-30', 'Officeお試し': 'はい', '利用者': '山田' }, { name: '管理者' }));
    assert.equal(r.officeLicense['有効期限'], '2027-02-28');
    assert.equal(r.officeLicense['顧客ID'], 'C9');
    assert.ok(r.officeLicense['備考'].indexOf('[Office切替:D1]') !== -1);
    assert.equal(r.officeAllocation['機器ID'], 'D1');
    // もう一度保存しても、2つ目は作らない
    assert.deepEqual(plain(G.officeTrialLicense_({ '機器ID': 'D1', '顧客ID': 'C9', 'Officeお試し': 'はい' }, { name: '管理者' })), {});
    assert.equal(saved.lic.length, 1);
  } finally { Object.keys(keep).forEach((k) => { g[k] = keep[k]; }); }
});

// ---- 機器の健康スコア（v0.147.0） ----
const healthyDiag = {
  'ストレージ': '■ Samsung SSD 980（SSD） ★OS\n  容量: 476.9GB\n  空き: 220.1GB / 使用率: 53.8%\n  健康状態: Healthy\n  推定消耗度: 4%\n  温度: 38℃',
  'Cドライブ空き': '220.1', 'ディスク関連イベント': 'なし', 'クラッシュダンプ': 'クラッシュダンプなし',
  'イベント重大': 0, 'イベントエラー': 12, 'ウイルス対策ソフト': 'Windows Defender（有効の可能性）',
  'BitLocker': '■ C:\n  保護状態: On\n  暗号化状況: FullyEncrypted\n  暗号化割合: 100%',
  'Windows Update': '再起動待ち: なし / 直近の適用: KB5040000（2026/11/20） / 保留中の更新: 0 件',
  'バッテリー状態': '劣化状況: 設計容量比 92.3%（設計:50000mWh / 満充電:46150mWh）', '稼働時間': '稼働時間: 約 2.1 日（最終起動: 2026/11/30 08:00）'
};

test('健康スコア：問題のないPCは100点で良好、調べた項目が全部並ぶ', () => {
  const h = plain(G.deviceHealth_(healthyDiag, '2026-12-02'));
  assert.equal(h.s, 100);
  assert.equal(h.l, 'good');
  assert.deepEqual(h.i, []);
  assert.deepEqual(h.c.slice().sort(), ['av', 'battery', 'bitlocker', 'cap', 'crash', 'disk', 'diskev', 'event', 'uptime', 'wu']);
});

test('健康スコア：ディスクの異常イベントが1つでもあれば、点数を要対応の帯まで下げる', () => {
  const h = plain(G.deviceHealth_({ ...healthyDiag, 'ディスク関連イベント': '■ EventID 7（内蔵ドライブ（C:））[2026/11/30 10:00]\n  不良ブロック' }, '2026-12-02'));
  assert.equal(h.s, 59);
  assert.equal(h.l, 'bad');
  assert.equal(h.i[0][0], 'diskev');
});

test('健康スコア：軽い問題は注意、点数は引いた分だけ下がる', () => {
  const h = plain(G.deviceHealth_({
    ...healthyDiag, 'Cドライブ空き': '12.4', '稼働時間': '稼働時間: 約 41.5 日（最終起動: 2026/10/22 08:00）',
    'Windows Update': '再起動待ち: あり / 直近の適用: 不明 / 保留中の更新: 7 件'
  }, '2026-12-02'));
  assert.equal(h.s, 100 - 12 - 5 - 5 - 8);
  assert.equal(h.l, 'warn');
  assert.deepEqual(h.i.map((x) => x[0]), ['cap', 'wu', 'wu', 'uptime']);
});

test('健康スコア：BitLocker なしは点を少し引くだけで、段階は良好のまま', () => {
  const h = plain(G.deviceHealth_({ ...healthyDiag, 'BitLocker': '■ C:\n  保護状態: Off\n  暗号化状況: FullyDecrypted\n  暗号化割合: 0%' }, '2026-12-02'));
  assert.equal(h.s, 95);
  assert.equal(h.l, 'good');
});

test('健康スコア：ブルースクリーンは30日以内なら注意の項目、古いものは情報だけ。色は点数で決まる', () => {
  const recent = plain(G.deviceHealth_({ ...healthyDiag, 'クラッシュダンプ': 'クラッシュダンプ 2件検出（最新: 2026/11/25 14:02）' }, '2026-12-02'));
  assert.equal(recent.i[0][1], 'warn');
  assert.equal(recent.s, 85);
  assert.equal(recent.l, 'good');      // v0.153.0：85点は良好（点数と色をそろえる）
  const old = plain(G.deviceHealth_({ ...healthyDiag, 'クラッシュダンプ': 'クラッシュダンプ 1件検出（最新: 2025/03/01 09:00）' }, '2026-12-02'));
  assert.equal(old.l, 'good');
  assert.equal(old.s, 97);
});

test('健康スコア：ディスク不良・ウイルス対策なし・バッテリー劣化が重なると0点より下がらない', () => {
  const h = plain(G.deviceHealth_({
    ...healthyDiag,
    'ストレージ': '■ HDD（HDD） ★OS\n  空き: 3.0GB / 使用率: 99.1%\n  健康状態: Warning\n\n■ SSD（SSD）\n  使用率: 20%\n  健康状態: Healthy\n  推定消耗度: 95%',
    'Cドライブ空き': '3.0', 'ディスク関連イベント': '■ EventID 51（内蔵ドライブ）\n  x\n\n■ EventID 153（内蔵ドライブ）\n  y',
    'ウイルス対策ソフト': '検出されませんでした', 'バッテリー状態': '劣化状況: 設計容量比 41%（設計:1 / 満充電:1）'
  }, '2026-12-02'));
  assert.equal(h.s, 0);
  assert.equal(h.l, 'bad');
  assert.ok(h.i.some((x) => x[0] === 'disk' && /Warning/.test(x[2])));
  assert.ok(h.i.some((x) => x[0] === 'disk' && /95%/.test(x[2])));
  assert.ok(h.i.some((x) => x[0] === 'diskev' && /2件/.test(x[2])));
});

test('健康スコア：92点なら、注意の項目があっても良好（色は点数どおり）', () => {
  const h = plain(G.deviceHealth_({ ...healthyDiag, 'Windows Update': '再起動待ち: あり / 直近の適用: 不明 / 保留中の更新: 0 件', 'クラッシュダンプ': 'クラッシュダンプ 1件検出（最新: 2025/03/01 09:00）' }, '2026-12-02'));
  assert.equal(h.s, 92);
  assert.equal(h.l, 'good');
});

test('健康スコア：古いツールで項目が無いときは引かない。何も無ければ null', () => {
  const h = plain(G.deviceHealth_({ 'イベント重大': 1, 'イベントエラー': 3, 'ストレージ': '取得失敗', 'Windows Update': '確認していません（設定で無効）' }, '2026-12-02'));
  assert.equal(h.s, 100);
  assert.deepEqual(h.c, ['event']);
  assert.equal(G.deviceHealth_({ 'ストレージ': '', 'イベント重大': '' }, '2026-12-02'), null);
  assert.equal(G.deviceHealth_(null), null);
});

test('健康スコア：ウイルス対策が無効の可能性だけなら要対応、有効が1つでもあれば問題なし', () => {
  assert.equal(G.deviceHealth_({ ...healthyDiag, 'ウイルス対策ソフト': 'ESET（無効の可能性）' }, '2026-12-02').l, 'bad');
  assert.equal(G.deviceHealth_({ ...healthyDiag, 'ウイルス対策ソフト': 'Windows Defender（無効の可能性） / ESET（有効の可能性）' }, '2026-12-02').l, 'good');
});

// ---- スキャンの紐づけ（v0.154.0） ----
test('スキャン：フォルダのURL・IDからフォルダIDを取り出す', () => {
  assert.equal(G.driveFolderId_('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing'), '1AbCdEfGhIjKlMnOp');
  assert.equal(G.driveFolderId_('https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOp'), '1AbCdEfGhIjKlMnOp');
  assert.equal(G.driveFolderId_('1AbCdEfGhIjKlMnOp'), '1AbCdEfGhIjKlMnOp');
  assert.equal(G.driveFolderId_('https://example.com/'), '');
  assert.equal(G.driveFolderId_(''), '');
});

test('スキャン：一覧は、付けたもの・PDFと画像以外・古いものを外して、新しい順に', () => {
  const day = 24 * 3600 * 1000, now = Date.UTC(2026, 11, 14, 1, 0, 0);
  const files = [
    { id: 'a', mime: 'application/pdf', created: now - 2 * day },
    { id: 'b', mime: 'image/jpeg', created: now - 1 * day },
    { id: 'c', mime: 'application/pdf', created: now - 3 * day },      // 付けた
    { id: 'd', mime: 'text/plain', created: now },                     // PDF・画像ではない
    { id: 'e', mime: 'image/png', created: now - 90 * day },           // 古い
    { id: 'f', mime: 'image/png', created: now - 5 * day }
  ];
  const got = plain(G.pickScanFiles_(files, ['c'], now - 60 * day, 10)).map((f) => f.id);
  assert.deepEqual(got, ['b', 'a', 'f']);
  assert.deepEqual(plain(G.pickScanFiles_(files, [], now - 60 * day, 2)).map((f) => f.id), ['b', 'a']);
});

test('API：管理画面が呼ぶ関数は全部 ADMIN_API_FNS にあり、全部定義されている', () => {
  const fns = plain(G.ADMIN_API_FNS);
  const html = ['Admin.html', 'AdminCore.html', 'AdminViews.html', 'AdminMobile.html', 'AdminModals.html', 'AdminActions.html']
    .filter((f) => existsSync(new URL('../' + f, import.meta.url)))
    .map((f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')).join('\n');
  const used = new Set([...html.matchAll(/\bcall\('([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]));
  for (const n of used) assert.ok(fns.includes(n), n + ' が ADMIN_API_FNS にない');
  for (const n of fns) {
    assert.ok(!n.endsWith('_'), n + ' は内部用（_ 付き）');
    assert.equal(typeof G[n], 'function', n + ' が定義されていない');
  }
});

test('API：adminApiCore_ は一覧にない関数や形の崩れた呼び出しを断る', () => {
  const req = (s) => ({ parameter: { api: '1' }, postData: { contents: s } });
  assert.equal(G.adminApiCore_(req('{"fn":"setupWarmTrigger","p":{}}')).error, 'invalid');
  assert.equal(G.adminApiCore_(req('{"fn":"constructor"}')).error, 'invalid');
  assert.equal(G.adminApiCore_(req('壊れたJSON')).error, 'invalid');
  assert.equal(G.adminApiCore_(req('null')).error, 'invalid');
  assert.equal(G.isAdminApiRequest_({ parameter: { api: '1' } }), true);
  assert.equal(G.isAdminApiRequest_({ parameter: {} }), false);
});

test('日付：fmtDate_（速い作り方）は Utilities.formatDate と同じ文字を返す（v0.174.0）', () => {
  const U = G.$global.Utilities;
  const tz = G.scriptTz_();
  const dates = [new Date(2026, 0, 1, 0, 0), new Date(2026, 11, 31, 23, 59), new Date(2024, 1, 29, 9, 5), new Date(Date.UTC(2026, 5, 30, 15, 0)), new Date(1999, 11, 31, 23, 59, 59)];
  for (let i = 0; i < 200; i++) dates.push(new Date(Date.UTC(1990, 0, 1) + Math.floor(i * 1234567891.7 % (40 * 365 * 86400000))));
  for (const d of dates) {
    assert.equal(G.fmtDate_(d, false), U.formatDate(d, tz, 'yyyy-MM-dd'), d.toISOString());
    assert.equal(G.fmtDate_(d, true), U.formatDate(d, tz, 'yyyy-MM-dd HH:mm'), d.toISOString());
  }
  // シートの「時刻だけ」のセル（1899-12-30）は、今まで通りの作り方
  const old = new Date(Date.UTC(1899, 11, 29, 15, 0));
  assert.equal(G.fmtDate_(old, false), U.formatDate(old, tz, 'yyyy-MM-dd'));
});

test('通知：Google チャットの Webhook の形・種類の除外・スタッフへの隠し（v0.176.0）', () => {
  assert.ok(G.CHAT_HOOK_RE.test('https://chat.googleapis.com/v1/spaces/AAAAbc123/messages?key=abcdefghijk&token=xyz123456'));
  assert.ok(!G.CHAT_HOOK_RE.test('https://example.com/v1/spaces/AAAAbc123/messages?key=abcdefghijk'));
  assert.ok(!G.CHAT_HOOK_RE.test('https://chat.googleapis.com/v1/spaces/AAAAbc123/messages?key=a"><script>'));
  const alerts = [{ category: 'disk' }, { category: 'stale' }, { category: 'license' }];
  assert.deepEqual(G.notifyFilter_(alerts, { 'チャットに入れない種類': 'stale, disk' }, 'チャットに入れない種類').map((a) => a.category), ['license']);
  assert.equal(G.notifyFilter_(alerts, {}, '通知メールに入れない種類').length, 3);
  const s = { 'GoogleチャットのWebhook': 'https://chat.googleapis.com/v1/spaces/AAAAbc123/messages?key=abcdefghijk&token=xyz123456' };
  assert.equal(G.publicSettings_(s, false)['GoogleチャットのWebhook'], '（設定済み）');
  assert.equal(G.publicSettings_(s, true)['GoogleチャットのWebhook'], s['GoogleチャットのWebhook']);
  assert.equal(G.chatEventOn_(Object.assign({ 'チャットに送る通知': 'daily,act_new' }, s), 'act_new'), true);
  assert.equal(G.chatEventOn_(Object.assign({ 'チャットに送る通知': 'daily' }, s), 'act_new'), false);
  assert.equal(G.chatEventOn_({ 'チャットに送る通知': 'daily' }, 'daily'), false);
});

test('収集ツール：仮受付のPCが顧客のトークンで届いたら、二重に作らずその顧客へ移す（v0.181.0）', async () => {
  const { makeDemoGas } = await import('../tools/dev/fake-gas.mjs');
  const D = makeDemoGas();
  const pendId = D.pendingCustomerId_();
  const devs = () => D.readTable_(D.SHEET_DEVICES).rows;
  const real = D.readTable_(D.SHEET_CUSTOMERS).rows.filter((c) => c['顧客名'] !== D.PENDING_CUSTOMER_NAME && c['状態'] === '有効')[0];
  const tok = 'b'.repeat(64);
  D.updateRecord_(D.SHEET_CUSTOMERS, real._row, { '受信トークン': tok });
  const d0 = devs()[0];
  D.updateRecord_(D.SHEET_DEVICES, d0._row, { '顧客ID': pendId, 'シリアル': 'PENDTEST01' });
  const n = devs().length;
  const send = (serial) => D.receiveCore_({ postData: { contents: JSON.stringify({ token: tok, serial: serial, data: { 'コンピューター名': 'PC-T' } }) } });
  const r = send('PENDTEST01');
  assert.equal(r.created, false);
  assert.equal(r.movedFromPending, true);
  assert.equal(devs().length, n);
  assert.equal(devs().filter((d) => d['機器ID'] === d0['機器ID'])[0]['顧客ID'], String(real['顧客ID']));
  assert.equal(send('PENDTEST01').movedFromPending, false);
  assert.equal(send('OTHER0001').created, true);
});

test('収集ツール：ライセンス情報を機器診断の「ライセンス」に入れ、一覧の軽い読み込みでは読まない（v0.186.0）', async () => {
  const { makeDemoGas } = await import('../tools/dev/fake-gas.mjs');
  const D = makeDemoGas();
  const real = D.readTable_(D.SHEET_CUSTOMERS).rows.filter((c) => c['顧客名'] !== D.PENDING_CUSTOMER_NAME && c['状態'] === '有効')[0];
  const tok = 'c'.repeat(64);
  D.updateRecord_(D.SHEET_CUSTOMERS, real._row, { '受信トークン': tok });
  const lic = '【Windows】Microsoft Windows 11 Pro\n　認証：認証済み　種類：メーカーの BIOS のキー　キーの末尾：3V66T\n【Office】Office Home & Business 2021（永続版）';
  const r = D.receiveCore_({ postData: { contents: JSON.stringify({ token: tok, serial: 'LICTEST01', data: { 'コンピューター名': 'PC-L', 'ライセンス': lic } }) } });
  const g = D.findById_(D.SHEET_DIAGNOSTICS, '機器ID', r.deviceId);
  assert.equal(g['ライセンス'], lic);
  assert.ok(D.DIAG_LEAN_SKIP.indexOf('ライセンス') !== -1);
  const lean = D.readTable_(D.SHEET_DIAGNOSTICS, D.DIAG_LEAN_SKIP).rows.filter((x) => x['機器ID'] === r.deviceId)[0];
  assert.equal(lean['ライセンス'], undefined);
});

test('Office 付きを外した時（v0.187.0）：自動で作ったライセンスと割当を消す（認証情報が付いたものは残す）', () => {
  const g = G.$global;
  const keep = {};
  ['readTable_', 'rowsWhere_', 'deleteRecord_', 'logAudit_'].forEach((k) => { keep[k] = g[k]; });
  const lic = [
    { _row: 5, 'ライセンスID': 'L5', '顧客ID': 'C1', '有効期限': '2027-02-28', '備考': 'x[Office切替:D1]' },
    { _row: 7, 'ライセンスID': 'L7', '顧客ID': 'C1', '有効期限': '2027-03-31', '備考': '[Office切替:D1]' },
    { _row: 9, 'ライセンスID': 'L9', '顧客ID': 'C1', '有効期限': '2027-03-31', '備考': '[Office切替:D2]' }
  ];
  const deleted = [];
  g.readTable_ = (s) => ({ rows: s === G.SHEET_LICENSES ? lic : [] });
  g.rowsWhere_ = (s, col, v) => {
    if (s === G.SHEET_ALLOCATIONS) return v === 'L5' ? [{ _row: 3, '割当ID': 'LA3' }, { _row: 8, '割当ID': 'LA8' }] : [];
    if (s === G.SHEET_CREDENTIALS) return v === 'L7' ? [{ '対象区分': 'ライセンス' }] : [];
    return [];
  };
  g.deleteRecord_ = (s, r) => deleted.push([s, r]);
  g.logAudit_ = () => {};
  try {
    const r = plain(G.removeOfficeTrialLicense_({ '機器ID': 'D1' }, { name: '管理者' }));
    assert.deepEqual(r.officeRemoved, ['L5']);
    assert.deepEqual(r.officeAllocRemoved, ['LA3', 'LA8']);
    assert.deepEqual(r.officeKept, ['L7']);
    // 同じシートは下の行から消す
    const allocDel = deleted.filter((x) => x[0] === G.SHEET_ALLOCATIONS).map((x) => x[1]);
    assert.deepEqual(allocDel, [8, 3]);
    assert.ok(deleted.some((x) => x[0] === G.SHEET_LICENSES && x[1] === 5));
    assert.ok(!deleted.some((x) => x[0] === G.SHEET_LICENSES && x[1] === 9));      // ほかの機器のものは消さない
    // チェックが付いている・外していない時は何もしない
    assert.deepEqual(plain(G.officeAfterSave_(false)({ '機器ID': 'D1', 'Officeお試し': 'いいえ' })), {});
  } finally { Object.keys(keep).forEach((k) => { g[k] = keep[k]; }); }
});
