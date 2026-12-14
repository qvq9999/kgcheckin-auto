# 酷狗签到

酷狗概念 VIP 的每日自动签到与领取，**整条链路只跑在 Cloudflare 上**：Worker 自己定时、自己持有加密后的登录凭证、自己签到，附一个手机 + 电脑都能用的网页控制台。

- 仓库：`https://github.com/qvq9999/kgcheckin-auto`（独立仓库，非 Fork）
- 网页控制台：`https://your-worker.example.com`（备用 `https://kgcheckin-console.pages.dev`、`https://kgcheckin-web.your-subdomain.workers.dev`）

## 它是怎么跑的

```
Cloudflare Worker Cron（*/5，每 5 分钟）
        │
        ▼
 runSigninTick ──► 音频领取 1 次 + 看广告领取 1 次 ──► 结果写回 KV
        │                                      │
        └── token 用 AES-GCM 加密存在 KV 里 ◄───┘
                        │
                    网页控制台展示
```

没有 GitHub Actions、没有 `USERINFO` Secret、没有 PAT、没有 workflow 文件。签到、加号、删号全部在 Worker 内部完成。

**为什么从 Actions 搬过来**

| | GitHub Actions（旧） | Cloudflare Worker（现在） |
|---|---|---|
| 触发准点 | 自带 schedule 常延迟数小时，只能靠外部 cron 发 dispatch | Cron 每 5 分钟一跳，误差以分钟内计 |
| 加号生效 | 扫码 → 排 workflow → 改 Secret，等几十秒到几分钟 | 直接写 KV，当场签一次，页面几秒内看到结果 |
| 删号生效 | 触发 workflow 改写 Secret 再回调 | 直接删 KV 那一条，立刻消失 |
| 凭证存放 | 加密 Secret（Worker 读不到，只能间接改） | KV 里 AES-GCM 密文，页面和接口都拿不到明文 |
| 维护成本 | 仓库要保活、fork 会被限流、PAT 会过期 | 无；代码在 Worker 里，配置只有几个变量 |

## 每日签到怎么算的

- **听歌领取**：每天 1 次，`status=1` 成功；返回 `130012` 表示今天早已领过，按「今日已领」记，不算失败；
- **看广告领取**：每天最多 8 次，返回 `30002` 表示次数用光，正常收尾；
- **节奏**：Cron 每 5 分钟一跳，每跳每个账号领 1 次 → **约 40 分钟领满 8 次**。请求之间不 sleep，单次调用几秒内结束，不会撞到 Worker 的时长上限；
- **token 续期**：每周日自动调 `login_by_token` 换一次新 token 并重新加密入库；
- **凭证失效**：听歌一失败就顺手验一次凭证，确认 token 废了立刻标「需重新扫码」，不用等多次重试；
- **当天可重复跑**：已领过的账号再跑只会得到「已领」，不会重复计入，也不会把状态改坏。

## 快速开始（网页端）

1. 打开网页，点「游客登录」即可进入（无需口令）；
2. 在「我的」页点「添加账号」扫码 → 窗口里用酷狗音乐 APP 扫码确认；
3. 扫码成功后可点「加入签到」，凭证加密入库并**当场签一次**，几秒内显示「今日已签」；
4. 之后每天由 Worker Cron 自动领，页面能看到 `今日已领 n/8` 的进度。

同一账号重复扫码是幂等的：只更新凭证，不新增条目。换设备、清缓存后重新扫一次自己账号就能恢复，**扫码确认身份不占加号额度**。

管理员用口令登录后，「我的」页变成「管理」页：看全部账号、删号、调游客配额。

## 网页控制台

- **按人隔离**：游客扫码登录后只看得到自己验证过的账号；管理员看全部
- **「我的」页**：头像 / 昵称 / 等级 / 听歌时长 / VIP 到期 / 听歌值进度，集中管理多个账号；点「继续添加账号」才弹二维码
- **「管理」页**（管理员）：全部账号（状态 / VIP / 来源 / 认领记录 / 今日领取进度）+ 一键删号 + 游客配额可视化调节
- **登录**：游客登录是主入口（点一下直接进）；管理员登录收在下方小入口。二维码都在弹窗里，只有点 × 才关
- **状态**：`今日已签` / `今日已领` / `待签到` / `签到失败` / `需重新扫码`
- **版式**：≥1000px 用整高左侧栏 + 宽内容区（看板概览横向铺开、我的/管理双栏），≤999px 用底部胶囊导航的单列移动版式
- **版本自检**：页面发现服务端版本号变了会自动带 `?v=` 重新加载，不用手动清缓存
- 退出登录只在「我的 / 管理」页右上角，二次确认；服务端写独立注销标记，刷新不会回到账号页

**身份怎么认的**：不靠 IP、不靠设备。扫码成功后 Worker 下发 HttpOnly Cookie，会话里只存「已验证过的 userid 列表」，
`userid` 由酷狗接口返回、前端无法伪造——谁能看到哪个账号，取决于他能不能登录那个酷狗账号。会话 30 天，剩余不足 15 天自动续期。

**加号配额**：每个 IP 每天最多 3 次加入、累计最多 2 个不同账号（按 Cloudflare 看到的客户端 IP 计，换浏览器不重置）；
重复扫已有账号只更新凭证不扣额度。两个数值在「管理 → 游客配额」面板里可视化调整（0–50），另有单 IP 每天 20 次的扫码防刷上限。

## 部署自己的实例

需要 Cloudflare 账号 + 一个 KV 命名空间。

```bash
cd web
npm install
npx wrangler login
npx wrangler kv namespace create STATE        # 把返回的 id 填进两份 wrangler 配置

# 两条 Web Crypto 密钥（Pages 与 Worker 必须一致，否则解不开同一份凭证）
npx wrangler secret put ADMIN_TOKEN                       # 管理员口令
npx wrangler secret put SYNC_TOKEN                        # 内部接口令牌
npx wrangler secret put ACCT_KEY                          # 32 字节 base64，用于加密账号 token
npx wrangler pages secret put ACCT_KEY --project-name kgcheckin-console

npx wrangler deploy -c wrangler.worker.toml               # Worker + 5 分钟 Cron
npx wrangler pages deploy --branch main --commit-dirty=true  # 网页入口
```

> `ACCT_KEY` 不配也能跑（会用 `ADMIN_TOKEN` 派生一把），但换 `ADMIN_TOKEN` 就等于换密钥，
> 已有凭证会全部解不开，需要重新扫码。装了就别乱改。

## 内部接口（运维用）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/internal/sign` | 手动推进一轮签到。`{"dry":1}` 只校验凭证；`{"userid":"…","max":2}` 指定账号和领取次数。Bearer `SYNC_TOKEN` 或管理员口令 |
| POST | `/internal/import` | 一次性把外部 token 列表加密导入（迁移用），Bearer `SYNC_TOKEN` |

其余接口见 [`web/README.md`](web/README.md)。

## 常见问题

**某天没签到？** 看 Cloudflare 里 `kgcheckin-web` 的 Cron 是否还在，或调用 `/internal/sign` 手动跑一次看返回。

**账号显示「需重新扫码」？** 酷狗登录态失效，在「我的」页扫一次该账号即可恢复，不影响其他账号。

**换设备 / 清缓存后看不到账号？** 身份是酷狗账号本身，重新扫一次自己的账号就恢复，不占加号额度。

**退出登录后刷新又回到账号页？** 已修复：退出时服务端写独立注销标记，旧 Cookie 直接判为无效。

**打不开 `*.workers.dev`？** 该域名在国内部分运营商被 DNS 污染，开浏览器「安全 DNS / DoH」或改用 `your-worker.example.com`。

**仓库里 `main.js`、`utils/`、`api/` 还在？** 那是迁移前 GitHub Actions 版本的运行时代码，已不再被任何流程调用，仅作为算法参考保留。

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

- 感谢 [@MakcRe](https://github.com/MakcRe) 提供 [KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi) 源代码（接口与签名算法参考）
- 感谢 [@itfw](https://github.com/itfw) 提供二维码显示问题的解决方案