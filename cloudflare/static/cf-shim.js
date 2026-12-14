// Cloudflare 版：GAS の画面にある google.script.run の代わり（v0.169.0）
//   google.script.run.withSuccessHandler(…).withFailureHandler(…).関数名(引数) を、/api への POST にする。
//   /api は Cloudflare の functions/api.js が受けて、GAS（ウェブアプリURL?api=1）へ中継する。返事は GAS の関数の返事そのまま。
//   window.LAZY_SRC と window.CF_BUILD_VERSION は、build-cf.mjs がこのファイルの前に書き足す。
(function () {
  'use strict';
  function send(name, params, success, failure) {
    var body;
    try { body = JSON.stringify({ fn: name, p: params === undefined ? {} : params }); } catch (e) { if (failure) failure(e); return; }
    fetch('/api', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body, credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) {
        return res.text().then(function (text) {
          try { return JSON.parse(text); } catch (e) { throw new Error(res.status >= 500 ? 'サーバーの返事が読めませんでした（' + res.status + '）' : '返事が読めませんでした（' + res.status + '）'); }
        });
      })
      .then(function (r) { if (success) success(r); }, function (e) { if (failure) failure(e); });
  }
  function runner(success, failure) {
    return new Proxy({}, {
      get: function (target, name) {
        if (typeof name !== 'string') return undefined;
        if (name === 'withSuccessHandler') return function (f) { return runner(f, failure); };
        if (name === 'withFailureHandler') return function (f) { return runner(success, f); };
        if (name === 'withUserObject') return function () { return runner(success, failure); };
        return function (params) { send(name, params, success, failure); };
      }
    });
  }
  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = runner(null, null);

  // 使う時だけ読む部品（build-cf.mjs の @lazy-begin）
  var loading = {};
  window.lazyLoad = function (name) {
    if (loading[name]) return loading[name];
    var src = (window.LAZY_SRC || {})[name];
    if (!src) return Promise.reject(new Error('lazy ' + name));
    loading[name] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { delete loading[name]; s.remove(); reject(new Error('lazy ' + name)); };
      document.head.appendChild(s);
    });
    return loading[name];
  };
})();
