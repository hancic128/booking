# 交接说明（2026-12-29 更新）

## 目标

给个人做「数据 × AI 免费咨询」的预约系统，链接贴到小红书评论区，手机访问为主。
部署后：公开预约页 + 自己的管理后台（看预约、设可约时间）。

## 现状（2026-12-29 部署完成）

- 域名：<https://consult.hancic.site>（bj 入口，DNS 指向 49.232.168.161）
- 代码：本仓库，Node 零依赖（`node:http` + `node:sqlite`，Node ≥ 22.5），Docker 镜像 `node:24-alpine`。
- 公开页 `index.html`：5 步向导（选时间 → 关于你 → 联系方式 → 想聊的问题 → 核对提交），移动端优先；窗口内不可预约的日期也会显示为灰色「不可约」；信息收集含称谓（姓名 + 先生/女士切换，默认先生）、公司/个人（先选，滑动切换，默认个人；公司需规模/行业/角色，行业和角色支持自定义）、微信/邮箱至少一个、问题至少 40 字、备注可选；下拉控件统一用自定义 `ui.js`。
- 后台 `admin.html`：顶部近期预约列表（跨月也能直接看到）+ 月历 + 当天详情、确认/取消/恢复/删除（操作按钮在卡片顶部）；每周可约时段（开始时间 `:00`/`:30`，固定 60 分钟）、关闭日期、提前开放天数；含分享二维码页。
- 服务端 `server.js` / `db.js`：时段由服务端计算（北京时间），预约写 SQLite，同 slot 用部分唯一索引防重。
- 部署：bj 容器 `booking`（`127.0.0.1:8790`，加入 `nginx_default`），数据 `/root/apps/booking/data/`；
  app-deploy 配置 `services/booking/`；发布流程 = 打 `v*` tag。
- 后台登录：nginx + `oauth2-proxy` + Authelia SSO（`/admin`、`/admin/`、`/admin.html`、`/api/admin/*`）。
- 通知：新预约/确认/取消/恢复/删除通过 Bluebird 通用来源 `booking` 推送（BarkOnMyIPhone + AIWebChat）；bj 宿主 `/root/apps/booking/.env` 有 `NOTIFY_WEBHOOK_*`。
- 二维码：`/qr.png`、`/qr.svg`，指向 <https://consult.hancic.site/>；后台「分享」页可下载。
- nginx 路由：`hancic-nginx` 模板里的 `consult.hancic.site` server 块。
- `node test.mjs` 通过（接口）。

## 下一步（可选）

1. 定期备份 `/root/apps/booking/data/`。
2. 如需更细的限速 / 管理员操作审计，可在应用内补。
3. 首页 `home.hancic.site` 如需应用卡片，再在 hancic-nginx 的 `apps.json` / `$health_host` 中加。

## 注意

- 预约通知走 Bluebird（BarkOnMyIPhone + AIWebChat）；Bluebird 故障或渠道未配置时通知会失败但不影响预约，仍需偶尔看后台。
- 时区固定北京时间；限速：预约 8 次 / 10 分钟 / IP。
- 身份文案按用户给的事实写的（外企+大厂，电信、视频服务、供应链），别再加没依据的资历。
