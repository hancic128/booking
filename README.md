# 数据 × AI 免费咨询预约

公开预约页 + 管理后台，一个零外部依赖的 Node 服务（内置 `node:http` + `node:sqlite`，邮件用自己实现的极简 SMTP）。
页面按移动端优先设计，链接可以直接贴到评论区。

**线上地址：<https://consult.hancic.site>**（部署在 bj，nginx + Authelia SSO 保护后台）

```
booking/
  index.html      公开预约页（移动端优先，5 步流程，右下角嵌二维码）
  booking.html    访客侧预约信息页（/booking/<预约码>，看状态 / 取消填理由）
  admin.html      管理后台（预约 / 可约时间 / 通知）
  server.js       HTTP 服务：页面 + API + 预约状态机 + 冲突检测
  db.js           SQLite 表结构、设置与老库迁移
  mailer.js       极简 SMTP over TLS 发信（零依赖）
  test.mjs        接口端到端测试
  ui.js           自定义下拉控件（替代原生 select，两个页面共用）
  favicon.svg / favicon.ico / favicon.png 新 favicon（咨询预约：对话气泡 + 对勾，透明底）
  booking-mark.svg 网站 logo（对话气泡 + 对勾，透明底）
  hancic-mark.svg  Hancic 品牌 logo（仅公开页头像用）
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

## 认证（关键）

**应用里没有登录。** 访问控制放在前置 nginx，用 `oauth2-proxy` + Authelia 统一 SSO：

| 路径 | 访问控制 |
|---|---|
| `/`、`/api/slots`、`/api/bookings`、`/api/health`、`/qr.png`、`/qr.svg` | 公开 |
| `/booking/<预约码>`、`/api/bookings/<预约码>`、`/api/bookings/<预约码>/cancel` | 公开，预约码即能力凭据 |
| `/admin`、`/admin/`、`/admin.html` | 必须 SSO，未登录跳 `auth.hancic.site` |
| `/api/admin/*` | 必须 SSO，未登录直接 401 JSON |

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
| `PORT` / `HOST` | 默认 8790 / 0.0.0.0 |
| `DB_PATH` | SQLite 文件，默认 `./data/booking.db` |
| `APP_VERSION` | 版本号，用于 `/api/health` |
| `PUBLIC_BASE_URL` | 邮件和成功页里的站点地址，默认 `https://consult.hancic.site` |
| `TRUST_PROXY` | `1` 时信任 nginx 的 `X-Real-IP`（线上开启） |
| `BOOKING_RATE_LIMIT` | 预约限速次数，默认 8 次 / 10 分钟 / IP |
| `NOTIFY_WEBHOOK_URL` / `NOTIFY_WEBHOOK_TOKEN` | Bluebird 通用来源的 webhook 地址和 token；首次启动写入后台设置，之后以后台「通知」页为准 |
| `MAIL_SMTP_HOST` / `MAIL_SMTP_PORT` | SMTP over TLS，当前 `smtp.163.com:465` |
| `MAIL_SMTP_USER` / `MAIL_SMTP_PASS` | SMTP 登录账号和授权码 |
| `MAIL_FROM` / `MAIL_FROM_NAME` | SMTP 发件地址和发件人显示名（回退方案） |
| `MAIL_SES_SECRET_ID` / `MAIL_SES_SECRET_KEY` / `MAIL_SES_REGION` | 腾讯云 SES 凭据与区域（优先使用） |
| `MAIL_SES_FROM` / `MAIL_SES_FROM_NAME` / `MAIL_SES_TEMPLATE_ID` | SES 发件地址、显示名和模板 ID（当前 `noreply@mail.hancic.site` / 247598） |
| `TLS_CERT` / `TLS_KEY` | 本地调试 HTTPS（线上 TLS 由 nginx 终结） |

## 预约流程（5 步）

选时间 → 关于你 → 联系方式 → 想聊的问题 → 核对提交。

信息收集：

- 身份：公司 / 个人（先选，二选一滑动切换；默认「个人」）；公司需填规模、行业、角色
- 称呼：姓名 + 先生/女士左右滑动切换（默认「先生」）
- 公司字段：规模单选；行业、角色均为单选 + 自定义（选「其他（自定义）」后可填写）
- 联系方式：**邮箱必填**（接收预约码、确认/取消邮件），微信选填
- 最想解决的问题：至少 40 字，前后端都拦截
- 备注：可选，最多 500 字

提交后：生成 8 位预约码，写入 SQLite（状态「待确认」），给访客邮箱发确认邮件（含预约码和
`/booking/<预约码>` 链接），同时通过 Bluebird 通知管理员。成功页也会显示预约码和预约信息页链接。

## 预约状态循环

```
pending（待确认）
  ├─ 确认 → confirmed（已确认）
  └─ 取消（必填理由）→ cancelled（已取消）

confirmed（已确认）
  ├─ 完成 → completed（已完成）
  └─ 取消（必填理由）→ cancelled（已取消）

completed（已完成）
  └─ 重新打开 → confirmed（已确认）

cancelled（已取消）
  └─ 恢复 → pending（待确认；清空取消理由，重新做时间冲突校验）
```

- 取消必须填写理由（管理员和访客侧都必填），理由会显示在访客页、后台和邮件里。
- 任何要回到「待确认 / 已确认 / 已完成」的变更都会先检测时间冲突（60 分钟区间重叠，
  不只是相同 slot 字符串）。冲突时返回 409，不会覆盖已有预约。
- 删除只允许管理员操作；删除后不再显示，只发管理员通知。

## 管理后台

- **预约**：顶部「近期预约」列出待确认/已确认的预约，点一下直接跳到对应日期；操作按钮在卡片顶部。
  可确认 / 完成 / 取消（填理由）/ 重新打开 / 恢复 / 删除。
- **可约时间**：每周时段（开始时间只能 `:00` / `:30`，每个 60 分钟）、关闭日期、
  提前开放天数（最小 3，最大 90）。保存后预约页即时生效。
- **通知**：配置 Bluebird 通用来源的 webhook URL 和 token（首次启动用环境变量种子化；token 支持
  明文/密文切换）；接收渠道在 Bluebird 面板里配置该来源。预约变动（新预约 / 确认 / 完成 / 取消 /
  恢复 / 重新打开 / 删除）都会 POST 到该 webhook。
- **二维码**：不再放在后台；已嵌入预约页 hero 区域右下角。

## 邮件

- 访客预约后立即发邮件；管理员确认、完成、取消、恢复、重新打开时都会再发状态邮件。
- 邮件包含预约码、预约信息页链接、预约时间、当前状态、称呼；公司字段 / 联系方式 / 问题 / 取消理由
  在预约信息页里查看。
- 优先使用腾讯云 SES 模板 247598（发件人 `noreply@mail.hancic.site`，Gmail 实测进收件箱）；
  SES 不可用时回退 163 SMTP（`MAIL_SMTP_*`）。
- 邮件发送失败只记日志，不影响预约主流程；未配置 SMTP / SES 时静默跳过。

## 已知行为

- 时区固定北京时间；预约码 8 位大写十六进制，唯一。
- 老库启动时自动补 `code / title / identity / scale / industry / role / wechat / email / note / cancel_reason`
  列，并把旧预约补上预约码。
- 信息收集字段在服务端校验；`server.js` 的 `MIN_PROBLEM_LEN` 控制问题最少字数。
- 通知失败只记日志；未配置 webhook/token 时静默跳过；配置在后台「通知」页（DB 里的值优先）。
- 三个页面都使用同一套透明底 favicon（`/favicon.svg` / `.ico` / `.png`）和咨询预约 logo（`/booking-mark.svg`）；头像仍用 Hancic 品牌 logo（`/hancic-mark.svg`）；预约页二维码不带说明文字。
- 预约成功页预约码卡片与下方按钮留 18px 间距；后台近期预约列表项之间 10px 间距。
- 访客信息页状态不放小徽章，改为大字印章式水印；预约卡为暖纸底 + 深绿/琥珀配色。
- 限速：预约 8 次 / 10 分钟 / IP；访客取消 20 次 / 10 分钟 / IP。
- 身份文案：寒蝉 · 10+ 年数据 / 后端 / 架构。

## 测试

```bash
node test.mjs
```

会起临时服务、临时数据库，跑完公开预约、访客页、后台状态机、冲突检测和设置校验后自动清理。
