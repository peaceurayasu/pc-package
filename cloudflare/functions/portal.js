/**
 * Cloudflare Pages Function: /portal?t=…
 * お客さま用ページ（チケット付きリンク）は今まで通り GAS 側で開く。
 */
const GAS_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;

export function onRequestGet({ request, env }) {
  const gas = String(env.GAS_URL || '').trim();
  if (!GAS_RE.test(gas)) return new Response('GAS_URL が正しく設定されていません。', { status: 500 });
  const t = new URL(request.url).searchParams.get('t') || '';
  if (!/^[0-9a-f]{64}$/.test(t)) return new Response('リンクが正しくありません。', { status: 400 });
  return Response.redirect(gas + '?t=' + t, 302);
}
