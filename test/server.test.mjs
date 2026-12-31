import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHtml, assertPublicUrl } from '../src/extract.mjs';
import { createApp, slugFor } from '../src/server.mjs';

const FIXTURE = `<!doctype html><html><head><title>示例新闻</title>
<meta property="og:site_name" content="示例站"></head><body><main>
<article><h2><a href="/news/1">第一条重要新闻标题</a></h2><time datetime="2026-12-30T08:00:00Z">12月30日</time><p>第一条的摘要内容，足够长可以被抽取出来。</p><img src="/img/1.jpg"></article>
<article><h2><a href="/news/2">第二条重要新闻标题</a></h2><time datetime="2026-12-29T08:00:00Z">12月29日</time><p>第二条的摘要内容，同样足够长。</p></article>
<article><h2><a href="/news/3">第三条重要新闻标题</a></h2><p>第三条没有日期。</p></article>
</main></body></html>`;

test('parseHtml extracts heading-link cards with date/image/description', () => {
  const feed = parseHtml(FIXTURE, 'https://example.com/news');
  assert.equal(feed.items.length, 3);
  assert.equal(feed.items[0].link, 'https://example.com/news/1');
  assert.equal(feed.items[0].pubDate, '2026-12-30T08:00:00.000Z');
  assert.equal(feed.items[0].image, 'https://example.com/img/1.jpg');
  assert.match(feed.items[0].description, /摘要/);
  assert.equal(feed.items[2].pubDate, undefined);
});

test('slugFor is stable and readable', () => {
  assert.match(slugFor('https://www.example.com/news/list'), /^example-com-news-list-[0-9a-f]{6}$/);
});

test('SSRF guard blocks private addresses', async () => {
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1:1210/'), /内网/);
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /内网/);
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), /http/);
});

let fixtureServer, appServer, base, fixtureBase;
before(async () => {
  fixtureServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(FIXTURE);
  });
  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  fixtureBase = `http://127.0.0.1:${fixtureServer.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folo-route-'));
  const app = createApp({
    port: 0, host: '127.0.0.1', dataDir: path.join(tmp, 'data'),
    routesUserDir: path.join(tmp, 'routes-user'),
    adminToken: 'test-token', allowPrivate: true,
  });
  appServer = app.server;
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${appServer.address().port}`;
});
after(() => { fixtureServer.close(); appServer.close(); });

test('end to end: create route, read RSS/Atom/JSON, export RSSHub module', async () => {
  const denied = await fetch(`${base}/api/routes`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `${fixtureBase}/news` }),
  });
  assert.equal(denied.status, 401);

  const created = await fetch(`${base}/api/routes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: JSON.stringify({ url: `${fixtureBase}/news` }),
  });
  assert.equal(created.status, 201);
  const { route, preview } = await created.json();
  assert.equal(preview.length, 3);
  assert.match(route.rsshubUrl, /^rsshub:\/\/custom\//);

  const rss = await (await fetch(route.feedUrl)).text();
  assert.match(rss, /<rss version="2\.0"/);
  assert.match(rss, /第一条重要新闻标题/);
  assert.match(rss, /<pubDate>Wed, 30 Dec 2026/);

  const atom = await (await fetch(route.atomUrl)).text();
  assert.match(atom, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);

  const json = await (await fetch(route.jsonUrl)).json();
  assert.equal(json.items.length, 3);

  const unauth = await fetch(`${base}/api/routes`);
  assert.equal(unauth.status, 401);
  const auth = { headers: { authorization: 'Bearer test-token' } };
  const mod = await (await fetch(`${base}/api/export/rsshub/custom.mjs`, auth)).text();
  assert.match(mod, /export const namespace/);
  assert.match(mod, new RegExp(route.id));

  const opml = await (await fetch(`${base}/opml.xml`, auth)).text();
  assert.match(opml, /xmlUrl=/);
});
