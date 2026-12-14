/**
 * Cloudflare Pages Function: /api
 * 管理画面（静的ページ）からの呼び出しを、GAS の doPost（?api=1）へ中継する。
 * GAS の URL はリポジトリに置かず、Pages の環境変数 GAS_URL に入れる。
 */
const GAS_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
const MAX_BODY = 30 * 1024 * 1024; // 写真・PDFの添付を含むため大きめ（GAS側の上限に合わせる）

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const gas = String(env.GAS_URL || '').trim();
  if (!GAS_RE.test(gas)) return json({ ok: false, error: 'server', message: 'GAS_URL が正しく設定されていません。' }, 500);

  // 別のサイトから勝手に呼ばれないよう、同じサイトからの呼び出しだけを通す
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ ok: false, error: 'forbidden' }, 403);

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);
  const body = await request.text();
  if (body.length > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);

  let res;
  try {
    res = await fetch(gas + '?api=1', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body,
      redirect: 'follow'
    });
  } catch (e) {
    return json({ ok: false, error: 'server', message: 'GAS に届きませんでした。' }, 502);
  }
  const text = await res.text();
  try {
    JSON.parse(text);
  } catch (e) {
    return json({ ok: false, error: 'server', message: 'GAS の返事が読めませんでした（' + res.status + '）。' }, 502);
  }
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

export function onRequest() {
  return json({ ok: false, error: 'method' }, 405);
}
