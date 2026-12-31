// Page fetching (with SSRF guard) + list extraction for sites without a feed.
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import * as cheerio from 'cheerio';

const MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6.startsWith('fe80:') || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('::ffff:127.') || v6.startsWith('::ffff:10.') || v6.startsWith('::ffff:192.168.');
}

export async function assertPublicUrl(raw, { allowPrivate = false } = {}) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只支持 http/https 地址');
  const host = url.hostname.toLowerCase();
  if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new Error('不允许抓取内网地址');
    }
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw new Error('不允许抓取内网地址');
    } else {
      const records = await lookup(host, { all: true }).catch(() => []);
      if (!records.length) throw new Error(`无法解析域名 ${host}`);
      if (records.some((r) => isPrivateIp(r.address))) throw new Error('不允许抓取解析到内网的域名');
    }
  }
  return url;
}

export async function fetchPage(rawUrl, { allowPrivate = false } = {}) {
  let url = await assertPublicUrl(rawUrl, { allowPrivate });
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        // Browser-like UA: many sites 403 unknown bot UAs (and datacenter IPs
        // with them); RSSHub does the same for its routes.
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml;q=0.9,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`源站重定向缺少 Location（HTTP ${res.status}）`);
      url = await assertPublicUrl(new URL(loc, url).href, { allowPrivate });
      continue;
    }
    if (!res.ok) throw new Error(`源站返回 HTTP ${res.status}，可能有反爬或需要登录`);
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('页面过大（超过 3MB），请换更具体的列表页地址');
    const text = buf.toString('utf8');
    const isFeed = /rss|atom|xml/.test(type) || /^\s*<\?xml[\s\S]{0,200}<(rss|feed)[\s>]/.test(text);
    return { url: url.href, html: text, contentType: type, isFeed };
  }
  throw new Error('重定向次数过多');
}

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const GENERIC_TITLES = new Set(['home', '首页', 'more', '更多', 'read more', '阅读全文', '详情', '查看详情', 'login', '登录', 'sign up', '注册', 'next', '下一页', 'prev', '上一页', 'about', '关于我们', 'contact', '联系我们']);
const SKIP_PATH = /\/(login|signin|signup|register|logout|cart|checkout|privacy|terms|about|contact|tag|tags|category|categories|author|page\/\d+)(\/|$|\?)/i;

function abs(href, base) {
  try {
    const u = new URL(href, base);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    u.hash = '';
    return u.href;
  } catch { return null; }
}

function parseDateText(text) {
  if (!text) return null;
  const t = clean(text);
  const m = t.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2}))?/);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function imgOf($, el, base) {
  const img = $(el).find('img').first();
  if (!img.length) return null;
  const src = img.attr('src') || img.attr('data-src') || img.attr('data-original') ||
    (img.attr('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0];
  return src ? abs(src, base) : null;
}

function cardContext($, anchor) {
  // Climb a few levels to find date/image/summary, but stop before a container
  // that holds many links (that would be the whole list, not one card).
  let el = anchor;
  for (let i = 0; i < 5; i++) {
    const parent = $(el).parent();
    if (!parent.length || parent.is('body,html')) break;
    if (parent.find('a[href]').length > 6) break;
    el = parent;
    if ($(el).find('time,img,p').length) break;
  }
  return el;
}

function enrich($, item, contextEl, base) {
  if (!item.image) item.image = imgOf($, contextEl, base);
  if (!item.pubDate) {
    const time = $(contextEl).find('time[datetime]').first().attr('datetime');
    item.pubDate = parseDateText(time) || parseDateText($(contextEl).find('time,.date,.time,[class*="date"],[class*="time"]').first().text());
  }
  if (!item.description) {
    const p = $(contextEl).find('p').map((_, e) => clean($(e).text())).get()
      .filter((t) => t.length >= 12 && t !== item.title).sort((a, b) => b.length - a.length)[0];
    if (p) item.description = p.slice(0, 500);
  }
  return item;
}

function finalize(items, limit) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    it.title = clean(it.title);
    if (!it.link || !it.title || it.title.length < 4 || it.title.length > 220) continue;
    if (GENERIC_TITLES.has(it.title.toLowerCase())) continue;
    if (/^\d+\s*(minutes?|hours?|days?)\s+ago$/i.test(it.title) || /^\d+\s*(分钟|小时|天)前$/.test(it.title)) continue;
    if (/^\d+\s*(comments?|条评论|评论)$/i.test(it.title)) continue;
    if (!/\s/.test(it.title) && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(it.title)) continue; // bare domain text
    if (SKIP_PATH.test(new URL(it.link).pathname)) continue;
    if (seen.has(it.link)) continue;
    seen.add(it.link);
    for (const k of ['pubDate', 'image', 'description', 'author']) if (!it[k]) delete it[k];
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

function fromJsonLd($, base) {
  const items = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    let data;
    try { data = JSON.parse($(el).text()); } catch { return; }
    const nodes = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      nodes.push(n);
      Object.values(n).forEach(walk);
    };
    walk(data);
    for (const n of nodes) {
      const type = String(n['@type'] || '');
      if (/Article|BlogPosting|NewsArticle|Product|VideoObject|Event|CreativeWork|ImageGallery|Photograph/.test(type) && (n.headline || n.name) && (n.url || n['@id'])) {
        items.push({
          title: n.headline || n.name,
          link: abs(n.url || n['@id'], base),
          description: clean(n.description || '').slice(0, 500) || undefined,
          pubDate: parseDateText(n.datePublished || n.uploadDate || n.startDate) || undefined,
          image: abs(typeof n.image === 'string' ? n.image : n.image?.url || n.thumbnailUrl, base) || undefined,
          author: clean(typeof n.author === 'string' ? n.author : n.author?.name || '') || undefined,
        });
      }
    }
  });
  return items;
}

export function parseHtml(html, baseUrl, { selectors = {}, limit = 30 } = {}) {
  const $ = cheerio.load(html);
  const discoveredFeeds = [];
  $('link[rel~="alternate"]').each((_, el) => {
    const type = ($(el).attr('type') || '').toLowerCase();
    const href = $(el).attr('href');
    if (href && /rss|atom|json/.test(type)) {
      const u = abs(href, baseUrl);
      if (u) discoveredFeeds.push({ url: u, title: $(el).attr('title') || type });
    }
  });

  const siteName = clean($('meta[property="og:site_name"]').attr('content') || '');
  const pageTitle = clean($('title').first().text() || $('h1').first().text() || new URL(baseUrl).hostname);
  const title = siteName && !pageTitle.includes(siteName) ? `${pageTitle} · ${siteName}` : pageTitle;
  const description = clean($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '');
  const image = abs($('meta[property="og:image"]').attr('content') || '', baseUrl) || undefined;

  let items = [];
  let strategy = 'none';

  if (selectors.item) {
    strategy = 'custom-selector';
    $(selectors.item).each((_, el) => {
      const linkEl = selectors.link ? $(el).find(selectors.link).first() : $(el).find('a[href]').first();
      const href = linkEl.attr('href') || $(el).attr('href');
      const titleEl = selectors.title ? $(el).find(selectors.title).first() : linkEl;
      const item = {
        title: clean(titleEl.text()) || clean(linkEl.attr('title') || ''),
        link: href ? abs(href, baseUrl) : null,
        description: selectors.description ? clean($(el).find(selectors.description).first().text()).slice(0, 500) || undefined : undefined,
        pubDate: selectors.date ? parseDateText($(el).find(selectors.date).first().attr('datetime') || $(el).find(selectors.date).first().text()) || undefined : undefined,
        image: selectors.image ? abs($(el).find(selectors.image).first().attr('src') || $(el).find(selectors.image).first().attr('data-src'), baseUrl) || undefined : undefined,
      };
      items.push(enrich($, item, el, baseUrl));
    });
  }

  if (items.length < 3) {
    const ld = fromJsonLd($, baseUrl);
    if (ld.length >= 3) { items = ld; strategy = 'json-ld'; }
  }

  if (items.length < 3) {
    const found = [];
    // Article cards and heading links are the strongest generic signal.
    $('article, [class*="article"], [class*="post-item"], [class*="news-item"], [class*="card"]').each((_, el) => {
      const a = $(el).find('h1 a[href],h2 a[href],h3 a[href],h4 a[href],a[href] h1,a[href] h2,a[href] h3').first();
      const anchor = a.is('a') ? a : a.closest('a');
      if (!anchor.length) return;
      found.push(enrich($, { title: clean(a.text()), link: abs(anchor.attr('href'), baseUrl) }, el, baseUrl));
    });
    $('h1 a[href],h2 a[href],h3 a[href],h4 a[href]').each((_, el) => {
      if ($(el).closest('nav,header,footer,aside').length) return;
      found.push(enrich($, { title: clean($(el).text()), link: abs($(el).attr('href'), baseUrl) }, cardContext($, el), baseUrl));
    });
    $('a[href] > h1, a[href] > h2, a[href] > h3, a[href] > h4').each((_, el) => {
      if ($(el).closest('nav,header,footer,aside').length) return;
      const anchor = $(el).closest('a');
      found.push(enrich($, { title: clean($(el).text()), link: abs(anchor.attr('href'), baseUrl) }, cardContext($, anchor), baseUrl));
    });
    const cleaned = finalize(found, limit);
    if (cleaned.length >= 3) { items = cleaned; strategy = 'heading-links'; }
  }

  if (items.length < 3) {
    // Fallback: score every content link (skipping nav/header/footer) and keep
    // the most article-like ones, restored to page order afterwards.
    const found = [];
    $('a[href]').each((idx, el) => {
      if ($(el).closest('nav,header,footer,aside,[role="navigation"]').length) return;
      const text = clean($(el).text());
      if (text.length < 10 || text.length > 180) return;
      const link = abs($(el).attr('href'), baseUrl);
      if (!link || link === baseUrl) return;
      const item = enrich($, { title: text, link }, cardContext($, el), baseUrl);
      let score = Math.min(text.length, 60) / 10;
      if ($(el).closest('article,main,section,li,tr').length) score += 3;
      if (item.pubDate) score += 2;
      if (item.image) score += 1;
      const path = new URL(link).pathname;
      if (path.split('/').filter(Boolean).length >= 2) score += 2;
      found.push({ item, score, idx });
    });
    const picked = found.sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, limit * 2).sort((a, b) => a.idx - b.idx).map((f) => f.item);
    const cleaned = finalize(picked, limit);
    if (cleaned.length > items.length) { items = cleaned; strategy = 'list-links'; }
  }

  items = finalize(items, limit).filter((it) => it.link !== baseUrl);
  return { title, description, link: baseUrl, image, items, discoveredFeeds, strategy };
}

// JSON list APIs (JS-rendered sites whose data comes from an items[] API).
// Maps common field names; ranking-style payloads keep their order, so no
// pubDate is emitted (readers would re-sort by date and destroy the ranking) —
// the publish time goes into the description instead.
export function parseJsonItems(data, baseUrl, { limit = 30 } = {}) {
  const list = Array.isArray(data) ? data
    : [data?.items, data?.data, data?.results, data?.posts].find(Array.isArray);
  if (!list?.length) return null;
  const items = [];
  list.forEach((n, i) => {
    if (!n || typeof n !== 'object') return;
    const link = abs(n.canonicalUrl || n.url || n.link || n.href || n.permalink, baseUrl);
    if (!link) return;
    const author = clean(n.cosplayerDisplayName || n.author?.name || n.authorName || n.username || '');
    const handle = clean(n.cosplayerUsername || n.username || n.handle || '');
    let title = clean(n.title || n.name || n.headline || n.text || '');
    if (!title && author) title = handle && !author.includes(handle) ? `${author} (@${handle})` : author;
    if (!title) return;
    if (n.likeCount != null) title = `#${i + 1} ${title}`;
    const media = Array.isArray(n.media) ? n.media[0] : null;
    const image = abs(n.image?.url || n.image || n.thumbnailUrl || n.cover ||
      media?.thumbnailUrl || (media?.mediaType === 'image' ? media?.sourceUrl : null), baseUrl) || undefined;
    const bits = [];
    if (n.likeCount != null) bits.push(`❤️ ${n.likeCount}`);
    if (n.repostCount != null) bits.push(`🔁 ${n.repostCount}`);
    if (n.bookmarkCount != null) bits.push(`🔖 ${n.bookmarkCount}`);
    if (Array.isArray(n.mediaTypes) && n.mediaTypes.length) bits.push(n.mediaTypes.join('/'));
    const published = n.providerPublishedAt || n.publishedAt || n.datePublished || n.createdAt;
    if (published) bits.push(`发布于 ${String(published).replace('T', ' ').slice(0, 16)} UTC`);
    items.push({
      title: title.slice(0, 220),
      link,
      description: clean(n.description || n.summary || '') || bits.join(' · ') || undefined,
      image,
      author: author || undefined,
    });
  });
  if (!items.length) return null;
  return {
    title: new URL(baseUrl).hostname, description: '', link: baseUrl,
    items: finalize(items, limit), discoveredFeeds: [], strategy: 'json-api',
  };
}

export async function extractFromUrl(url, { selectors = {}, limit = 30, allowPrivate = false } = {}) {
  const page = await fetchPage(url, { allowPrivate });
  if (page.isFeed) {
    return {
      title: new URL(page.url).hostname, description: '', link: page.url, items: [],
      discoveredFeeds: [{ url: page.url, title: '该地址本身就是 feed' }], strategy: 'already-feed',
    };
  }
  if (/json/.test(page.contentType) || /^\s*[[{]/.test(page.html)) {
    try {
      const feed = parseJsonItems(JSON.parse(page.html), page.url, { limit });
      if (feed) return feed;
    } catch { /* not JSON after all; fall through to HTML */ }
  }
  return parseHtml(page.html, page.url, { selectors, limit });
}

// Standalone RSSHub private-route module (USER_ROUTES_PATH) for all saved routes.
export function generateRssHubModule(routes) {
  const config = routes.map((r) => ({
    id: r.id, sourceUrl: r.sourceUrl, title: r.title, selectors: r.selectors || {}, limit: r.limit || 30,
  }));
  return `// Generated by folo-route-server. Do not edit by hand; regenerate from the generator UI.
// Mount this directory in RSSHub and set USER_ROUTES_PATH to it, then restart RSSHub.
import * as cheerio from 'cheerio';

const CONFIG = ${JSON.stringify(config, null, 2)};

const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();

async function handlerFor(cfg) {
  const res = await fetch(cfg.sourceUrl, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; RSSHub; +https://github.com/DIYgod/RSSHub)' },
  });
  if (!res.ok) throw new Error('Source returned HTTP ' + res.status);
  const html = await res.text();
  const $ = cheerio.load(html);
  const base = cfg.sourceUrl;
  const abs = (href) => { try { return new URL(href, base).href; } catch { return null; } };
  const raw = [];
  if (cfg.selectors && cfg.selectors.item) {
    $(cfg.selectors.item).each((_, el) => {
      const a = cfg.selectors.link ? $(el).find(cfg.selectors.link).first() : $(el).find('a[href]').first();
      const t = cfg.selectors.title ? $(el).find(cfg.selectors.title).first() : a;
      raw.push({ title: clean(t.text()), link: abs(a.attr('href') || ''), description: clean($(el).find('p').first().text()) });
    });
  } else {
    $('h1 a[href],h2 a[href],h3 a[href],h4 a[href]').each((_, el) => {
      raw.push({ title: clean($(el).text()), link: abs($(el).attr('href') || '') });
    });
    $('a[href] > h1, a[href] > h2, a[href] > h3, a[href] > h4').each((_, el) => {
      raw.push({ title: clean($(el).text()), link: abs($(el).closest('a').attr('href') || '') });
    });
  }
  const seen = new Set();
  const item = [];
  for (const it of raw) {
    if (!it.link || !it.title || it.title.length < 4 || seen.has(it.link)) continue;
    seen.add(it.link);
    item.push(it);
    if (item.length >= (cfg.limit || 30)) break;
  }
  return { title: cfg.title, link: cfg.sourceUrl, item };
}

export const namespace = { name: 'Custom (Folo Route Server)', url: 'example.com' };

export const routes = CONFIG.map((cfg) => ({
  path: '/' + cfg.id,
  name: cfg.title,
  maintainers: [],
  example: '/custom/' + cfg.id,
  handler: () => handlerFor(cfg),
}));
`;
}
