// アプリとして入れるための、最小の Service Worker（v0.171.0）
//   データ（/api）や画面のファイルは、ここでは何も貯めない（いつも最新を取りに行く。古い画面が残る心配がない）。
//   電波が無くて画面そのものが開けない時だけ、「オフラインです」の短いページを出す。
const OFFLINE_HTML = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>オフライン</title>' +
  '<body style="font-family:system-ui,sans-serif;background:#F7F5EE;color:#202B24;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center">' +
  '<div><div style="font-size:42px">📴</div><h1 style="font-size:18px">オフラインです</h1><p style="color:#6B756D">電波がつながったら、もう一度開いてください。</p>' +
  '<button onclick="location.reload()" style="font:inherit;padding:10px 20px;border-radius:10px;border:0;background:#1F4D3D;color:#fff">開き直す</button></div></body>';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;      // 画面を開く時だけ。ほかは、ふつうに通す
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
