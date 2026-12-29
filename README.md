# 数据 × AI 免费咨询预约

公开预约页 + 管理后台，一个零外部依赖的 Node 服务（内置 `node:http` + `node:sqlite`）。
页面按移动端优先设计，链接可以直接贴到评论区。

**线上地址：<https://consult.hancic.site>**（部署在 bj，nginx + Authelia SSO 保护后台）

```
booking/
  index.html      公开预约页（移动端优先，5 步流程）
  admin.html      管理后台（预约日历 / 可约时间）
  server.js       HTTP 服务：页面 + API
  db.js           SQLite 表结构与设置读写
  test.mjs        接口端到端测试
  ui.js           自定义下拉控件（替代原生 select，两个页面共用）
  qr.png / qr.svg 预约页二维码（公开可访问：/qr.png、/qr.svg）
  Dockerfile      运行镜像（node:24-alpine）
  .github/workflows/release.yml  打 tag → 测试 → 推 ghcr → 触发 app-deploy
  data/           运行数据（自动创建，不进 git）
```

## 线上部署

| 项 | 值 |
|---|---|
| 域名 | `consult.hancic.site` → bj（49.232.168.161） |
| 应用 | bj 上的 Docker 容器 `booking`，Node 服务监听 8790 |
| 数据 | bj `/root/apps/booking/data/booking.db`（SQLite，WAL） |
| 入口 | `hancic-nginx`（bj）→ `booking:8790`（同 `nginx_default` 网络，容器名直连） |
| 宿主端口 | 只绑 `127.0.0.1:8790`，不对公网开放 |
| 镜像 | `ghcr.io/hancic128/booking:<tag>` → app-deploy 镜像到 ACR → bj |
| 部署配置 | `hancic128/app-deploy` 的 `services/booking/` |

发布：在仓库打 `v*` tag 并 push，CI 跑测试、构建推送 ghcr，再
`repository_dispatch` 给 app-deploy 完成镜像搬运、`docker compose up -d` 和健康检查。
需要仓库 secret `APP_DEPLOY_DISPATCH_TOKEN`。

备份：拷贝 bj 上 `/root/apps/booking/data/` 即可（SQLite WAL 需连 `-wal`/`-shm` 一起拷，
或先 `docker exec booking node -e "..."` 做 checkpoint，停机拷贝最稳妥）。

## 认证（关键）

**应用里没有登录。** 访问控制放在前置 nginx，用 `oauth2-proxy` + Authelia 统一 SSO：

| 路径 | 访问控制 |
|---|---|
| `/`、`/api/slots`、`/api/bookings`、`/api/health`、`/qr.png`、`/qr.svg` | 公开，不需要登录 |
| `/admin`、`/admin/`、`/admin.html` | 必须 SSO，未登录跳 `auth.hancic.site` |
| `/api/admin/*` | 必须 SSO，未登录直接 401 JSON |

对应 nginx 配置在 `hancic128/hancic-nginx` 的 `templates/site.conf.template`
（`consult.hancic.site` server 块）。注意 `/admin.html` 和 `/admin/` 也映射到后台页面，
必须一起保护（已 301 到 `/admin` 再走鉴权）。

**应用端口不要暴露到公网**：compose 只发布 `127.0.0.1:8790`，nginx 通过
`nginx_default` 网络按容器名访问。本地直接跑（没有 nginx）时后台是开放的，仅用于开发测试。

## 本地跑起来

```bash
cd /root/repos/booking
node server.js
```

- 预约页：<http://localhost:8790/>
- 管理后台：<http://localhost:8790/admin>

Node 版本要求 ≥ 22.5（`node:sqlite`）。当前线上镜像是 Node 24。

环境变量：

| 变量 | 说明 |
|---|---|
| `PORT` | 端口，默认 8790 |
| `HOST` | 监听地址，默认 0.0.0.0 |
| `DB_PATH` | SQLite 文件，默认 `./data/booking.db` |
| `APP_VERSION` | 版本号，用于 `/api/health`，compose 里传镜像 tag |
| `TRUST_PROXY` | `1` 时信任 nginx 写入的 `X-Real-IP`（线上开启，用于限速和记录真实 IP） |
| `BOOKING_RATE_LIMIT` | 预约限速次数，默认 8 次 / 10 分钟 / IP（测试环境可调高） |
| `NOTIFY_WEBHOOK_URL` / `NOTIFY_WEBHOOK_TOKEN` | 通知网关：新预约 / 确认 / 取消 / 恢复 / 删除时 POST 到 Bluebird 通用来源（Bearer token）。留空则静默跳过通知 |
| `TLS_CERT` / `TLS_KEY` | 给了就由 Node 直接开 HTTPS（本地调试用；线上 TLS 由 nginx 终结） |

## 预约流程（5 步）

选时间 → 关于你 → 联系方式 → 想聊的问题 → 核对提交。
提交后写入 SQLite，状态是「待确认」；时段立刻被占用，取消后释放。

信息收集字段：

- 称呼：姓名 + 先生 / 女士
- 身份：公司 / 个人（先选，二选一滑动切换；默认「个人」）；选择公司时必须填规模、行业、角色
- 称呼：姓名 + 先生/女士左右滑动切换（默认「先生」）
- 公司字段：规模单选；行业、角色均为单选 + 自定义（选「其他（自定义）」后可填写）
- 所有下拉框（预约页的公司字段、后台的关闭日期 / 提前开放天数 / 开始时间）都用 `ui.js` 的自定义控件，不使用原生 select / date 控件
- 联系方式：微信、邮箱分开采集，至少填一个（邮箱会校验格式）
- 最想解决的问题：至少 40 字，前端和服务端都会拦截；提示写清现状、已尝试的方法和期望结果
- 备注：可选，最多 500 字
预约页会显示窗口内所有日期：可选日期正常显示，关闭 / 无时段 / 已约满的日期显示为灰色虚线「不可约」。

## 管理后台

- **预约**：顶部「近期预约」列出即将到来的预约，点一下直接跳到对应日期；月历上有预约的日子带数字，点某天看当天详情。确认 / 取消 / 恢复 / 删除按钮在卡片顶部，手机上也一眼可见。
- **可约时间**：每周哪些时段、关闭哪些日期、提前开放多少天；保存后预约页即时生效。
  开始时间只能选 `:00` / `:30`，每个时段固定 60 分钟。
- **分享**：显示预约页二维码，可下载 PNG / SVG。

## 改页面内容

- 身份：`index.html` 里搜「寒蝉」和头像字「蝉」；页面标题也在这里。
- 面向谁 / 聊什么：`index.html` 里 `.about` 那两段。
- 默认可约时段（新库生效，之后在后台改）：`db.js` 的 `DEFAULT_SETTINGS`。

## 二维码

`qr.png` / `qr.svg` 指向 <https://consult.hancic.site/>，静态文件随镜像发布，
管理后台「分享」页可直接下载。域名变了需要重新生成这两个文件（可用 `qrcode` 库，
内容换成新地址）。

## 已知行为

- 时区固定北京时间；同一时段防重复预约靠 SQLite 部分唯一索引。
- 信息收集字段在服务端校验；`server.js` 的 `MIN_PROBLEM_LEN` 控制问题最少字数。
- 老库启动时自动补 `title / identity / scale / industry / role / wechat / email` 列（旧 `business / position` 列保留兼容展示）。
- 预约通知：新预约、确认、取消、恢复、删除都会通过 Bluebird 通用来源推送（当前渠道 BarkOnMyIPhone + AIWebChat）。
- 通知失败只记日志，不影响预约主流程；未配置 `NOTIFY_WEBHOOK_*` 时静默跳过。
- 限速：预约 8 次 / 10 分钟 / IP（线上按 nginx 传入的 `X-Real-IP` 计）。
- 身份文案：寒蝉 · 10+ 年数据 / 后端 / 架构。

## 测试

```bash
node test.mjs
```

会起临时服务、临时数据库，跑完公开预约 + 管理接口后自动清理。
