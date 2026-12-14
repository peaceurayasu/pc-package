// Cloudflare 版：会社名・ロゴ・タブの名前（GAS 版では、テンプレートに入っていた値。v0.169.0）
//   前に読んだものを、この端末から先に出す（待たない）。GAS から新しいものを読んだら、入れ替えて残す。
//   お客様ページのURL（?t=…）で開かれた時は、/portal（GAS のお客様ページへの転送）へ回す。
(function () {
  'use strict';
  var t = new URLSearchParams(location.search).get('t');
  if (t && /^[0-9a-f]{64}$/.test(t)) { location.replace('/portal?t=' + t); return; }
  var KEY = 'pcpkg_shell';
  function apply(info) {
    if (!info) return;
    var company = String(info.company || '');
    document.body.setAttribute('data-logo', String(info.logo || ''));
    ['bsBrand', 'loginCompany'].forEach(function (id) { var el = document.getElementById(id); if (el) el.textContent = company; });
    document.title = (company ? company + ' ' : '') + (info.appName || document.title);
    if (typeof window.showBrand === 'function') { try { window.showBrand(); } catch (e) { /* まだ動かせない */ } }
  }
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { saved = null; }
  apply(saved);
  function save(info) { try { localStorage.setItem(KEY, JSON.stringify(info)); } catch (e) { /* 残せなくても動く */ } }
  // ログインしたら、その時の会社名・ロゴを残す（次に開いた時、GAS の返事を待たずにログイン画面へ出せる）
  window.addEventListener('DOMContentLoaded', function () {
    var orig = window.showBrand;
    if (typeof orig !== 'function') return;
    window.showBrand = function () {
      var r = orig.apply(this, arguments);
      try {
        var D = window.S && window.S.D;
        if (D && D.settings) save({ company: String(D.settings['自社名'] || ''), logo: String(D.logo || ''), appName: D.appName });
      } catch (e) { /* 残せなくても動く */ }
      return r;
    };
  });
  var tries = 0;
  function load() {
    tries++;
    window.google.script.run.withSuccessHandler(onInfo).withFailureHandler(function (e) {
      console.warn('会社名・ロゴを読めませんでした', e);
      if (tries < 3) setTimeout(load, 3000 * tries);
    }).getShellInfo({});
  }
  function onInfo(r) {
    if (!r || !r.ok) { console.warn('会社名・ロゴを読めませんでした', r); if (tries < 3) setTimeout(load, 3000 * tries); return; }
    var info = { company: r.company, logo: r.logo, appName: r.appName };
    save(info);
    apply(info);
    // GAS（サーバー）と、この画面の版が違う時は知らせる（片方だけ新しくすると、うまく動かないことがある）
    if (r.appVersion && r.appVersion !== window.CF_BUILD_VERSION) {
      console.warn('サーバー v' + r.appVersion + ' と画面 v' + window.CF_BUILD_VERSION + ' の版が違います');
      var show = function () { if (typeof window.toast === 'function') window.toast('サーバー（GAS）v' + r.appVersion + ' と、この画面 v' + window.CF_BUILD_VERSION + ' の版が違います。両方を同じ版にしてください。', true); };
      if (document.readyState === 'complete') show(); else window.addEventListener('load', show);
    }
  }
  load();
})();
