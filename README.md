# 酷狗签到

用 GitHub Actions + Cloudflare 给 `酷狗概念 VIP` 做每日自动签到与听歌领取，附带一个手机端网页控制台：酷狗扫码登录后只看到自己的账号，扫码即可加号，随时看签到状态和 VIP 到期时间。

- 仓库：`https://github.com/qvq9999/kgcheckin-auto`（**独立仓库，非 Fork**）
- 网页控制台（主入口）：`https://kgcheckin-console.pages.dev`（自定义域 `https://your-worker.example.com`）
- 备用入口：`https://kgcheckin-web.your-subdomain.workers.dev`

> [!NOTE]
> 本仓库原先是 fork 的 `develop202/kgcheckin`，因 GitHub 按 fork 用量停用了该 fork 的 Actions（页面会提示 “Actions has been disabled for this repository”），签到从 2026-12-12 起静默停摆。现已迁移为独立仓库并重置提交历史，fork 关系不再存在，也不会再触发 fork 的 Actions 限流。
> 迁移后旧的 `USERINFO`（加密 Secret）无法导出，**所有账号都需要在网页端重新扫码写入一次**。

## 它是怎么跑的

```
Cloudflare Worker Cron（每天 UTC 17:10 = 北京 01:10）
        │  workflow_dispatch
        ▼
  签到.yml ──► main.js ──► 酷狗 API（签到 + 听歌领取）
        │                        │
        │                        └─ 回写 USERINFO（Secret）
        └─ 结果上报 ──► KV ──► 网页控制台展示
GitHub schedule（UTC 21:23 = 北京 05:23）作为 CF 失效时的兜底通道
```

GitHub 自带的 schedule 排队经常延迟数小时，所以主通道交给 Cloudflare Worker 的定时器准点触发，仓库里只留一条兜底 cron。

## 快速开始

### 方式一：网页控制台（推荐）

1. 打开 `https://kgcheckin-console.pages.dev`，点「酷狗扫码登录」，在弹出的扫码窗口里用酷狗音乐 APP 扫码并确认（窗口只能点右上角 × 关闭，关掉后仍停在登录页）；
2. 扫码成功即进入签到看板，看板只显示**你自己验证过的账号**。账号还没加入自动签到时，看板顶部会给「加入自动签到」按钮，点一下才真正加号；
3. 凭证会通过 KV 一次性队列交给 `快捷添加账号.yml`，合并进 `USERINFO`，**并立刻只给这个账号签到一次**；
4. 约 40 秒 ~ 4 分钟出结果，页面自动显示「今日已签」和 VIP 到期时间。

同一账号重复扫码是幂等的：只更新登录凭证，不会重复插入；token 过期、换设备、误扫都能直接覆盖。
换网络不用管（身份在 Cookie 里）；换设备或清缓存后重新扫一次自己的账号就能找回看板，**扫码确认身份不占加号额度**。

### 方式二：纯 Actions 手动登录

1. 在仓库 Settings → Secrets and variables → Actions 里创建 `PAT`（见下方“必填 Secrets”）；
2. 运行 Actions `二维码登录`，在运行摘要页扫二维码确认登录（推荐）；
   或用 `PHONE` / `CODE` 两个 Secret 走 `手机号登录`（一个手机号绑多账号时无法登录，见 [多账号登录问题](https://github.com/MakcRe/KuGouMusicApi/issues/51)）；
3. 登录成功后 `USERINFO` 自动写入，启用 `签到` 即可。

> [!WARNING]
> 若登录成功但听歌领取失败，先到 APP「活动中心 → 天天签到领VIP」确认当天是否已经领过（该活动部分新用户没有）。

## 必填 Secrets

| Secret | 必填 | 用途 |
|---|---|---|
| `PAT` | ✅ | GitHub 令牌，供 Actions 读写仓库 Secret（`USERINFO`）；建议细粒度令牌、仅限本仓库、`Secrets` 读写、`Actions` 读写 |
| `USERINFO` | 自动 | 酷狗账号登录信息，由 `二维码登录` / `手机号登录` / `快捷添加账号` 写入，**不要手动改** |
| `PHONE` / `CODE` | 可选 | 仅手机号登录方式使用 |
| `SYNC_URL` | 可选 | 网页控制台的地址，如 `https://kgcheckin-console.pages.dev` |
| `SYNC_TOKEN` | 可选 | 与 Cloudflare 侧的 `SYNC_TOKEN` 完全一致，用于 `/internal/*` 上报 |

`SYNC_URL` + `SYNC_TOKEN` 只有接了网页控制台才需要；纯 Actions 用法可以完全不配。

## 工作流一览

| 工作流 | 触发 | 作用 | 超时 |
|---|---|---|---|
| `签到.yml` | CF Cron 每日 01:10 / 兜底 cron 05:23 / 手动 | 全账号签到 + 听歌领取，回写 `USERINFO` 与 KV 状态，推送通知 | 30 min |
| `快捷添加账号.yml` | 网页扫码后自动触发 | 合并新账号进 `USERINFO`，仅对该账号签到一次并回传结果 | 15 min |
| `二维码登录.yml` | 手动 | 扫码登录，写入 `USERINFO` | 15 min |
| `手机号登录.yml` | 手动（`发送验证码` / `登录` 两步） | 手机号方式登录，写入 `USERINFO` | 2 min |
| `删除账号.yml` | 网页管理页触发 / 手动 | 从 `USERINFO` 里剔除指定账号，并清掉 KV 元数据 | 5 min |
| `仓库保活.yml` | 每月 1 日 | 保持仓库活跃，避免定时任务被回收 | — |

会写 `USERINFO` 的 workflow 共用 `concurrency: userinfo-write` 串行执行，避免并发读改写互相覆盖。

## 网页控制台能做什么

- **按人隔离**：扫码登录后只看得到自己验证过的账号；管理员口令登录看全部
- **「我的」页**：显示当前登录的酷狗账号资料（头像 / 昵称 / 等级 / 听歌时长 / VIP 到期 / 听歌值进度），并集中管理已验证过的多个账号；点「继续添加账号」才弹出二维码
- **「管理」页**：管理员登录后同一个标签页变成管理面板——全部账号（状态 / VIP / 来源 / 认领记录）+ 一键删号 + 扫码用户权限可视化调节；数据总览留在签到看板，管理页不重复
- **登录流程**：登录页点扫码登录 → 弹窗扫码 → 扫码成功进入签到看板；关掉窗口仍停在登录页。所有二维码都在弹窗里展示，只能点 × 关闭（点空白处、按 Esc 都不关）
- **版本自检**：首页不缓存；页面发现服务端版本号变了会自动带 `?v=` 重新加载，发新版后不用手动清缓存（已经缓存了旧页面的设备仍需硬刷新一次）
- 扫码加号 / 换号（凭证不经过浏览器，token 只在点「加入自动签到」后进一次性队列）
- 每个账号显示：昵称、脱敏 userid、**今日状态徽章**、失败原因、**VIP 到期时间**（已过期标红、7 天内标黄）
- 状态共五种：`今日已签`（签到成功）、`今日已领`（当天已领过，不算失败）、`待签到`（今日未跑）、`签到失败`（任务报错）、`需重新扫码`（token 过期 / 账号不存在 / 登录失效）
- 搜索昵称或 userid；管理员在「管理」页（底部第 2 个标签）删除账号，并能看到每个账号的来源与认领记录
- 退出登录固定在页头右上角（扫码用户是「退出」，管理员是同一个按钮），两种身份功能外观一致：二次确认 → 注销服务端会话 → 回登录页；退出时写独立注销标记，旧 Cookie 立刻失效，刷新不会回到账号页
- 未登录只显示公共统计数字，不含任何账号细节
- 双入口（Pages / Worker）共用同一个 KV，数据完全一致，互为备份

**身份怎么认的**：不靠 IP，也不靠设备。扫码成功后 Worker 下发 HttpOnly Cookie，会话里只存「已验证过的 userid 列表」，
`userid` 由酷狗接口直接返回、前端无法伪造——所以谁能看到哪个账号，取决于他能不能登录那个酷狗账号。
换网络 Cookie 不变；换设备重新扫码即可恢复。会话 30 天，剩余不足 15 天自动续期。

安全边界：页面只能扫码加号、读状态、管理员删号，**没有任何改仓库配置/写 Secret 的能力**。
扫码用户调用删除接口会被 403 拒绝，管理员口令同 IP 连错 3 次锁 10 分钟。

**加号配额**：**每个 IP 每天最多 3 次加入、累计最多 2 个不同账号**（按 Cloudflare 看到的客户端 IP 计，换浏览器不重置），
重复扫已有账号只更新凭证不扣额度，**扫码确认身份本身不扣额度**；管理员不受限。
这两个数值可以在「管理 → 扫码用户权限」面板里可视化调整（范围 0–50，设 0 即禁止加入新账号），保存后立即生效。
另有固定防刷上限：单 IP 每天最多扫码 20 次。

部署、接口、删除流程等细节见 [`web/README.md`](web/README.md)。

## 关于耗时

`main.js` 每账号最多 8 次领取、每次成功间隔 30 秒，单账号约 40 秒 ~ 4 分钟；5 个账号一次完整签到约 19 分钟，所以 `签到.yml` 的 timeout 设为 30 分钟。账号多时请注意别超过这个上限。

## 令牌机制

项目里有两类令牌：

1. **GitHub PAT**（`PAT` Secret，以及 Cloudflare 上的 `GH_PAT`）：用于把酷狗登录信息写进仓库 Secret `USERINFO`、触发 workflow；
2. **酷狗登录 Token**：存在 `USERINFO` 里，用于酷狗 API 身份认证，每周日自动刷新。

云端的 `GH_PAT` 若想收紧权限，换成「细粒度令牌 + 仅本仓库 + Actions 读写」后执行 `wrangler secret put GH_PAT` 即可，代码无需改动。

## 通知（可选）

在仓库 Secrets 里配上对应渠道即可，签到结束后自动推送结果（支持多选，同时发送）。内容包含运行日期、账号数、成功/失败统计、各账号听歌领取状态、VIP 领取次数与到期时间、错误信息。

| 渠道 | Secret |
|---|---|
| 企业微信机器人 | `WECOM_BOT_KEY` |
| 钉钉机器人 | `DINGTALK_BOT_KEY`、`DINGTALK_SECRET`（加签，可选） |
| 飞书机器人 | `FEISHU_BOT_KEY` |
| 云湖机器人 | `YUNHU_BOT_KEY` |
| Server酱 | `SERVERCHAN_SENDKEY` |
| PushPlus | `PUSHPLUS_TOKEN`、`PUSHPLUS_TOPIC`（群组，可选） |
| Telegram | `TG_BOT_TOKEN`、`TG_CHAT_ID` |
| Bark (iOS) | `BARK_KEY`、`BARK_GROUP`（分组，可选） |
| Discord | `DISCORD_WEBHOOK` |
| 邮箱 SMTP | `MAIL_HOST`、`MAIL_PORT`、`MAIL_USER`、`MAIL_PASS`、`MAIL_TO` |

## 常见问题

**某天起完全不签到了？** 先看 Actions 页面有没有 “Workflows are not currently being run on this fork…” 横幅——fork 仓库会被 GitHub 按用量停用，需要点一下 `I understand my workflows, go ahead and enable them`；独立仓库没有这个问题。再看 `签到.yml` 最近一次运行是否只报 `422 Actions has been disabled for this repository`。

**账号显示「需重新扫码」？** 酷狗登录态失效，在网页端重新扫一次即可（页面会给「更新登录凭证」按钮），不影响其他账号。

**扫码后看板是空的？** 说明你验证过的账号还没加入自动签到。看板会列出「已验证但还没加入签到」的账号，重新扫码后点「加入自动签到」。

**换设备 / 清缓存后看不到账号？** 身份是酷狗账号本身，不依赖设备，重新扫一次你之前的账号即可恢复，不占加号额度。

**退出登录后刷新又回到账号页？** 已修复：退出时服务端会写独立的注销标记，旧 Cookie 会被直接判为无效，刷新只会停在登录页。
若页面提示「退出没有生效」，说明注销请求没成功，再点一次即可。

**换了仓库/重置了历史，账号还在吗？** 不在。`USERINFO` 是加密 Secret，读不出来，只能重新扫码写入。

**打不开 `*.workers.dev`？** 该域名在国内部分运营商被 DNS 污染，开浏览器「安全 DNS / DoH」或改用 Pages 入口。属运营商层面的问题，与部署无关。

**Actions 里能看到 `USERINFO` 的值吗？** 看不到也不该看到，只能由 workflow 覆写。

## 免责声明

> [!IMPORTANT]
>
> 1. 本项目仅供学习使用，请尊重版权，请勿利用此项目从事商业行为及非法用途。
> 2. 使用本项目的过程中可能会产生版权数据。对于这些版权数据，本项目不拥有其所有权；为避免侵权，使用者务必在 24 小时内清除使用过程中产生的版权数据。
> 3. 因使用本项目产生的任何直接、间接、特殊、偶然或结果性损害（包括但不限于商誉损失、停工、计算机故障等），由使用者自行承担。
> 4. **禁止在违反当地法律法规的情况下使用本项目**，由此产生的一切责任由使用者承担。
> 5. 音乐平台不易，请尊重版权，支持正版。
> 6. 本项目仅用于技术可行性探索与研究，不接受任何商业（含广告等）合作及捐赠。
> 7. 如官方平台认为本项目不妥，可联系本项目更改或移除。

## 致谢

- 感谢 [@MakcRe](https://github.com/MakcRe) 提供 [KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi) 源代码
- 感谢 [@itfw](https://github.com/itfw) 提供二维码显示问题的解决方案
- 感谢 [@klaas8](https://github.com/klaas8) 提供自动写入 Secret 的方法
