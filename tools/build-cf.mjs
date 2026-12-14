// Cloudflare Pages 版の管理画面を作る（v0.169.0）。実行：npm run build:cf → cloudflare/dist に出る
//
// GAS 版と同じ部品（Admin.html・AdminCss・AdminCore …）から作る。中身は GAS 版と同じなので、直すのは今までどおり Admin*.html だけ。
//   - CSS・JS は、別のファイルにして小さくする（esbuild）。名前に中身の印（ハッシュ）を付け、ブラウザに長く残す
//     → 2回目からは、ページ・CSS・JS をネットから読まない（JS は、ブラウザが組み立て済みの形も残すので、動き出しも速い）
//   - google.script.run は、cf-shim.js が代わりをする（/api へ POST → Cloudflare の functions/api.js が GAS へ中継）
//   - 「@lazy-begin 名前 … @lazy-end 名前」で囲んだところは、別のファイルにして、使う時に読む（今はスキャンだけ）
//   - GAS のテンプレート（<?= … ?>）は、Config.gs の値か空にする。会社名・ロゴは、開いた時に GAS から読む（cf-shell.js）
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, copyFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfDir = path.join(root, 'cloudflare');
const out = path.join(cfDir, 'dist');
const assets = path.join(out, 'assets');
const read = (f) => readFileSync(path.join(root, f), 'utf8');

// ---- Config.gs から、版・名前など
const config = read('Config.gs');
const constOf = (name) => {
  const m = new RegExp('const ' + name + " = (?:'([^']*)'|(\\d+))").exec(config);
  if (!m) throw new Error('Config.gs に ' + name + ' が見つかりません');
  return m[1] !== undefined ? m[1] : m[2];
};
const APP_VERSION = constOf('APP_VERSION');
const APP_NAME = constOf('APP_NAME');
const REMEMBER_DAYS = constOf('REMEMBER_DAYS');

rmSync(out, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 10);
const emit = (base, ext, text) => {
  const name = base + '.' + hash(text) + '.' + ext;
  writeFileSync(path.join(assets, name), text);
  return 'assets/' + name;
};
const minJs = (code, file) => {
  try {
    // format を付けないので、いちばん外の名前（関数・変数）は変えない（ほかのファイルから呼ぶため）
    return transformSync(code, { loader: 'js', minify: true, target: 'es2017', legalComments: 'none', charset: 'utf8' }).code;
  } catch (e) {
    throw new Error(file + ' を小さくできませんでした: ' + e.message);
  }
};
const minCss = (code) => transformSync(code, { loader: 'css', minify: true, target: ['chrome90', 'safari14', 'firefox90'], charset: 'utf8' }).code;

// ---- 使う時だけ読むところ（@lazy-begin 名前 async:関数 noop:関数 … ／ @lazy-end 名前）
const lazySrc = {};
function cutLazy(code, file) {
  const re = /^\/\/ @lazy-begin (\w+)([^\n]*)\n([\s\S]*?)^\/\/ @lazy-end \1\n/gm;
  return code.replace(re, (all, name, spec, body) => {
    const stubs = spec.trim().split(/\s+/).filter(Boolean).map((s) => {
      const [kind, fn] = s.split(':');
      if (!/^\w+$/.test(fn || '')) throw new Error(file + ' の @lazy-begin ' + name + ' の書き方が正しくありません: ' + s);
      // v0.175.0：画面（VIEWS.名前）。読み込むまでは「読み込んでいます」を出し、読めたら描き直す
      if (kind === 'view') {
        return 'VIEWS.' + fn + ' = function () { var me = VIEWS.' + fn + '; lazyLoad(' + JSON.stringify(name) + ').then(function () {' +
          ' if (VIEWS.' + fn + ' === me) throw new Error("lazy"); if (S.view === ' + JSON.stringify(fn) + ') softRender(); }).catch(function () {' +
          " toast('部品を読み込めませんでした。電波を確かめて、もう一度開いてください。', true); });" +
          " return '<p class=\"empty\">読み込んでいます…</p>'; };";
      }
      if (kind === 'noop') return 'function ' + fn + '() {}';
      if (kind === 'async') {
        return 'function ' + fn + '() { var a = arguments, me = ' + fn + '; lazyLoad(' + JSON.stringify(name) + ').then(function () {' +
          ' if (' + fn + ' === me) throw new Error("lazy"); return ' + fn + '.apply(null, a); }).catch(function () {' +
          " toast('部品を読み込めませんでした。電波を確かめて、もう一度押してください。', true); }); }";
      }
      throw new Error(file + ' の @lazy-begin ' + name + ' に、知らない種類があります: ' + kind);
    });
    lazySrc[name] = "'use strict';\n" + body;
    return '// （' + name + ' は、使う時に読む）\n' + stubs.join('\n') + '\n';
  });
}

// ---- CSS
const cssRaw = read('AdminCss.html').replace(/^\s*<style>/, '').replace(/<\/style>\s*$/, '');
const cssHref = emit('app', 'css', minCss(cssRaw));

// ---- JS（部品ごとの <script> を、それぞれ1つのファイルに。'use strict' がファイルごとに効くように、つなげない）
const PARTS = ['AdminCore', 'AdminViews', 'AdminMobile', 'AdminModals', 'AdminActions'];
const jsFiles = {};
for (const part of PARTS) {
  const html = read(part + '.html');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (!blocks.length) throw new Error(part + '.html に <script> がありません');
  jsFiles[part] = blocks.map((code, i) => emit(part.replace('Admin', '').toLowerCase() + (i ? '-' + (i + 1) : ''), 'js', minJs(cutLazy(code, part), part)));
}
const lazyFiles = {};
for (const name of Object.keys(lazySrc)) lazyFiles[name] = emit('lazy-' + name, 'js', minJs(lazySrc[name], 'lazy ' + name));

// ---- 手で書いた部品（cloudflare/static の cf-shim.js・cf-shell.js）
const staticDir = path.join(cfDir, 'static');
const shim = emit('cf-shim', 'js', minJs("window.LAZY_SRC = " + JSON.stringify(lazyFiles) + ";\nwindow.CF_BUILD_VERSION = " + JSON.stringify(APP_VERSION) + ";\n" +
  readFileSync(path.join(staticDir, 'cf-shim.js'), 'utf8'), 'cf-shim.js'));
const shell = emit('cf-shell', 'js', minJs(readFileSync(path.join(staticDir, 'cf-shell.js'), 'utf8'), 'cf-shell.js'));

// ---- Admin.html → index.html
let page = read('Admin.html');
// 埋め込み元の確かめ（GAS 版だけのもの。Cloudflare 版は、ほかのサイトに埋め込ませない設定を _headers で入れる）
page = page.replace(/<script>\s*\/\/ v0\.141\.0：埋め込んでよいのは[\s\S]*?<\/script>\n?/, '');
// ほかのインラインの <script> も、別のファイルにする（Content-Security-Policy で、インラインを禁止するため）
let inlineN = 0;
page = page.replace(/<script>([\s\S]*?)<\/script>/g, (all, code) => '<script src="' + emit('inline' + (++inlineN), 'js', minJs(code, 'Admin.html')) + '"></script>');
const TEMPLATE = { appVersion: APP_VERSION, appName: APP_NAME, rememberDays: REMEMBER_DAYS, company: '', logo: '', siteOrigin: '' };
page = page.replace(/<\?= (\w+) \?>/g, (all, k) => {
  if (!(k in TEMPLATE)) throw new Error('Admin.html のテンプレートに、知らない値があります: ' + k);
  return TEMPLATE[k];
});
page = page.replace("<?!= include_('AdminCss') ?>", '<link rel="stylesheet" href="' + cssHref + '">');
for (const part of PARTS) {
  const tag = "<?!= include_('" + part + "') ?>";
  if (!page.includes(tag)) throw new Error('Admin.html に ' + tag + ' がありません');
  page = page.replace(tag, (part === 'AdminCore' ? '<script src="' + shim + '"></script>\n<script src="' + shell + '"></script>\n' : '') +
    jsFiles[part].map((f) => '<script src="' + f + '"></script>').join('\n'));
}
if (/<\?/.test(page)) throw new Error('Admin.html に、置き換えていないテンプレートが残っています');
page = page.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
  '<meta name="robots" content="noindex, nofollow">\n<title>' + APP_NAME + '</title>\n<link rel="icon" href="favicon.svg" type="image/svg+xml">\n' +
  // v0.171.0：アプリとして入れる（ホーム画面・デスクトップ）
  '<link rel="manifest" href="/manifest.webmanifest">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n' +
  '<meta name="apple-mobile-web-app-capable" content="yes">\n<meta name="mobile-web-app-capable" content="yes">\n<meta name="apple-mobile-web-app-status-bar-style" content="default">\n<meta name="apple-mobile-web-app-title" content="PC管理">\n' +
  Object.values(lazyFiles).map((f) => '<link rel="prefetch" href="' + f + '" as="script">').join('\n'));
page = page.replace(/<meta name="file-version"[^>]*>\n/, '<meta name="file-version" content="@file-version ' + APP_VERSION + '">\n');
writeFileSync(path.join(out, 'index.html'), page);

// ---- そのまま置くもの（_headers・favicon など）
for (const f of readdirSync(staticDir)) {
  if (/^cf-(shim|shell)\.js$/.test(f)) continue;
  copyFileSync(path.join(staticDir, f), path.join(out, f));
}
if (!existsSync(path.join(out, '_headers'))) throw new Error('cloudflare/static/_headers がありません');

const size = (f) => readFileSync(path.join(out, f)).length;
const files = ['index.html', cssHref, shim, shell].concat(...Object.values(jsFiles));
const total = files.reduce((n, f) => n + size(f), 0);
console.log('cloudflare/dist を作りました（v' + APP_VERSION + '）。最初に読むもの ' + Math.round(total / 1024) + 'KB' +
  (Object.keys(lazyFiles).length ? '、使う時に読むもの ' + Object.keys(lazyFiles).map((n) => n + ' ' + Math.round(size(lazyFiles[n]) / 1024) + 'KB').join('・') : ''));
