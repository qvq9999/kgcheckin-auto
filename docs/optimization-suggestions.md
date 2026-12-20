# 酷狗签到项目 · 复审与优化建议

- 复审日期：2026-12-20
- 范围：`web/src/index.js`、`web/src/kugou.js`、`web/src/signin.js`、`web/src/md5.js`、`web/public/index.html`、`web/public/_headers`、wrangler 配置、README
- 方式：只读静态复核（逐条回查行号 + 调用链追踪）+ 用 Node 跑 `md5.js` 的 8 组标准向量（全部一致）
- **本轮未修改任何代码，也未对线上发任何请求**。以下结论均为静态证据；标注「待确认」的项需要运行时复现或上游返回才能定论。

## 实施状态（2026-12-20 晚更新）

已按本文档修复并部署（版本 `2026-12-20-c`）：

- **P0**：P0-1 `isPending` 共用谓词、P0-2 `latestRun.conclusion` 真实聚合、P0-3 `/api/schedule` 响应按角色裁剪。
- **P1**：P1-1 广告领取 51002、P1-2 `/internal/sign` 子请求封顶、P1-3 `mutateAccounts` 统一账号锁、P1-4 `lastManualAt`、P1-5 `readState` 损坏抛错、P1-6 删掉 `fetchJson` 的 http 回退。
- **P2/加固**：P2-2 非管理员风控冷却、P2-3 头像域名白名单、P2-4 扫码接口进程内限速、`timingSafeEqual` 先哈希固定长度比较、`randomString` 拒绝采样、前端清掉失效的 adminToken。
- **测试**：新增 `web/test/review-fixes.test.mjs`（13 项，`cd web && npm test`）。

未做（留作后续）：P2-1 的服务端计数范围调整（仅前端清了 stale token）、P2-5 计数器原子性（需 DO/D1）、P2-6 头像补拉节流、结构拆分、CSP/HSTS 等。

---

## 0. 复审结论摘要

上次报告列出 10 条「真实 Bug」、18 条「可优化点」。逐条回查后：

| 上次编号 | 上次结论 | 复审结果 |
|---|---|---|
| 1 | `scheduled()` 的 `due` 漏掉 risk 过滤 | ✅ 成立，**影响量需修正**（只白写 `cron:lock`，不写 `accounts`） |
| 2 | `latestRun.conclusion` 恒为 `success` | ✅ 成立 |
| 3 | `/api/resign` 30 秒限流用了 `lastAt` | ✅ 成立 |
| 4 | `only` 分支绕过风控冷却 | ✅ 成立（属设计取舍，见 P2） |
| 5 | `adminGuard` 失败计数有缝隙 | ⚠️ 部分成立，**影响面描述过强，已修正** |
| 6 | `readState` 损坏时读路径静默返回空列表 | ✅ 成立 |
| 7 | 前后端 `RELOGIN_RE` 不一致 | ❌ **撤回**：两边逐字一致 |
| 8 | `readData` 的 `error_code` 判定过严 | ❌ **撤回**：无实际问题 |
| 9 | `pickAvatar` 允许任意 https 域名 | ✅ 成立（安全加固项） |
| 10 | `refreshAccountAvatars` 并发写覆盖 | ⚠️ 部分成立，**改写为「整键读改写无 CAS」** |

另外，**上一轮漏报、本轮复核成立**的问题（详见第 2 节）：

| 编号 | 问题 | 级别 |
|---|---|---|
| N1 | `/api/schedule` 响应把**全站账号**的 userid/nickname/时间配置返回给普通扫码用户 | **P0** |
| N2 | 广告领取的 `51002` 没走风控状态，按普通失败累计 3 次后当天 `done` | P1（待确认上游是否会返回） |
| N3 | `/internal/sign` 不指定 userid 时 `limit: 20`，最坏可超 50 子请求上限 | P1 |
| N4 | `accounts` 整键读改写只有 `upsertAccount` 拿锁，其余 4 处写路径无锁 | P1 |
| N5 | `noteAdd` / `noteClaim` / `noteFailure` 计数是读后写，并发会少计 | P2 |
| N6 | `/api/qr/new`、`/api/qr/status` 没有限速（20 次/天只算「成功扫码」） | P2 |

上一轮有 3 处表述需要更正：

- **appendLog 的读次数算错**：每次 `appendLog` 只做 1 次 `get`（不是 120 次）。应是 288 次/天的 `get`，不是 34,560 次。
- **qrSvg 注入不成立**：`qrcode-generator` 的 `createSvgTag` 只输出数字坐标的 `<path>`，URL 文本不会进 SVG。
- **adminGuard 的「锁掉整个 IP、影响所有正常用户」说过头了**：正确口令走 `isAdmin` 在前，不受锁影响，且 `/api/auth` 成功会清失败计数；不带 `X-Auth` 头的普通访客也不计失败。

---

## 1. 已确认的问题（按优先级）

### P0-1 `scheduled()` 的 `due` 预判与真实执行过滤不一致（成立，影响量已修正）

- 证据：`web/src/index.js:1464-1466` 只过滤 `done` + `isDue`；真实执行 `web/src/index.js:1296-1300` 还多过滤 `risk && nextRetryAt > now`。
- 触发：某个账号今天 `done=false`、`risk=true`、`nextRetryAt` 在未来（51002 冷却 1 小时）。`due` 仍为 true。
- 后果（**修正后的量**）：每个 5 分钟 tick 都会去读 `cron:lock`、put 一次 `cron:lock`（TTL 270s，间隔 300s，几乎必过期），然后 `runSigninTick` 的 list 被过滤成空 → `results.length === 0` → 不调 `applyAccountPatches`、不写 `oplog`。**只白写 1 次 `cron:lock`**，不会写 `accounts` KV（上一轮多算了）。
- 量级：288 跳/天 × 1 次 put = **288 次 KV 写/天**，占免费版 1000 次写额度的约 29%，且会持续整个冷却期。违背「空跳只读不写」的设计。
- 建议改法：抽一个共用谓词，两处都调它，避免再次分叉。

```js
// 新增：scheduled() 的 due 判断与 runSigninTick 的过滤共用
function isPending(a, today, nowMin, nowMs) {
  if (a.checkin && a.checkin.date === today) {
    if (a.checkin.done) return false
    if (a.checkin.risk && Number(a.checkin.nextRetryAt || 0) > nowMs) return false
  }
  return isDue(a, nowMin, today)
}
```

- 验收：单测构造「仅 1 个 risk 冷却中的账号」的 state，断言 `scheduled()` 不产生任何 `put`（用假的 env 计数）。
- 工作量：S。

### P0-2 `latestRun.conclusion` 写死 `'success'`

- 证据：`web/src/index.js:2338`。前端 `web/public/index.html:3923-3926` 按 `conclusion` 渲染颜色/文案。
- 后果：**任何账号签到失败，顶部的运行状态标签仍然是绿色「自动领取」**。`conclusion` 这个名字也让人以为是真实结论。
- 建议：由当天结果真实聚合，例如：

```js
const todayFailed = state.accounts.some((a) => a.lastCheckin === today && a.ok === false)
const run = active
  ? { status: 'in_progress' }
  : { status: 'completed', conclusion: todayFailed ? 'failed' : 'success' }
```

- 验收：mock 一个 `ok:false, lastCheckin: today` 的账号，`/api/accounts` 的 `latestRun.conclusion === 'failed'`，页面 chip 显示「上次失败」。
- 工作量：S。

### P0-3（新）`/api/schedule` 响应泄漏全站账号给普通扫码用户

- 证据：`web/src/index.js:2108-2117` 的 `accounts` 是全量数组（只改目标账号），`web/src/index.js:2169-2177` 把整个数组都映射返回：`userid / nickname / checkinAt / checkinWindow`。非管理员分支（`2067-2072`）只校验「改的是不是自己的账号」，没有校验「返回哪些账号」。
- 触发：任意扫码用户（有自己的 kg_sess 会话）`POST /api/schedule`，body 带自己的 `userid` 与任意合法 `mode`。
- 后果：响应 `accounts` 数组包含**全站所有账号的 userid 与昵称**（以及各自的签到时间/随机时段）。违反 README「扫码用户只看到自己扫码验证过的账号」的承诺。昵称 + userid 是可识别信息。
- 建议：响应按角色裁剪：

```js
const visible = admin ? accounts : accounts.filter((a) => String(a.userid) === userid)
// ...
accounts: visible.map((a) => { /* 同上 */ })
```

前端 `saveSchedule` 只用 `res.accounts` 回写本地行（`web/public/index.html:3539-3546`），裁剪后普通用户只拿到自己那一行，仍能工作；管理员的 `all:true` 仍返回全量。
- 验收：用两个不同账号的扫码会话各调一次，断言普通用户响应的 `accounts.length === 1` 且只含自己。
- 工作量：S。

---

### P1-1（新）广告领取的 `51002` 没有走风控状态

- 证据：听歌分支有 51002 处理（`web/src/index.js:1084-1089`），广告分支的 `else` 是通用失败（`web/src/index.js:1147-1151`）：`ck.fails += 1`、不设 `ck.risk`、不设 `nextRetryAt`。之后 `if (!ck.risk && ck.fails >= FAIL_MAX) ck.done = true`（`1155`）。
- 后果（若上游 `claimVip` 返回 51002）：会被当作普通失败，累计 3 次后当天 `done`，**不再按小时重试**。这与团队定的「51002 专用风控状态、不混入普通失败」以及 README「系统也会每小时自动重试一次」相矛盾。
- 状态：**待确认**——目前没有 `claimVip` 返回 51002 的实测证据；这是防御性缺口，建议补齐。
- 建议：在广告分支加同样的 51002 分支，并 `break`：

```js
} else if (Number(r?.error_code) === 51002) {
  ck.risk = true
  ck.fails = 0
  ck.nextRetryAt = Date.now() + RISK_RETRY_MS
  ck.lastError = RISK_MSG
  break
}
```

- 验收：mock `claimVip` 返回 `{ status: 0, error_code: 51002 }` → 断言 `checkin.risk === true`、`done === false`、`nextRetryAt ≈ now + 1h`；下一次 cron 在到期前应跳过。
- 工作量：S。

### P1-2（新）`/internal/sign` 批量路径可能超 50 子请求上限

- 证据：`web/src/index.js:2441` 传 `limit: 20`；`maxClaims` 最高可到 8（`2440`）。每账号一次 tick 可能发：listenSong 1 + claimVip ×N + 失败时 checkAccount 1 + 收尾 vipDetail 1，周日还有 refreshLoginToken 1。
- 算账：`maxClaims=1` 时正常路径 20 账号 ≈ 40 fetch + KV 读/写/日志 ≈ 45；**周日加 20 次 token refresh → 65，超 50**。`body.max > 1` 时 20 账号 × 8 次 = 160 fetch，必超。`dry:true` 不分页地遍历 `state.accounts`（`2422-2438`）同理（每账号 1 次 fetch，300 账号 = 300 次）。
- 后果：Workers 抛「Too many subrequests」，整次调用失败，部分账号状态可能没写回（结果是在循环结束后才 `applyAccountPatches`）。
- 建议：批量路径的 limit 与 cron 一致封顶 8；`dry` 也按 `limit` 截断或分批；或加一个「子请求预算」计数器，接近 50 就停。不要只在注释里说「上限 8」。
- 验收：在 `wrangler dev` 下模拟 20 个账号调 `/internal/sign`，确认不抛子请求错误。
- 工作量：S。

### P1-3（新）`accounts` 整键读改写只有 `upsertAccount` 拿锁

- 证据：`accounts` 的写入点：`applyAccountPatches`（`1202-1224`）、`upsertAccount`（`1229-1276`，唯一用 `acquireAccountLock` 的）、`/api/remove`（`1990-1997`）、`/api/schedule`（`2120-2121`）、`patchAccountMeta`（`2503-2512`）。
- 后果：两条并发写路径都「读整数组 → 改 → 写整数组」时，后写的会覆盖先写的（丢更新）。典型：cron tick 的 `applyAccountPatches` 与 `/api/schedule`、`/api/remove`、`patchAccountMeta` 交错；甚至 `applyAccountPatches` 自己两次并发也可能互相覆盖。`/api/remove` 被覆盖时会把已删账号「复活」；`/api/schedule` 被覆盖时签到进度丢失。
- 另：`acquireAccountLock` 是 KV 上「写后隔 35ms 回读确认」，KV 本身最终一致（可能读到旧值），不是严格互斥；只能算缓解，不是线性化。
- 建议：
  1. 最小改动：把「读-改-写 accounts」收敛成一个 `mutateAccounts(env, mutator)` 帮助函数，统一 `acquireAccountLock`，并把 `/api/remove`、`/api/schedule`、`patchAccountMeta`、`applyAccountPatches` 都改走它（`applyAccountPatches` 的按 userid 合并逻辑挪进 mutator）。
  2. 治本：上 Durable Object（单实例串行，天然原子）或 D1（行级 UPDATE / 事务）。以目前约 300 账号的规模，DO 成本很低，还能顺带解决「KV 最终一致导致读到旧 state」。
- 验收：用 mock 延迟制造两条并发写，断言两条修改都保留；修前能复现丢更新。
- 工作量：M（最小改动）/ L（迁 DO/D1）。

### P1-4 `/api/resign` 的 30 秒防连点用了 `lastAt`

- 证据：`web/src/index.js:2209` 用 `prev.lastAt`；而 `signinStep` 每次都会 `ck.lastAt = Date.now()`（`1157`），Cron 也会更新它。
- 后果：用户点「补签」时若 Cron 恰好在 30 秒内跑过 → 429「刚刚才尝试过」，但用户自己没点过。反向（用户连点）其实已被前端 `resigning` 去重 + 单账号串行覆盖。
- 建议：单独记 `lastManualAt`（只在 `src === 'manual'` 时写），限流判它；或用一个 30 秒 TTL 的 KV 键 `resign:<userid>`。
- 验收：模拟 cron 刚更新 lastAt，再调 `/api/resign`，应允许；模拟用户 1 秒内连点两次，第二次应 429。
- 工作量：S。

### P1-5 `readState` 损坏时读接口静默返回空列表

- 证据：`readState` 损坏时返回 `{accounts: [], corrupt: true}`（`2472-2489`）。写路径都调了 `assertStateWritable`，但读路径 `/api/session`(1515)、`/api/qr/status`(1646)、`/api/logs`(2238)、`/api/accounts`(2310) 没有调。
- 后果：KV 的 `accounts` JSON 一旦损坏，页面会显示「还没有账号数据」的空列表（publicStats 也是 0），管理员会以为账号全没了；实际只是解析失败。
- 建议：读路径也判断 `state.corrupt` 并返回明确错误（500 + 「KV accounts 数据解析失败」），或在 `readState` 里直接 throw 让外层 catch 统一 500。
- 验收：mock `STATE.get('accounts')` 返回非法 JSON → 断言接口返回 500 且有明确 error，而不是空数组。
- 工作量：S。

### P1-6 `fetchJson` 在 https 失败时回退到 http（凭证明文）

- 证据：`web/src/kugou.js:250-267`：`[url, url.replace('https://','http://')]`，且 `init` 里带 `Cookie: token=...`、query 里也有 `token`（`getMyUserInfo` / `getGradeInfo`）。
- 后果：https 一旦失败（或返回非 JSON）就重试明文 http，token 走 query + Cookie 明文过网。
- 建议：删掉 http 回退，失败就报错重试（或只保留 https）。
- 验收：mock `fetch` 首次 throw，断言不会以 http 重试。
- 工作量：S。

---

### P2-1 `adminGuard` 的失败计数（**已修正影响面**）

- 证据：`whoami` 传 `countFailures: !session`（`286`）；`adminGuard` 在 `isAdmin` 失败且 header 非空时 `noteFailure`（`160-174`）。前端 `api()` 总是带 `X-Auth: adminToken`（`index.html:2082`）。
- 触发：管理员在别的设备/标签页改过口令后，旧标签页 `sessionStorage` 里的旧 token 仍在 → 该标签页的每个请求都被计入失败；3 次后 `lockedSeconds` 生效。
- **修正**：锁不影响正确口令——`adminGuard` 第一步就是 `isAdmin`，`/api/auth` 正确口令也会 `clearFailures` 并成功（`1540-1542`）。不带 `X-Auth` 头的普通访客也不会被计数。实际影响是：**持旧 token 的标签页会被 429，直到重新输入新口令**；共享同一 IP 的其它正常用户（无 X-Auth 头）不受影响。严重度从「中」降为「低」。
- 建议：只对真正提交口令的端点（`/api/auth`、`/api/admin-password`）或管理员专属端点计失败，`whoami` 这类读路径只校验不计数；前端在 `/api/session` 返回 `role:null` 且 `adminToken` 非空时顺手清掉 `sessionStorage`。
- 工作量：S。

### P2-2 `only` 分支绕过风控冷却

- 证据：`web/src/index.js:1292-1294` 的 `only` 路径不过滤 `risk && nextRetryAt > now`，`signinStep` 直接 `listenSong`。
- 现状：这是有意的「手动重试不受时间限制」（`1293` 注释、README）。但 51002 是风控，反复点补签可能加重风控。
- 建议：非管理员在风控冷却期内点补签时返回 429 并提示「请先在 App 完成验证，X 分钟后再试」；管理员保留强制重试。
- 工作量：S。

### P2-3 `pickAvatar` 允许任意 https 域名

- 证据：`web/src/kugou.js:154-157` 只检查 `^https?://`；前端 `index.html:2326` 直接 `img.src = url`；CSP 是 `img-src 'self' https: data:`（任意 https）。
- 建议：host 白名单（如 `*.kgimg.com` / `*.kugou.com`），不符就返回 `''`。
- 工作量：S。

### P2-4 `/api/qr/new`、`/api/qr/status` 没有限速

- 证据：`/api/qr/new`（`1624-1628`）无鉴权无限流；`/api/qr/status` 在 `status !== 4` 时直接返回（`1635-1637`），`CLAIM_DAILY_LIMIT` 只在成功扫码时 `noteClaim`（`1677`）。每 2.5 秒轮询一次，一个 QR 有效期 300 秒 ≈ 120 次上游 fetch。
- 建议：按 IP 给 `/api/qr/new`（如 10 次/分）和 `/api/qr/status`（如 60 次/分）加 KV 计数限速，或上 Cloudflare Rate Limiting 规则；文档里说明「20 次/天」是成功扫码数。
- 工作量：S。

### P2-5 `noteAdd` / `noteClaim` / `noteFailure` 是读后写

- 证据：`466-487`、`498-510`：`get` 计数 → `+1` → `put`。并发会少计（配额被绕过 / 失败计数不准）。
- 建议：改为 Durable Object / D1 原子自增；或至少用「写后回读 + 重试」缓解。
- 工作量：M。

### P2-6 `refreshAccountAvatars` 每次 `/api/accounts` 可能写整键

- 证据：`701-742` 找到缺头像账号就 `applyAccountPatches`（整键 put）。`avatarFetchedAt` 让每账号 24h 内只试一次，但每次请求最多 2 个，头像缺失多时持续写 `accounts`。再加上 `refreshSessionProfiles` 的 4 并发 × 2 fetch/账号，管理员一次刷新就可能十几个子请求。
- 建议：把「头像补拉」改成独立节流（isolate 内存时间戳）+ 每次最多 1 个；并考虑用独立 KV 键存头像，避免动整个 `accounts`。
- 工作量：S。

---

## 2. 上一轮需要撤回/更正的结论

| 上次说法 | 复审 |
|---|---|
| 前后端 `RELOGIN_RE` 不一致，前端漏了 `token 过期` | **撤回**：`index.js:529` 与 `index.html:2790` 的正则逐字一致。真正不同的是 `signin.js:245` 的 `authInvalid` 判定正则（更宽：`token 失效`、`登录(凭证)?已?失效`、`重新登录`），它只用于把上游 msg 归为凭证失效；之后写回的固定 `RELOGIN_MSG` 能被 `RELOGIN_RE` 命中，**不会造成状态误判**。 |
| `qrSvg` 的 URL 可能进 SVG 属性造成注入 | **撤回**：`qrcode-generator` 的 `createSvgTag` 只输出数字坐标的 `<path>`（node_modules/qrcode-generator/qrcode.js:495-555）；`alt/title` 未传，URL 文本不会进 SVG。仍建议改用 DOM API 插入（防御性），但不是注入点。 |
| `appendLog` 一天 288 × 120 = 34,560 次读 | **更正**：每次 `appendLog` 只有 1 次 `get` + 1 次 `put`（整个数组），所以是 288 次 get/天，不是 34,560。读额度压力小；成本在于每次 `JSON.parse` 最多 120 条（其中 `meta.users` 有逐账号明细）。 |
| adminGuard 会「锁掉整个 IP，影响该 IP 上所有正常用户」 | **更正**：正确 token 走 `isAdmin` 在前不受锁影响；`/api/auth` 成功会清失败计数；无 `X-Auth` 头的访客不计数。影响仅限持旧 token 的标签页。 |
| `due` 漏过滤会「每跳白写一次 accounts KV + 一次锁 put」 | **更正**：list 被过滤空 → 不调 `applyAccountPatches`、不写 oplog。只白写 1 次 `cron:lock`（288 次/天）。 |

其他小修正：

- 上次 #25「`ok: r.patch.ok !== false` 把空 patch 当成功」：确实存在，但 `logSignin` 还有 `partial`（`ok && fails>0`）兜底，所以日志文案仍会写「有失败尝试」；影响只是归类，降为 nit。
- 上次 #18/#23 关于 `innerHTML`：页面里另有 `num.innerHTML = <b>${m.adDone}</b>...` 等，值都是 `Number()` 过的数字，不是注入点；唯一 `data.svg` 也经上面核实安全。

---

## 3. 优化建议（不阻塞）

### 3.1 可测试性（最高杠杆）

仓库目前 **0 个测试文件**（`git ls-files` 已确认），而下面这些都是纯函数、且前后端各有一份实现：

| 函数 | 位置 | 为什么要测 |
|---|---|---|
| `md5()` | `web/src/md5.js` | 已用 Node 验证 8 组标准向量全部一致；建议把向量固化成测试 |
| `scheduleHash()` | 后端 `index.js:979` / 前端 `index.html:2761` | 两份必须算出同一个值，否则「页面显示的随机时间」和「实际执行时刻」不一致 |
| `randomTargetMinute()` | `index.js:992` / `index.html:2770` | 同上，前后端一致性 |
| `settleVipHours()` | `index.js:903` | 折算口径复杂（listen 1/2、quota、adDone 兜底） |
| `checkinVipHours()` | `index.html:2706` | 与后端同口径（建议前端直接读 `ck.vipHours`，只留兜底） |
| `parseHM` / `bjMinutes` / `cnDate` | `index.js` | 时区与边界 |
| `isPending`（建议新增） | 见 P0-1 | 防止 due 与执行再分叉 |

建议：加 `vitest`，写 10 条以内就能覆盖最易回退的逻辑；再加一组 mock `STATE` 的集成测试覆盖 51002 状态机、`/api/schedule` 返回范围、`/api/resign` 限流。

### 3.2 结构与可维护性

- `web/src/index.js` 2514 行、单文件承担路由 / 会话 / 加密 / 签到引擎 / 配额 / 日志 / 资料刷新。可按现有边界拆：`routes/`、`session.js`、`quota.js`、`checkin.js`、`log.js`、`crypto.js`。
- `androidSignature` 在 `kugou.js:232` 与 `signin.js:80` 各一份，`SECRET` 常量也各有一份 → 合并。
- `DEFAULT_START`（`index.js:954`）定义后从未引用 → 删除或用于 `startMinutes` 的默认值。
- `settleVipHours` 会原地改传入对象，名字却像纯函数 → 改名或改为返回新对象；调用处已有 `{...ck}` 的写法，保持一致。
- `refreshSessionProfiles` 的 `profileRefreshMemo.set(session.id, now)` 在检查 targets 之前就写了 → 没有 target 时也会白白节流 5 分钟；挪到确认有 target 之后。
- `/api/logs` 的 `cronExpr: '*/5 * * * *'` 是硬编码，与 wrangler 配置可能脱节。

### 3.3 性能 / 额度

- `appendLog` 整数组读写：可改成按天分片的键（`oplog:YYYY-MM-DD`），或只保留最近 N 条的紧凑摘要（`meta.users` 只保留失败账号）。
- `readState` 每次请求都 `JSON.parse` 整个 `accounts`（含 tokenEnc，约 100KB+）→ 量大时可考虑 D1/DO；至少可给 isolate 内加短 TTL 缓存（要接受最多 60s 陈旧）。
- `refreshAccountAvatars` 的 24h 节流 + 每次最多 2 个，可加 isolate 内存节流，减少整键 put。
- 前端单文件 `index.html` 231KB 且 `Cache-Control: no-store` → 可把 CSS/JS 拆出并带版本 hash 缓存，只对 HTML no-store。
- `cnDate` 用 `+8h` 硬算 → 建议 `Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })` 显式表达「北京时间」，前后端同改。

### 3.4 安全加固

- `timingSafeEqual`（`index.js:71-80`）：循环次数为两串长度的最大值，会泄漏长度 → 先对两边做 SHA-256 再比较固定长度。
- `randomString`（`signin.js:49-55`）：`rnd[i] % 36` 有模偏差 → 用拒绝采样。
- CSP `script-src 'self' 'unsafe-inline'`：因为整页是内联脚本 → 拆出 `/app.js` 后去掉 `unsafe-inline`，并加 `Strict-Transport-Security`。
- `token` 出现在上游 query 与 Cookie 里（`kugou.js:303`、`signin.js:106`），这是酷狗协议本身；注意别把带 token 的 URL 打进日志/错误消息。
- `/api/commit` 用 `adminGuard(request, env)` 默认 `countFailures: true`（与 `whoami` 的 `!session` 不一致）→ 统一。

---

## 4. 建议的修复批次

| 批次 | 内容 | 预估 |
|---|---|---|
| 第 1 批（P0） | P0-1 due 过滤共用谓词 · P0-2 conclusion 真实聚合 · P0-3 `/api/schedule` 响应裁剪 | S + S + S |
| 第 2 批（P1） | P1-1 广告 51002 · P1-2 internal/sign 子请求上限 · P1-3 accounts 写路径收口（先做 `mutateAccounts` 最小版） · P1-4 lastManualAt · P1-5 corrupt 读路径 · P1-6 删 http 回退 | S×4 + M + S |
| 第 3 批（P2） | adminGuard 计数范围 · only 风控冷却 · pickAvatar 白名单 · qr 限速 · 计数器原子性 · 头像节流 | S×4 + M |
| 第 4 批 | 补 vitest 测试 · 拆 index.js · 统一重复签名函数 · CSP/HSTS · 其他 nit | M |

**验收方式**（每批都做）：
1. 单测：上面表格里的纯函数 + 状态机 mock。
2. `wrangler dev` 本地：`--test-scheduled` 触发 cron，确认 risk 冷却期 `cron:lock` 不再被写。
3. 接口回归：普通用户调 `/api/schedule` 只看到自己的账号；`/internal/sign` 不指定 userid 不再超子请求。
4. 页面回归：失败账号的顶部 chip 不再显示绿色「自动领取」。

> 备注：以上都是静态审查结论。本轮只运行了 `md5.js` 的向量校验（8/8 通过），其余未做运行时复现；修复前请按第 4 节的验收方式确认。
