// Generate feed snapshots for every saved route into data/snapshots/<id>.json.
// Run this where the source sites are reachable (e.g. the generator server's
// own machine) and commit the result: the GitHub Pages publisher falls back
// to the snapshot when its runner is blocked by a source site (403 etc.).
import fs from 'node:fs';
import { extractFromUrl } from '../src/extract.mjs';

const routes = JSON.parse(fs.readFileSync('data/routes.json', 'utf8'));
fs.mkdirSync('data/snapshots', { recursive: true });
let failed = 0;
for (const route of routes) {
  try {
    const feed = await extractFromUrl(route.sourceUrl, { selectors: route.selectors, limit: route.limit });
    if (route.title) feed.title = route.title;
    fs.writeFileSync(`data/snapshots/${route.id}.json`,
      JSON.stringify({ generatedAt: new Date().toISOString(), feed }, null, 2));
    console.log(`${route.id}: snapshot ${feed.items.length} items`);
  } catch (err) {
    failed++;
    console.error(`${route.id}: FAILED ${err.message}`);
  }
}
if (failed) process.exit(1);
