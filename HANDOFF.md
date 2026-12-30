# 交接说明（2026-12-29 更新）

## 目标

给个人做「数据 × AI 免费咨询」的预约系统，链接贴到小红书评论区，手机访问为主。
部署后：公开预约页 + 自己的管理后台（看预约、设可约时间）。

## 现状（2026-12-29 部署完成）

- 域名：<https://consult.hancic.site>（bj 入口，DNS 指向 49.232.168.161）
- 代码：本仓库，Node 零依赖（`node:http` + `node:sqlite` + 自写 SMTP），Docker 镜像 `node:24-alpine`。
- 公开页 `index.html`：5 步向导，移动端优先；邮箱必填 / 微信选填；右下角嵌预约页二维码；
  窗口内不可预约日期显示为灰色「不可约」；提交后显示预约码和预约信息页链接。
- 访客页 `booking.html`：`/booking/<预约码>`，看预约信息和最新状态；可填理由取消预约。
- 后台 `admin.html`：顶部近期预约列表 + 月历 + 当天详情；状态机
  待确认 → 已确认 → 已完成，待确认/已确认可取消（必填理由），已取消可恢复，已完成可重新打开；
  可约时间（`:00/:30`，60 分钟）、关闭日期、提前开放天数（最小 3）、通知渠道配置。
- 服务端 `server.js` / `db.js`：预约码、状态机、60 分钟区间重叠检测、取消理由、访客查询/取消 API。
- 邮件：`mailer.js` 优先用腾讯云 SES 模板 247598（`noreply@mail.hancic.site`）发送预约成功/确认/完成/取消/恢复/重新打开邮件，失败回退 163 SMTP；含预约码和访客页链接。
- 通知：后台「通知」页配置 Bluebird 通用来源的 webhook URL + token（首次启动用环境变量种子化）；
  接收渠道在 Bluebird 面板配置该来源（当前 BarkOnMyIPhone + AIWebChat）。
- 部署：bj 容器 `booking`（`127.0.0.1:8790`，加入 `nginx_default`），数据 `/root/apps/booking/data/`；
  app-deploy 配置 `services/booking/`；发布流程 = 打 `v*` tag。
- 后台登录：nginx + `oauth2-proxy` + Authelia SSO（`/admin`、`/admin/`、`/admin.html`、`/api/admin/*`）。
- 二维码：`/qr.png`、`/qr.svg`；已嵌入预约页 hero 右下角，不再放后台。
- favicon：`/favicon.svg` / `.ico` / `.png`（咨询预约：对话气泡 + 对勾，透明底）；网站 logo：`booking-mark.svg`；头像：`hancic-mark.svg`（落款改用 `booking-mark.svg`）。
- 访客信息页状态：大字印章水印（无小徽章）；预约卡已做高端化样式。
- nginx 路由：`hancic-nginx` 模板里的 `consult.hancic.site` server 块。
- `node test.mjs` 通过（接口）。

## 下一步（可选）

1. 定期备份 `/root/apps/booking/data/`。
2. 邮件已切到腾讯云 SES（模板 247598）；如以后模板改了，记得更新 `MAIL_SES_TEMPLATE_ID`。
3. 如需更细的限速 / 管理员操作审计，可在应用内补。
4. 首页 `home.hancic.site` 如需应用卡片，再在 hancic-nginx 的 `apps.json` / `$health_host` 中加。

## 注意

- 预约通知走 Bluebird（当前 BarkOnMyIPhone + AIWebChat）；Bluebird 故障或渠道未配置时通知会失败但不影响预约。
- 访客页凭 8 位预约码访问；预约码在邮件和成功页里给出，不要随意公开。
- 时区固定北京时间；预约限速 8 次 / 10 分钟 / IP；访客取消限速 20 次 / 10 分钟 / IP。
- 身份文案按用户给的事实写的（外企+大厂，电信、视频服务、供应链），别再加没依据的资历。
