// Folo Route Server — generate subscribable routes for websites Folo/RSSHub
// do not support yet. Paste a list-page URL, get a feed URL for Folo, plus an
// RSSHub private-route module (routes-user/custom.mjs) for a self-hosted RSSHub.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractFromUrl, generateRssHubModule } from './extract.mjs';
import { toRss, toAtom, toJsonFeed, toOpml } from './feed.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function slugFor(sourceUrl, selectors = {}) {
  const u = new URL(sourceUrl);
  const host = u.hostname.replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-');
  const seg = u.pathname.split('/').filter(Boolean).slice(0, 2).join('-').replace(/[^a-z0-9]+/gi, '-');
  const hash = crypto.createHash('sha1').update(sourceUrl + JSON.stringify(selectors)).digest('hex').slice(0, 6);
  return [host, seg, hash].filter(Boolean).join('-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 80);
}

export function createApp(opts = {}) {
  const cfg = {
    port: Number(opts.port ?? process.env.PORT ?? 1210),
    host: opts.host ?? process.env.HOST ?? '0.0.0.0',
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT, 'data'),
    routesUserDir: opts.routesUserDir ?? process.env.ROUTES_USER_DIR ?? path.join(ROOT, 'routes-user'),
    publicBaseUrl: (opts.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, ''),
    adminToken: opts.adminToken ?? process.env.ADMIN_TOKEN ?? '',
    accessKey: opts.accessKey ?? process.env.ACCESS_KEY ?? '',
    cacheTtlMs: Number(opts.cacheTtlMs ?? (process.env.CACHE_TTL_SECONDS || 600) * 1000),
    allowPrivate: opts.allowPrivate ?? process.env.ALLOW_PRIVATE_FETCH === '1',
    foloOwnerId: opts.foloOwnerId ?? process.env.FOLO_OWNER_ID ?? '',
  };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const storeFile = path.join(cfg.dataDir, 'routes.json');
  let routes = [];
  try { routes = JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch { routes = []; }
  const cache = new Map(); // id -> {at, feed}
  const rate = new Map(); // ip -> [timestamps]

  function persist() {
    const tmp = `${storeFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(routes, null, 2));
    fs.renameSync(tmp, storeFile);
    if (cfg.routesUserDir) {
      fs.mkdirSync(cfg.routesUserDir, { recursive: true });
      fs.writeFileSync(path.join(cfg.routesUserDir, 'custom.mjs'), generateRssHubModule(routes));
    }
  }
  if (routes.length) persist();

  const baseUrl = (req) => cfg.publicBaseUrl ||
    `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const publicRoute = (req, r) => ({
    ...r,
    feedUrl: `${baseUrl(req)}/feed/${r.id}.xml`,
    atomUrl: `${baseUrl(req)}/feed/${r.id}.atom`,
    jsonUrl: `${baseUrl(req)}/feed/${r.id}.json`,
    rsshubPath: `/custom/${r.id}`,
    rsshubUrl: `rsshub://custom/${r.id}`,
  });

  function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    res.writeHead(status, {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extra,
    });
    res.end(body);
  }
  const sendJson = (res, status, obj, extra) => send(res, status, JSON.stringify(obj, null, 2), 'application/json; charset=utf-8', extra);

  function isAdmin(req) {
    if (!cfg.adminToken) return true;
    const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-admin-token'] || '';
    return given.length === cfg.adminToken.length &&
      crypto.timingSafeEqual(Buffer.from(given), Buffer.from(cfg.adminToken));
  }
  function feedAllowed(req, url, routePath) {
    if (!cfg.accessKey) return true;
    if (url.searchParams.get('key') === cfg.accessKey) return true;
    const code = crypto.createHash('md5').update(routePath + cfg.accessKey).digest('hex');
    return url.searchParams.get('code') === code;
  }
  function rateLimited(req) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const hits = (rate.get(ip) || []).filter((t) => now - t < 60_000);
    hits.push(now);
    rate.set(ip, hits);
    return hits.length > 30;
  }
  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw new Error('请求体过大');
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  }
  function cleanSelectors(s = {}) {
    const out = {};
    for (const k of ['item', 'title', 'link', 'date', 'image', 'description']) {
      if (typeof s[k] === 'string' && s[k].trim()) out[k] = s[k].trim().slice(0, 300);
    }
    return out;
  }

  async function getFeed(route, { force = false } = {}) {
    const hit = cache.get(route.id);
    if (!force && hit && Date.now() - hit.at < cfg.cacheTtlMs) return hit.feed;
    try {
      const feed = await extractFromUrl(route.sourceUrl, {
        selectors: route.selectors, limit: route.limit, allowPrivate: cfg.allowPrivate,
      });
      if (route.title) feed.title = route.title;
      cache.set(route.id, { at: Date.now(), feed });
      return feed;
    } catch (err) {
      if (hit) return hit.feed; // stale-if-error: keep Folo fed during source hiccups
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (p === '/' && req.method === 'GET') {
        return send(res, 200, fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
      }
      if (p === '/healthz') return sendJson(res, 200, { ok: true, routes: routes.length });
      // RSSHub-instance compatibility probe used by Folo when registering an instance.
      if (p === '/api/follow/config') {
        return sendJson(res, 200, {
          ownerUserId: cfg.foloOwnerId,
          description: 'Folo Route Server — custom routes for unsupported websites',
          price: 0, userLimit: 0,
          cacheTime: Math.round(cfg.cacheTtlMs / 1000),
          gitHash: '',
        });
      }
      if (p === '/api/routes' && req.method === 'GET') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        return sendJson(res, 200, { routes: routes.map((r) => publicRoute(req, r)), adminRequired: Boolean(cfg.adminToken) });
      }
      if (p === '/api/preview' && req.method === 'POST') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        if (rateLimited(req)) return sendJson(res, 429, { error: '请求太频繁，请稍后再试' });
        const body = await readJson(req);
        const feed = await extractFromUrl(body.url, {
          selectors: cleanSelectors(body.selectors),
          limit: Math.min(100, Math.max(1, Number(body.limit) || 30)),
          allowPrivate: cfg.allowPrivate,
        });
        return sendJson(res, 200, feed);
      }
      if (p === '/api/routes' && req.method === 'POST') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        if (rateLimited(req)) return sendJson(res, 429, { error: '请求太频繁，请稍后再试' });
        const body = await readJson(req);
        const selectors = cleanSelectors(body.selectors);
        const limit = Math.min(100, Math.max(1, Number(body.limit) || 30));
        const feed = await extractFromUrl(body.url, { selectors, limit, allowPrivate: cfg.allowPrivate });
        if (!feed.items.length && !body.force) {
          return sendJson(res, 422, {
            error: feed.discoveredFeeds.length
              ? '这个网站本身已经有 feed，Folo 可直接订阅；如仍要生成路由请勾选强制。'
              : '没能从这个页面抽到列表。可能是 JS 渲染、需要登录或反爬；可以展开高级选项填 CSS 选择器再试。',
            discoveredFeeds: feed.discoveredFeeds,
            strategy: feed.strategy,
          });
        }
        const id = slugFor(body.url, selectors);
        const existing = routes.findIndex((r) => r.id === id);
        const route = {
          id,
          sourceUrl: body.url,
          title: (body.title || feed.title || id).slice(0, 120),
          description: feed.description || '',
          selectors, limit,
          strategy: feed.strategy,
          discoveredFeeds: feed.discoveredFeeds,
          itemCount: feed.items.length,
          createdAt: existing >= 0 ? routes[existing].createdAt : new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (existing >= 0) routes[existing] = route; else routes.push(route);
        cache.set(id, { at: Date.now(), feed: { ...feed, title: route.title } });
        persist();
        return sendJson(res, existing >= 0 ? 200 : 201, {
          route: publicRoute(req, route),
          preview: feed.items.slice(0, 10),
          discoveredFeeds: feed.discoveredFeeds,
        });
      }
      const routeMatch = p.match(/^\/api\/routes\/([\w-]+)$/);
      if (routeMatch && req.method === 'DELETE') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        const before = routes.length;
        routes = routes.filter((r) => r.id !== routeMatch[1]);
        if (routes.length === before) return sendJson(res, 404, { error: '路由不存在' });
        cache.delete(routeMatch[1]);
        persist();
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/api/export/rsshub/custom.mjs') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        return send(res, 200, generateRssHubModule(routes), 'text/javascript; charset=utf-8',
          { 'content-disposition': 'attachment; filename="custom.mjs"' });
      }
      if (p === '/opml.xml') {
        if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员令牌（ADMIN_TOKEN）' });
        return send(res, 200, toOpml(routes, baseUrl(req)), 'text/x-opml; charset=utf-8');
      }
      const feedMatch = p.match(/^\/(?:feed|custom)\/([\w-]+?)(?:\.(xml|atom|json))?$/);
      if (feedMatch && req.method === 'GET') {
        const route = routes.find((r) => r.id === feedMatch[1]);
        if (!route) return sendJson(res, 404, { error: '路由不存在，先在首页生成它' });
        if (!feedAllowed(req, url, `/custom/${route.id}`)) return sendJson(res, 403, { error: '需要访问密钥（?key= 或 ?code=）' });
        const format = url.searchParams.get('format') ||
          (feedMatch[2] === 'atom' ? 'atom' : feedMatch[2] === 'json' ? 'json' : 'rss');
        const feed = await getFeed(route);
        const self = `${baseUrl(req)}/feed/${route.id}.${format === 'atom' ? 'atom' : format === 'json' ? 'json' : 'xml'}`;
        const headers = { 'access-control-allow-origin': '*', 'cache-control': `public, max-age=${Math.round(cfg.cacheTtlMs / 1000)}` };
        if (format === 'atom') return send(res, 200, toAtom(feed, self), 'application/atom+xml; charset=utf-8', headers);
        if (format === 'json') return send(res, 200, toJsonFeed(feed, self), 'application/feed+json; charset=utf-8', headers);
        return send(res, 200, toRss(feed, self), 'application/rss+xml; charset=utf-8', headers);
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || String(err) });
    }
  });

  return { server, cfg, getRoutes: () => routes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, cfg } = createApp();
  server.listen(cfg.port, cfg.host, () => {
    console.log(`Folo Route Server listening on http://${cfg.host}:${cfg.port}`);
    if (!cfg.adminToken) console.warn('WARNING: ADMIN_TOKEN is not set — anyone who can reach this server can create routes. Set it before exposing publicly.');
  });
}
