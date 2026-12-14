/**
 * Cloudflare Workers 版の入口（v0.169.0）
 * 画面（dist）は静的アセットとして配り、/api と /portal だけをここで受ける。
 * 中身は Pages Functions（functions/api.js・portal.js）と同じものを使う。
 */
import { onRequestPost as apiPost, onRequest as apiOther } from './functions/api.js';
import { onRequestGet as portalGet } from './functions/portal.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const context = { request, env, ctx };
    if (url.pathname === '/api') return request.method === 'POST' ? apiPost(context) : apiOther(context);
    if (url.pathname === '/portal') {
      if (request.method === 'GET' || request.method === 'HEAD') return portalGet(context);
      return new Response('Method Not Allowed', { status: 405 });
    }
    return env.ASSETS.fetch(request);
  }
};
