# 酷狗概念版 · 自动签到

酷狗概念版 VIP 的每日自动签到（听歌 + 看广告领取），**整条链路只跑在 Cloudflare 上**：Worker 自己定时、自己持有加密后的登录凭证、自己签到，外加一个手机和电脑都能用的网页控制台。

- 网页控制台：**<https://your-worker.example.com>**（备用 `https://kgcheckin-console.pages.dev`、`https://kgcheckin-web.your-subdomain.workers.dev`）
- 当前版本：`2026-12-14-f`（格式为「改代码那天的真实日期 + 当天序号」，不是计划日期）
- 仓库里只有现在真正在跑的东西：一个 Worker（`web/src`）、一份网页（`web/public`）、两份 wrangler 配置。没有 GitHub Actions，没有 PAT，没有保活。

## 界面预览

PC 端签到看板：账号总数 / 今日已签 / 待签到 / 异常一目了然，每行给出 VIP 到期与今日领取进度。

![PC 签到看板](docs/preview-pc-dashboard.png)

PC 端管理页（管理员）：逐账号设置每日签到时间、一键删号，右侧是游客配额的可视化调节面板。

![PC 管理页](docs/preview-pc-admin.png)

管理页的「运行日志」窗口：签到情况、设置改动、系统事件三合一，可按类型筛选。

![运行日志](docs/preview-pc-logs.png)

手机端同一套页面，自动切成底部胶囊导航的单列版式。

<img src="docs/preview-mobile.png" width="380" alt="手机端看板">

> 截图来自本地 `wrangler dev` + 演示数据，非真实账号。

## 它能做什么

- **全自动领取**：Worker Cron 每 5 分钟一跳，账号到点就自动跑「听歌领取 1 次 + 看广告最多 8 次」，通常 40 分钟内领满。
- **扫一次就托管**：网页里扫码登录酷狗账号，凭证用 AES-GCM 加密存进 KV，之后不需要你开着浏览器。
- **只属于你的账号**：扫码即身份。游客只看到自己扫码验证过的账号，管理员看全部。
- **逐账号定时**：可以给每个账号单独设每日开始时间（比如 08:30），到点才推进，没到点显示「今日待签」而不是漏签。
- **状态可信**：`今日已签` / `今日待签` / `签到失败` / `需重新扫码`，失败原因直接写在行内。
- **运行日志**：管理页一个窗口看完签到流水、设置变更、定时任务是否还在跳。
- **自适应界面**：≥1000px 双栏桌面版式，≤999px 手机单列版式，同一份代码。

## 它是怎么跑的

```
Cloudflare Cron（*/5 分钟）
        │
        ▼
 runSigninTick ──► 听歌领取 + 看广告领取 ──► 结果写回 KV
        │                                   │
        └── token 以 AES-GCM 密文存 KV ◄────┘
                        │
                  网页控制台展示
```

网页是 Worker 的静态资源（`[assets]` 绑定 `web/public`），`/api/*` 由 Worker 处理；另有一份 Pages 部署作为备用入口，两者共用同一个 KV 与同一把 `ACCT_KEY`。

**为什么不用 GitHub Actions**：Actions 的 schedule 常延迟数小时，加号要等 workflow 改 Secret，凭证明文躺在仓库配置里；Worker 的 Cron 误差以分钟计，加号/删号一次 KV 写入就生效，凭证从不下发明文。迁移后仓库里不需要任何 workflow 文件。

## 快速上手

1. 打开 <https://your-worker.example.com>，点 **游客登录**（不需要口令）；
2. 在「我的」页点 **继续添加账号**，弹窗里用酷狗音乐 APP 扫码确认；
3. 扫码成功后点 **加入签到** —— 凭证加密入库，并**当场先签一次**，几秒内就能看到结果。

之后每天由 Worker 自动领。同一账号重复扫码是幂等的：只更新凭证，不新增条目，也**不占加号额度**；换设备、清缓存后重新扫一次自己的账号即可恢复。

管理员用口令登录后，页面直接进入 **管理** 页（看全部账号、删号、调游客配额、看日志），不再有「我的」页。

## 每日签到规则

- **听歌领取**：每天 1 次；返回 `130012` 表示今天早已领过，按「今日已领」记，不算失败。
- **看广告领取**：每天最多 8 次；返回 `30002` 表示次数用光，正常收尾。
- **节奏**：每跳每个账号领 1 次，约 40 分钟领满；请求之间不 sleep，单次调用几秒结束。
- **轮转**：同时到点的账号按「上次领取时间」由旧到新排，账号多了也不会总有几个排在队尾。
- **凭证失效**：听歌一失败就顺手验一次凭证，确认废了立刻标「需重新扫码」，不做无意义重试。
- **token 续期**：每周日自动用 `login_by_token` 换一次新凭证并重新加密。
- **重复跑安全**：当天已领过的账号再跑只会得到「已领」，不会重复计数，也不会把状态改坏。

## 每个账号单独的签到时间

默认 00:00 起就自动领。想让它在你起床之后再跑：

- **入口**：管理页每行右侧的「每日 00:00」按钮选时间；列表头的「统一时间」一次改全部。
- **行为**：到点前 Cron 不碰这个账号，卡片显示「今日待签」；到点后自动推进。
- **兜底**：管理页「立即签到」与 `/internal/sign` 不受时间限制，可随时手动补。
- **注意**：设在 23:00 之后，实际会顺延到次日 00:00 的第一跳。

## 运行日志

管理页右上角「运行日志」打开窗口，把三件事放在一起：

- **签到情况**：每轮领取记一条 —— 推进了几个账号、本轮领到几次，下一行列每个账号的当日进度。
- **设置与操作**：改签到时间、调游客配额、加号、删号、口令连续错误被锁，都会留一条。
- **运行情况**：顶部四个数字（今日已签 / 账号总数 / 今日领满 / 凭证失效）+ 状态标签（定时任务最近跳动、版本、今日领取次数、游客配额、定时账号数、凭证加密方式）。

日志存在 KV 的 `oplog` 键，**只保留最近 120 条**，开窗时每 30 秒自动刷新。为了不吃满免费额度，定时任务只在**真干活**时写日志，另外每小时写一次心跳（`cron:beat`）用来判断「定时任务还活着」。

## 登录、身份与权限

| | 游客 | 管理员 |
|---|---|---|
| 进入方式 | 点「游客登录」，直接进 | 口令登录（`ADMIN_TOKEN`，部署时通过 `wrangler secret put` 设置，不要使用示例弱口令） |
| 能看到 | 自己扫码验证过的账号 | 全部账号 |
| 能加号 | 可以，受配额限制 | 可以，不受限 |
| 能删号 | 不能 | 可以 |
| 能改配额 / 签到时间 / 看日志 | 不能 | 可以 |

**身份怎么认**：不靠 IP、不靠设备，靠酷狗账号本身。扫码成功后 Worker 下发 HttpOnly Cookie，会话里只存「已验证过的 userid 列表」，`userid` 由酷狗接口返回、前端无法伪造。会话 30 天，剩余不足 15 天自动续期。

**防刷**：扫码识别身份不占加号额度，但**加入签到**才真正占用额度 —— 默认每个 IP 每天 3 次、累计 2 个不同账号（0–50 可调，按 Cloudflare 看到的客户端 IP 计，换浏览器不重置），另有单 IP 每天 20 次的扫码上限。管理员口令连续错 3 次锁定 10 分钟。

**退出登录**：只在「我的 / 管理」页右上角，二次确认；服务端写独立注销标记，旧 Cookie 判为无效，刷新不会回到账号页。

## 部署自己的实例

需要 Cloudflare 账号 + 一个 KV 命名空间。

```bash
cd web
npm install
npx wrangler login
npx wrangler kv namespace create STATE        # 把返回的 id 填进两份 wrangler 配置

# 密钥：Pages 与 Worker 必须用同一把 ACCT_KEY，否则解不开同一份凭证
npx wrangler secret put ADMIN_TOKEN           # 管理员口令
npx wrangler secret put SYNC_TOKEN            # 内部接口令牌
npx wrangler secret put ACCT_KEY              # 32 字节 base64，加密账号 token
npx wrangler pages secret put ACCT_KEY --project-name <你的 pages 项目名>

npx wrangler deploy -c wrangler.worker.toml                          # Worker + 5 分钟 Cron
npx wrangler pages deploy --branch main --commit-dirty=true          # 网页入口
```

> `ACCT_KEY` 不配也能跑（用 `ADMIN_TOKEN` 派生），但换 `ADMIN_TOKEN` 就等于换密钥，已有凭证会全部解不开，需要重新扫码。装了就别乱改。

更新时改 `web/src/index.js` 里的 `APP_VERSION`，页面会自动发现版本变化并带 `?v=` 重新加载，用户不用手动清缓存。

## 仓库结构

```
web/
  src/index.js          Worker 入口：路由、签到引擎、会话、加密、日志
  src/kugou.js          酷狗接口封装（签名、参数、请求）
  src/signin.js         听歌领取 + 广告领取的具体流程
  src/md5.js            接口签名用的 md5
  public/index.html     单文件前端（看板 / 我的 / 管理 / 弹窗 / 日志）
  public/_headers       静态资源缓存头
  public/icon.png       图标
  wrangler.worker.toml  Worker 配置（Cron、KV 绑定、assets）
  wrangler.toml         Pages 配置
  functions/[[path]].js Pages 的 API 转发到 Worker
  README.md             架构、KV 键、完整接口表（开发向）
docs/                   本文档用的界面截图
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/session` | 当前身份 + 可见账号 + 公共统计 |
| POST | `/api/auth` | 管理员口令校验（连续失败锁定） |
| POST | `/api/qr/new` | 生成登录二维码（返回 key + SVG） |
| GET | `/api/qr/status` | 轮询扫码状态；成功时下发 Cookie + 一次性凭证 |
| POST | `/api/commit` | 用一次性凭证把账号加入签到（加密入库并先签一次） |
| GET | `/api/accounts` | 账号元数据：管理员全部，游客仅自己验证过的 |
| POST | `/api/remove` | 删除账号（仅管理员） |
| POST | `/api/logout` | 退出登录（写注销标记 + 清 Cookie） |
| GET/POST | `/api/guest-config` | 游客配额读写（仅管理员） |
| POST | `/api/schedule` | 设置每日签到时间（单账号 / 全部） |
| GET | `/api/logs` | 运行日志 + 运行概览（仅管理员） |
| POST | `/internal/sign` | 手动/自检签到（`Bearer SYNC_TOKEN` 或 `X-Auth: 管理员口令`） |
| POST | `/internal/import` | 一次性导入外部 token 列表（迁移用） |

细节见 [`web/README.md`](web/README.md)。

## 免费额度能撑多少账号

Cloudflare 免费版 Worker 每天 10 万请求、每请求 10ms CPU、单请求 50 个子请求，KV 每天 10 万读 / 1000 写，Cron 最多 5 个触发器/账号。

本项目每轮「有活」的一跳写 3 次 KV（`accounts`、`oplog`、`cron:last`），加上每小时心跳，理论上限约 **300 个账号**；日常用 **100 个以内**很宽松。真正先撞的通常是 KV 每天 1000 次写入，而不是请求数。

## 常见问题

**某天没签到？** 看管理页日志里「定时任务」标签是不是刚跳过；也可以在「管理」页点「立即签到」，或用 `/internal/sign` 手动跑一次看返回。

**账号显示「需重新扫码」？** 酷狗登录态失效，在「我的」页扫一次该账号即可恢复，不影响其他账号。

**换设备 / 清缓存后看不到账号？** 身份就是酷狗账号本身，重新扫一次自己的账号就恢复，不占加号额度。

**打不开 `*.workers.dev`？** 该域名在部分运营商被污染，开浏览器安全 DNS（DoH）或直接用 `your-worker.example.com`。

**页面还是旧版？** 页面会自检版本号并自动重载；实在不行强制刷新一次（`Ctrl+F5`）。

## 免责声明

> [!IMPORTANT]
>
> 1. 本项目仅供学习使用，请尊重版权，请勿利用此项目从事商业行为及非法用途。
> 2. 使用过程中可能产生版权数据，本项目不拥有其所有权；请在使用后 24 小时内清除。
> 3. 因使用本项目产生的任何直接或间接损害（包括但不限于商誉损失、停工、设备故障），由使用者自行承担。
> 4. **禁止在违反当地法律法规的情况下使用本项目**。
> 5. 音乐平台不易，请支持正版。
> 6. 本项目仅用于技术可行性探索，不接受任何商业合作及捐赠。
> 7. 如官方平台认为本项目不妥，可联系移除。

## 致谢

- [@MakcRe](https://github.com/MakcRe) 的 [KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi)：接口与签名算法的参考实现（`web/src/kugou.js`、`web/src/signin.js` 据此改写）
- [@itfw](https://github.com/itfw)：二维码显示问题的解决方案
