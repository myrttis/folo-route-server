// RSS 2.0 / Atom / JSON Feed / OPML rendering. No fake dates: unknown stays unknown.
export const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const cdata = (s) => `<![CDATA[${String(s ?? '').replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;

function itemHtml(it) {
  const parts = [];
  if (it.image) parts.push(`<p><img src="${esc(it.image)}" alt=""></p>`);
  if (it.description) parts.push(`<p>${esc(it.description)}</p>`);
  parts.push(`<p><a href="${esc(it.link)}">阅读原文</a></p>`);
  return parts.join('\n');
}

export function toRss(feed, selfUrl) {
  const items = feed.items.map((it) => `    <item>
      <title>${esc(it.title)}</title>
      <link>${esc(it.link)}</link>
      <guid isPermaLink="true">${esc(it.link)}</guid>
${it.pubDate ? `      <pubDate>${new Date(it.pubDate).toUTCString()}</pubDate>\n` : ''}${it.author ? `      <author>${esc(it.author)}</author>\n` : ''}      <description>${cdata(itemHtml(it))}</description>
${it.image ? `      <media:content url="${esc(it.image)}" medium="image"/>\n` : ''}    </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${esc(feed.title)}</title>
    <link>${esc(feed.link)}</link>
    <description>${esc(feed.description || feed.title)}</description>
    <atom:link href="${esc(selfUrl)}" rel="self" type="application/rss+xml"/>
    <generator>folo-route-server</generator>
${feed.image ? `    <image><url>${esc(feed.image)}</url><title>${esc(feed.title)}</title><link>${esc(feed.link)}</link></image>\n` : ''}${items}
  </channel>
</rss>
`;
}

export function toAtom(feed, selfUrl) {
  const updated = feed.items.find((i) => i.pubDate)?.pubDate || new Date().toISOString();
  const entries = feed.items.map((it) => `  <entry>
    <title>${esc(it.title)}</title>
    <link href="${esc(it.link)}"/>
    <id>${esc(it.link)}</id>
${it.pubDate ? `    <published>${it.pubDate}</published><updated>${it.pubDate}</updated>\n` : ''}${it.author ? `    <author><name>${esc(it.author)}</name></author>\n` : ''}    <summary type="html">${cdata(itemHtml(it))}</summary>
  </entry>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${esc(feed.title)}</title>
  <link href="${esc(feed.link)}"/>
  <link href="${esc(selfUrl)}" rel="self"/>
  <id>${esc(selfUrl)}</id>
  <updated>${updated}</updated>
${entries}
</feed>
`;
}

export function toJsonFeed(feed, selfUrl) {
  return JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: feed.title,
    home_page_url: feed.link,
    feed_url: selfUrl,
    description: feed.description || undefined,
    icon: feed.image || undefined,
    items: feed.items.map((it) => ({
      id: it.link,
      url: it.link,
      title: it.title,
      content_html: itemHtml(it),
      summary: it.description || undefined,
      image: it.image || undefined,
      date_published: it.pubDate || undefined,
      authors: it.author ? [{ name: it.author }] : undefined,
    })),
  }, null, 2);
}

export function toOpml(routes, baseUrl) {
  const outlines = routes.map((r) =>
    `    <outline text="${esc(r.title)}" title="${esc(r.title)}" type="rss" xmlUrl="${esc(`${baseUrl}/feed/${r.id}.xml`)}" htmlUrl="${esc(r.sourceUrl)}"/>`
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Folo Route Server</title></head>
  <body>
${outlines}
  </body>
</opml>
`;
}
