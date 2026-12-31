# Folo 路由生成服务器

给 [Folo](https://github.com/RSSNext/Folo) / RSSHub 还不支持的网站生成订阅路由。

Folo 是阅读器，网站路由来自 RSSHub；没有现成路由的网站，用这个服务器生成：
粘贴网站的**列表页**地址（新闻列表、博客首页、更新日志、作品列表……），
它会自动抽取条目（标题 / 链接 / 日期 / 图片 / 摘要），生成一条可以粘进 Folo
订阅的 feed 链接，同时导出 RSSHub 私有路由文件，可挂到自建 RSSHub 上。

## 它会做什么

1. **先查网站自带 feed**：页面声明了 RSS/Atom 时直接告诉你，Folo 可直接订阅，不用生成。
2. **自动抽取列表**：依次尝试 JSON-LD、文章卡片、标题链接、列表链接。
3. **抽不准时手动指定**：高级选项里填 CSS 选择器（item/title/link/date/image/description）。
4. **输出三种格式**：RSS 2.0（`/feed/<id>.xml`）、Atom、JSON Feed；另有 OPML 一键导入。
5. **导出 RSSHub 路由**：每次生成/删除路由都会重写 `routes-user/custom.mjs`，
   挂到官方 RSSHub 的 `USER_ROUTES_PATH` 后，路由就是 `/custom/<id>`，
   在 Folo 里对应 `rsshub://custom/<id>`（需把自建 RSSHub 登记为 Folo 的实例）。
6. **缓存与兜底**：默认缓存 10 分钟；源站临时抽风时返回上次成功的结果，不让 Folo 断更。

## 部署（需要一台能被公网访问的服务器）

Folo 的后端要能抓到你的 feed，所以服务器必须有公网地址（VPS、家里带公网 IP
的机器 + 域名，或 Cloudflare Tunnel 之类）。只在本机跑的话，Folo 抓不到。

```bash
cp .env.example .env
# 编辑 .env：ADMIN_TOKEN 改成长随机串；PUBLIC_BASE_URL 填你的 https 域名
docker compose up -d --build            # 只跑生成器，端口 1210
docker compose --profile rsshub up -d   # 连官方 RSSHub 一起跑，端口 1200
```

然后给域名配 HTTPS 反向代理（Caddy 示例，自动证书）：

```
rss.example.com {
    reverse_proxy localhost:1210
}
```

不用 Docker 也可以：`npm ci --omit=dev && ADMIN_TOKEN=xxx node src/server.mjs`
（Node ≥ 20）。

## 在 Folo 里订阅

- **最简单**：打开生成器首页 → 粘贴网站列表页 → 生成路由 → 复制 feed 链接 →
  在 Folo 里添加订阅，粘贴该链接。
- **批量**：下载首页的 OPML，在 Folo 里导入。
- **走 RSSHub**：用 `--profile rsshub` 部署后，把自建 RSSHub 登记为 Folo 的
  RSSHub 实例，之后可用 `rsshub://custom/<id>` 订阅。注意 RSSHub 只在启动时
  加载私有路由，新增路由后要重启 RSSHub 容器：
  `docker compose --profile rsshub restart rsshub`

## 配置（.env）

| 变量 | 说明 |
|---|---|
| `ADMIN_TOKEN` | **必填（公网部署）**。创建/删除路由需要它，在首页高级选项里填一次会记住。 |
| `PUBLIC_BASE_URL` | 对外 https 域名，用来拼 feed 链接。 |
| `ACCESS_KEY` | 可选。设了之后读 feed 要带 `?key=<ACCESS_KEY>`，或 RSSHub 风格的 `?code=md5(路由路径+ACCESS_KEY)`。 |
| `FOLO_OWNER_ID` | 可选。你的 Folo 用户 ID，用于 `/api/follow/config` 实例探活。 |
| `CACHE_TTL_SECONDS` | feed 缓存秒数，默认 600。 |
| `PORT` / `HOST` | 默认 1210 / 0.0.0.0。 |

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/preview` | `{url, selectors?}` 预览抽取结果，不保存 |
| POST | `/api/routes` | 生成并保存路由（需 ADMIN_TOKEN） |
| GET | `/api/routes` | 路由列表 |
| DELETE | `/api/routes/<id>` | 删除路由（需 ADMIN_TOKEN） |
| GET | `/feed/<id>.xml` / `.atom` / `.json` | 订阅地址（`/custom/<id>` 同义，支持 `?format=`） |
| GET | `/opml.xml` | 全部路由的 OPML |
| GET | `/api/export/rsshub/custom.mjs` | RSSHub 私有路由模块 |

## 边界（说实话）

- **需要登录、强反爬、纯 JS 渲染**的网站（小红书、X、微博这类）自动抽取大概率失败；
  这类站要么用 RSSHub 现成路由 + 自己的 Cookie，要么单独写一条定制路由——把网址发给 Luna 即可。
- 抽取的是列表页上已有的信息：标题、链接、日期、封面、摘要。全文抓取不在范围内，
  Folo 里点开原文或用它的阅读模式即可。
- 生成接口能抓任意公网 URL，公网部署务必设置 `ADMIN_TOKEN`；服务器已拦截内网地址抓取，
  但不要把它当公开服务开放给陌生人。
- 日期只在源站提供时才写入，不编造时间，避免 Folo 里反复冒出“新”文章。

## 开发

```bash
npm install
npm test        # 抽取、SSRF 拦截、端到端生成+订阅
npm start
```

## 部署在 Luna 的电脑上（2026-12-31 已部署）

服务器以 systemd 服务 `folo-route-server` 常驻 Luna 的电脑（127.0.0.1:1210，
崩溃自动重启，管理员令牌在 `~/.config/folo-route-server/env`，不进代码库）。
恢复/重装脚本：`deploy/install.sh`（幂等，VM 更换后重跑即可恢复）；
另有健康检查 hook 每 5 分钟探活，掉线时唤醒 Luna 修复。

注意：这台电脑没有公网入站，Cloudflare 快速隧道被出网策略拦截（403），
所以 Folo 云端抓不到这里的 feed。让 Folo 能真正订阅的办法是公开镜像：
把本仓库推到 GitHub 并开启 Pages，`.github/workflows/publish-feeds.yml`
会每 30 分钟重新生成全部 feed 并发布，订阅地址形如
`https://<用户名>.github.io/<仓库名>/feed/<id>.xml`。
