# 网页控制台（Cloudflare Pages / Worker 双入口）

> 当前部署仓库：`qvq9999/kgcheckin-auto`（独立仓库，非 fork）；GH_REPO 在 `web/wrangler.toml` 与 `web/wrangler.worker.toml` 中同步维护。

**主入口（推荐）**：`https://kgcheckin-console.pages.dev`
备用入口：`https://kgcheckin-web.your-subdomain.workers.dev`

两个入口跑的是同一份 `src/index.js`，共用同一个 KV 命名空间，数据完全一致。
之所以保留两个：`*.workers.dev` 在部分运营商会被 DNS 污染（详见「常见问题」），
Pages 走 `*.pages.dev` 更稳，可互为备份。

手机上打开 → 点「酷狗扫码登录」→ 弹窗里用酷狗 APP 扫码 → 扫码成功进入签到看板，只看到自己账号的签到状态；
账号还没加入时点「加入自动签到」，凭证经 Actions 落库到仓库的 `USERINFO` → 每天定时签到。
管理员用口令登录，能看到全部账号、删除账号、调整扫码用户配额。

**电脑和手机是同一份页面**，靠媒体查询切换版式：≤999px 用底部胶囊导航的单列移动版式；
≥1000px 换成整高左侧栏 + 顶部蓝色状态条 + 宽内容区（看板概览横向铺开、我的/管理左右双栏），
1000–1199px 这类窄屏自动把双栏落成单栏，不会挤成一团。

> 配置文件约定：`wrangler.toml` 是 **Pages** 配置（Pages 只认这个文件名，不能用 `-c` 指定别的）；
> Worker 配置在 `wrangler.worker.toml`，部署时用 `-c` 显式指定。

## 安全边界（重要）

页面**只做三件事**：

1. 扫码获取酷狗登录凭证，交给 Actions 落库；
2. 读取 Actions 上报的账号元数据并展示；
3. 管理员口令下，触发固定的 `删除账号.yml` 删除某个账号。

页面对仓库**没有任何修改配置的能力**：没有写 Secret、改 workflow、改仓库设置的接口。
唯一对 GitHub 的写操作是「触发一次固定的 workflow」，凭证经 KV 一次性队列交给 Actions。

## 身份与权限

身份来自**酷狗扫码**，不依赖 IP，也不依赖设备：

- **扫码用户**：扫码成功后 Worker 下发 HttpOnly Cookie（`kg_sess`），会话里只存「已验证过的 userid 列表」和昵称，
  **不存任何酷狗 token**。`userid` 由酷狗接口直接返回，前端无法伪造，所以谁能看到哪个账号，
  完全取决于他能不能登录那个酷狗账号。
- **管理员**：口令登录（环境变量 `ADMIN_TOKEN`），看全部账号、可删除、可调配额；管理员同时也可以扫码，两者并存。
- **未登录**：只能看到不含任何账号细节的公共统计（几个账号在签到 / 今日已签 / 待签到 / 异常）。

| 身份 | 能做什么 |
|---|---|
| 未登录 | 只看公共统计数字；可生成二维码准备登录 |
| 扫码用户 | 只看**自己扫码验证过**的账号（昵称 / 状态 / VIP 到期）；扫码确认身份；把自己的账号加入自动签到；「我的」页看当前账号资料（头像 / 等级 / 听歌时长）并管理多个账号 |
| 管理员 | 全部账号 + 「管理」页（第 2 个标签）删号 + 调整扫码用户配额；数据总览留在签到看板，管理页不重复 |

**「认领查看」与「加入签到」是两件事**：

| 动作 | 需要什么 | 占配额吗 | 改 USERINFO 吗 |
|---|---|---|---|
| 扫码确认身份（认领查看） | 只需 userid | 不占 | 不改 |
| 加入自动签到 / 更新登录凭证 | 需要 token（一次性凭证，10 分钟） | 新增才占 | 改，走 commit → Actions |

这样换设备、清缓存后重新扫码找回自己的账号，不会消耗加号额度，也不会把 token 重写一遍。

**换网络 / 换设备**：

- 换网络：Cookie 不变，账号照常显示。
- 换设备或清缓存：重新扫码即可恢复——身份是酷狗账号本身，不依赖设备。会话有效期 30 天，
  剩余不足 15 天时自动续期（每次访问最多写一次 KV）。

**扫码用户加号配额**（按 Cloudflare 看到的客户端 IP 计，换浏览器不影响计数）：

| 限制 | 默认 | 说明 |
|---|---|---|
| 每日加入次数 | 3 次/天 | 按北京时间零点切日；重复扫已有账号只更新凭证，不扣额度 |
| 同一 IP 累计账号 | 2 个 | 换浏览器、清缓存都不重置；管理员不受此限 |
| 每日扫码次数 | 20 次/天 | 防刷固定值，只限制「扫码确认身份」，管理员不计数 |

前两个数值**由管理员在「账号管理 → 扫码用户权限」面板里可视化调整**（步进器 + 快捷预设，范围 0–50，保存后立即生效；
设为 0 即完全禁止扫码用户加入新账号）。扫码用户读不到也改不了：`GET/POST /api/guest-config` 对非管理员返回 403。
扫码页会实时显示「今日还可加入 N/M 次 · 本网络已加 X/Y 个账号」，用完后会被 429 拦下并说明原因。

KV 键：

| 键 | 内容 | 生命周期 |
|---|---|---|
| `accounts` | 账号元数据（昵称 / 状态 / VIP 到期 / 谁加的 / 认领记录），**不含 token** | 长期 |
| `gsess:<会话 id>` | 身份会话：已验证的 userid 列表 + 昵称 + 各账号资料（头像 / 等级 / 听歌时长，**不含 token**） | 30 天，滑动续期 |
| `gsessrev:<会话 id>` | 注销标记：退出登录时写入，读会话时先看它 | 30 天 |
| `sess:<id>` | 一次性扫码凭证（含 token），只用于「加入签到」 | 10 分钟 |
| `pending:<id>` | 待 Actions 领取的凭证 | 10 分钟，领取即删 |
| `guestcfg` | 管理员配置的配额 | 长期 |
| `addday:<ip>:<日期>` | 该 IP 当日加入次数 | 2 天 |
| `addacct:<ip>` | 该 IP 加过的账号 | 长期 |
| `claimday:<ip>:<日期>` | 该 IP 当日扫码次数 | 2 天 |

**登录限流**：管理员口令同一 IP 连续输错 3 次锁 10 分钟（KV 计数，`expirationTtl` 自动过期）。
扫码用户不参与限流，也不会产生失败计数。

**退出登录**：只保留一个入口，固定在「我的 / 管理」页的页头右上角（签到看板不放退出按钮，避免误点）；
扫码用户与管理员是同一套按钮（图标 + 「退出」），功能和外观完全一致，都要二次确认；管理员退出时会连管理员权限一起退出。
确认后服务端做两件事——写一条独立的注销标记 `gsessrev:<会话 id>`，并把原会话键改写成「已注销」（1 小时后自然过期），
同时清掉 Cookie（属性与下发时完全一致），响应里还带 `Clear-Site-Data: "cookies"` 兜底。
读会话时**先看注销标记**，所以就算 KV 的写入/删除还没在全球生效、浏览器也留着旧 Cookie，
旧会话照样被判为未登录，不会出现「退出后刷新又回到账号页」。
前端退出后还会再问一次 `/api/session` 复核：服务端仍认为你在线时，会带 `?logout=1` 跳一次再注销一遍并强制停在登录页，
而不是直接切到登录页假装已退出。自定义确认框没显示出来时会退回浏览器原生确认框，不会出现「点了没反应」。

`GH_PAT` 目前复用了仓库的 classic 令牌（repo + workflow 权限）。如要收紧，换成
**细粒度令牌、仅本仓库、只给 Actions 读写**后执行 `wrangler secret put GH_PAT` 即可，代码不用动。

## 部署 / 更新

```bash
cd web
npm install      # 若卡在 workerd 下载，加 --registry=https://registry.npmmirror.com
npx wrangler login
npx wrangler kv namespace create STATE      # 仅首次，把 id 填进两份配置文件
```

**Pages（主入口）**

```bash
npx wrangler pages project create kgcheckin-console --production-branch main   # 仅首次
npx wrangler pages secret put ADMIN_TOKEN  --project-name kgcheckin-console
npx wrangler pages secret put SYNC_TOKEN   --project-name kgcheckin-console
npx wrangler pages secret put GH_PAT       --project-name kgcheckin-console
npx wrangler pages deploy --project-name kgcheckin-console --branch main --commit-dirty=true
```

**Worker（备用入口）**

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put SYNC_TOKEN
npx wrangler secret put GH_PAT
npx wrangler deploy -c wrangler.worker.toml
```

> 旧的 `ACCESS_TOKEN`（通用口令）已不再使用，代码里不再读取；留在 Cloudflare 上不影响运行，可自行删除。
> Pages 改完密钥要**重新 deploy** 才生效；Worker 改密钥即时生效。

> 每次发版请顺手改 `src/index.js` 里的 `APP_VERSION`（如 `2026-12-14-b`）：`/api/session` 会把它下发给页面，
> 页面发现与本地记的版本不同就带 `?v=` 重新加载，绕开浏览器缓存。`public/_headers` 已把首页设为不缓存。

仓库侧 Secrets（Settings → Secrets and variables → Actions）：

| Secret | 值 |
|---|---|
| `SYNC_URL` | `https://kgcheckin-console.pages.dev`（两个入口共用同一 KV，填哪个都行） |
| `SYNC_TOKEN` | 与两边的 `SYNC_TOKEN` 完全一致 |

## 登录流程与扫码窗口

- 登录页点「酷狗扫码登录」→ 扫码窗口直接盖在登录页上；点右上角 × 关掉仍停在登录页（点空白处、按 Esc 都不关）
- 扫码成功 → 进入签到看板，结果卡显示在看板顶部：账号已在列表里就只提示已登录，账号不在列表就给「加入自动签到」
- 已登录时在「我的」页点「继续添加账号」→ 扫码窗口盖在当前页上，扫码成功后留在「我的」页管理多个账号
- 未登录不会进入主区（没有底部导航，也没有「我的」页）
- 账号资料（头像 / 等级 / 听歌时长 / 听歌值）在扫码成功时由 Worker 抓取并存进会话；任一接口失败都不影响登录，页面会提示重新扫码刷新

## 工作流程

```
手机网页 ──扫码──> Worker ──触发──> 快捷添加账号.yml
                   ↑                    │
                   └──一次性领取凭证─────┘
                                        │
                                合并写入 USERINFO
                                        │
                                回传账号元数据 ──> KV ──> 网页展示
```

- 扫码成功只下发会话 Cookie；token 只在用户点「加入自动签到」之后才进入一次性队列
- 凭证只在 Worker 与 Actions 之间流转，**不回传浏览器**
- 领取是一次性的，先删后返回
- 账号列表在「签到」或「添加」之后更新，所以「今日已签」与「VIP 到期」以最近一次运行为准

## 新增账号后立即签到

加入成功后，「快捷添加账号」这个 run 会连做三件事：

1. 把账号合并进 `USERINFO`（已存在则更新 token）；
2. **立刻只给这一个账号签到**（`ONLY_USERID` 过滤，其他账号不参与）；
3. 把该账号的签到结果单独回传，页面轮询显示进度。

隔离机制：`main.js` 在单账号模式下只遍历目标账号，回写 `USERINFO` 时用的仍是完整列表；
KV 按 userid 合并，只覆盖自己那一条。所以其他账号的签到记录不会被改写或清零。

时间预期：领取 VIP 每成功一次间隔 30 秒，最多 8 次 —— 单账号通常 40 秒~1 分钟出结果，
领满 8 次约 4 分钟，所以该 workflow 的 timeout 设为 15 分钟，页面最多等 6 分钟。

当天已签过的账号再跑会返回"已领取"，标记 `note=already`，显示「今日已领」而不是失败。

## 常见问题

**扫码后看板是空的**：说明你验证过的账号还没加入自动签到。看板会列出「已验证但还没加入签到」的账号，
重新扫码后点「加入自动签到」即可。

**换设备 / 清缓存后看不到账号**：身份不依赖设备，重新扫一次你之前的账号即可恢复。

**退出登录后刷新又回到账号页**：旧版本只靠 `KV delete` 注销，删除全球生效有延迟、Cookie 也可能没清掉，
于是刷新时旧会话仍然有效。现在退出时会写独立的注销标记，旧 Cookie 也会被服务端直接判为无效（见「身份与权限 → 退出登录」）。
如果点退出后仍停在账号页，说明注销请求没成功；现在页面会自动带 `?logout=1` 再注销一遍并停在登录页，必要时再点一次即可。

**某个账号显示「需重新扫码」**：它的酷狗登录凭证失效了。重新扫这个账号，页面会给「更新登录凭证」按钮，
点一下就刷新并立即重新签到（属于重复账号，不占加号额度）。

**某些网络打不开 `*.workers.dev`**：该域名在国内部分运营商会被 DNS 污染（解析到无关 IP）。
浏览器开「安全 DNS / DoH」通常能正常访问；换网络或改用 Pages 入口也可以。
这属运营商层面的问题，与部署无关。

## 本地调试

```bash
cd web
cp .dev.vars.example .dev.vars   # 填本地测试值；不填 GH_PAT 就不会触发任何真实 workflow
npx wrangler dev -c wrangler.worker.toml
```

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/session` | 当前身份（`admin` / `user` / `null`）+ 已验证账号（含资料）+ 公共统计 + `version`（页面版本自检用）；会顺带续期会话 |
| POST | `/api/auth` | 管理员口令校验；错误限流 |
| POST | `/api/qr/new` | 生成二维码（key + SVG） |
| GET | `/api/qr/status` | 查询扫码状态；成功时下发会话 Cookie，并返回一次性 `sessionId`、`inList`、`needsRelogin`、该账号资料 `profile` |
| POST | `/api/commit` | 用一次性凭证入队 + 触发 Actions；返回 `existed` 与配额快照 |
| GET | `/api/accounts` | 账号元数据：管理员全部，扫码用户只看自己验证过的（未登录 401） |
| POST | `/api/remove` | 删除账号（仅 admin）→ 触发 `删除账号.yml` |
| POST | `/api/logout` | 退出扫码登录（写注销标记 + 把会话改写成已注销 + 清 Cookie） |
| GET/POST | `/api/guest-config` | 扫码用户配额（仅 admin，非管理员 403） |
| GET | `/internal/pending` | Actions 领取凭证（Bearer SYNC_TOKEN） |
| POST | `/internal/sync` | Actions 上报账号状态（Bearer SYNC_TOKEN） |
| POST | `/internal/remove` | Actions 删完 USERINFO 后清 KV 那一条（Bearer SYNC_TOKEN） |

## 删除账号

`USERINFO` 是只写 Secret，Worker 读不到内容，所以删除必须在 Actions 里做：

```
页面「账号管理」→ 二次确认 → POST /api/remove（校验 admin）
  → 触发 删除账号.yml
  → removeAccount.js 读出 USERINFO、过滤掉该 userid、写回（允许写空数组 []）
  → POST /internal/remove 清掉 KV 里那条元数据
  → 页面轮询到那一行消失（约 15–40 秒）
```

保护：有任务在跑（快捷添加 / 签到）时接口直接返回 409；两个会写 `USERINFO` 的 workflow
共用 `concurrency: userinfo-write` 串行执行，避免并发 read-modify-write 互相覆盖。

管理页每行还会显示**来源**（管理员添加 / 扫码用户添加）和**认领记录**（被扫码认领几次、最近一次），
方便判断某个账号是谁加的、谁在看。

## 重复扫码同一个账号

不改任何代码就已经是幂等的：`upsertUser` 命中已有 userid 时只更新 token，不新增条目。

页面会区分三种情况：

- 账号已在列表、状态正常 → 「已确认身份」；从登录页扫进来的直接进签到看板（已在看板上时不再显示「查看签到看板」按钮）；
- 账号已在列表但凭证失效 → 给「更新登录凭证」按钮；
- 账号不在列表 → 给「加入自动签到」按钮（这一步才占配额、才触发 Actions）。

适用场景：cookie/token 过期后重新扫码、换了设备重新登录、误扫一次——都会走更新而不是重复插入。
