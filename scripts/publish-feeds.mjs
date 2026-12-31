// Static publisher: regenerate every saved route as feed files in dist/.
// Used by the GitHub Pages workflow so Folo can subscribe to a stable public
// URL even when the generator server itself is not publicly reachable.
// Env: PUBLIC_BASE_URL=https://<user>.github.io/<repo>
import fs from 'node:fs';
import path from 'node:path';
import { extractFromUrl } from '../src/extract.mjs';
import { toRss, toAtom, toJsonFeed, toOpml, esc } from '../src/feed.mjs';

const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
const routes = JSON.parse(fs.readFileSync('data/routes.json', 'utf8'));
fs.mkdirSync('dist/feed', { recursive: true });

const ok = [];
for (const route of routes) {
  try {
    let feed;
    try {
      feed = await extractFromUrl(route.sourceUrl, { selectors: route.selectors, limit: route.limit });
    } catch (err) {
      // Some source sites block datacenter IPs (GitHub runners get 403).
      // Fall back to the last snapshot committed from a machine that can
      // reach the source (scripts/make-snapshots.mjs).
      const snapPath = `data/snapshots/${route.id}.json`;
      if (!fs.existsSync(snapPath)) throw err;
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      feed = snap.feed;
      console.log(`${route.id}: live fetch failed (${err.message}), using snapshot from ${snap.generatedAt}`);
    }
    if (route.title) feed.title = route.title;
    const self = `${base}/feed/${route.id}.xml`;
    fs.writeFileSync(`dist/feed/${route.id}.xml`, toRss(feed, self));
    fs.writeFileSync(`dist/feed/${route.id}.atom`, toAtom(feed, `${base}/feed/${route.id}.atom`));
    fs.writeFileSync(`dist/feed/${route.id}.json`, toJsonFeed(feed, `${base}/feed/${route.id}.json`));
    ok.push(route);
    console.log(`${route.id}: ${feed.items.length} items`);
  } catch (err) {
    console.error(`${route.id}: FAILED ${err.message}`);
  }
}
fs.writeFileSync('dist/opml.xml', toOpml(ok, base));
fs.writeFileSync('dist/index.html', `<!doctype html><meta charset="utf-8"><title>Folo 自定义路由</title>
<h1>Folo 自定义路由</h1><ul>${ok.map((r) =>
  `<li><a href="feed/${r.id}.xml">${esc(r.title)}</a> — 源站 ${esc(r.sourceUrl)}</li>`).join('')}</ul>
<p>更新于 ${new Date().toISOString()}</p>`);
console.log(`published ${ok.length}/${routes.length} routes`);
if (!ok.length && routes.length) process.exit(1);
