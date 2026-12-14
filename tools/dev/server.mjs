// 手元で画面を試すサーバー：npm run build:cf のあと node tools/dev/server.mjs
//   cloudflare/dist を配り、/api はメモリの中の GAS（サンプルデータ入り）が答える。ログイン：admin / demo-pass-1234
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDemoGas } from './fake-gas.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cloudflare', 'dist');
const port = Number(process.env.PORT || 8787);
const G = makeDemoGas();
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let out;
      try { out = G.adminApiCore_({ parameter: { api: '1' }, postData: { contents: body } }); } catch (e) { out = { ok: false, error: 'server', message: String(e) }; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out === undefined ? null : out));
    });
    return;
  }
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const f = path.join(root, path.normalize(p));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(port, () => console.log('http://localhost:' + port + '/  （admin / demo-pass-1234）'));
