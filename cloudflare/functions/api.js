/**
 * Cloudflare Pages Function: /api
 * 管理画面（静的ページ）からの呼び出しを、GAS の doPost（?api=1）へ中継する。
 * GAS の URL はリポジトリに置かず、Pages の環境変数 GAS_URL に入れる。
 */
// Google Workspace のアカウントだと /a/macros/<ドメイン>/s/…/exec の形になる
const GAS_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/;
function gasUrl(env) {
  const raw = env && env.GAS_URL;
  const v = String(raw || '').trim().replace(/^['"]|['"]$/g, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (!raw) return { error: 'GAS_URL が見つかりません。Worker の「設定」→「変数とシークレット」（ビルド変数ではない方）に入れてください。' };
  if (/\/dev$/.test(v)) return { error: 'GAS_URL が「/dev」で終わっています。デプロイの「ウェブアプリ」の URL（/exec で終わる）を入れてください。' };
  if (!GAS_RE.test(v)) return { error: 'GAS_URL の形が違います。https://script.google.com/macros/s/…/exec の形で入れてください。' };
  return { url: v };
}
const MAX_BODY = 30 * 1024 * 1024; // 写真・PDFの添付を含むため大きめ（GAS側の上限に合わせる）

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const g = gasUrl(env);
  if (g.error) return json({ ok: false, error: 'server', message: g.error }, 500);
  const gas = g.url;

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
