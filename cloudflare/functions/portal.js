/**
 * Cloudflare Pages Function: /portal?t=…
 * お客さま用ページ（チケット付きリンク）は今まで通り GAS 側で開く。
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

export function onRequestGet({ request, env }) {
  const g = gasUrl(env);
  if (g.error) return new Response(g.error, { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const gas = g.url;
  const t = new URL(request.url).searchParams.get('t') || '';
  if (!/^[0-9a-f]{64}$/.test(t)) return new Response('リンクが正しくありません。', { status: 400 });
  return Response.redirect(gas + '?t=' + t, 302);
}
