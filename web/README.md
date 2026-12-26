# 网页控制台 + 签到引擎（Cloudflare Worker 单入口）

> 部署仓库：`qvq9999/kgcheckin-auto`（独立仓库，非 fork）。

**入口**：部署后 `wrangler deploy` 输出的 `https://kgcheckin-web.<你的子域>.workers.dev`；也可以绑定自己的自定义域名。
**个人体验站**：<https://kugou.de5.net>（可直接体验；自部署时仍使用自己的 Worker 地址）。

页面、接口与 Cron 签到只跑在同一个 Worker 上（`wrangler.worker.toml` 的 `[triggers]`）。

手机打开 → 「用酷狗 APP 扫码」登录（自动加入签到并检查今日签到）→ 「我的」页继续添加账号，只看到自己账号的状态；
管理员口令登录后第二页显示为「管理」页，看全部账号、删号、调总账号上限与游客配额。

电脑和手机是同一份页面，靠媒体查询切换版式：≤999px 底部胶囊导航的单列版式，手机端管理页是「待处理提示 + 账号管理卡」工作台，签到看板保持 4 格概览 + 8 段进度列表；
≥1000px 整高左侧栏 + 顶部浅色标题栏 + 宽内容区；PC 管理页左列账号与权限、右列概览与账号列表，点账号 / ⋯ 打开账号面板。1000–1199px 自动落成单栏。

> 仓库只跟踪示例配置 `wrangler.worker.example.toml`。首次使用请复制为本地 `wrangler.worker.toml` 并填入自己的 KV id 和 D1 id；本地配置已加入 `.gitignore`。部署与本地调试都用 `-c wrangler.worker.toml` 指定它。

## 架构

```
浏览器 ──HTTPS──> Worker fetch()  ──> 酷狗接口（扫码、资料、签到）
                        │
                        ├──> D1（env.DB）：accounts / meta / oplog
                        │      账号（含 AES-GCM 加密的 token）、金币进度、运行日志、定时锁与心跳
                        └──> KV（env.STATE）：会话 / 扫码凭证 / 配额计数 / 公告 / 访客配置

Cloudflare Cron(每分钟) ──> scheduled()（按待处理量门控）──> runSigninTick() ──> 酷狗领取接口
```

签到与网页共用同一套代码，`scheduled()` 只做一件事：按天推进每个账号的领取进度。

## 混合状态层（D1 + KV）

从 `2026-12-26-b` 起支持混合存储，`wrangler.worker.toml` 绑定 `[[d1_databases]] binding = "DB"` 即自动启用：

- **D1（强一致、按行计费）**：`accounts`（一账号一行，`data` 存完整账号 JSON）、`meta`（`accounts:updatedAt` / `accounts:source` / 账号锁 / `cron:lock` / `cron:beat`）、`oplog`（一行一条日志，读最近 120 条）。
  - 写入只更新真正有变化的账号行（签到一跳只写本轮推进的账号），不再整表重写 30KB+ 的 `accounts` JSON；
  - 账号锁 / Cron 锁改为 `meta` 表上一条 `INSERT .. ON CONFLICT DO UPDATE .. WHERE` 原子抢锁（值是 `token|过期时间`），强一致、不需要 KV 回读确认，也不占 KV 写/删额度；
  - 免费版每天 10 万行写 / 500 万行读（UTC 零点重置），当前用量约几百到一千余行写/天、十几万行读/天，富余 50 倍以上；单库 500MB / 账号 5GB，当前数据 <1MB；
  - 限制：D1 单主库（写入都在主库区域），当天超限后所有查询报错直到重置；没有 TTL，靠 `meta` 里的过期时间戳判断租约。
- **Workers KV（保留）**：身份会话 `gsess:` / 注销标记 `gsessrev:`、一次性扫码凭证 `sess:`（依赖 10 分钟 TTL）、`adminauth` 与口令失败锁定（依赖 TTL）、`guestcfg`、`announcements` / `ann:lock`、加号/扫码配额计数 `addday:` / `addacct:` / `claimday:`。这些要么依赖 TTL、要么访问频率低，留在 KV 更简单。
- **自动迁移**：首次请求（或 Cron）发现 D1 的 `accounts` 表为空、而 KV 里还有旧 `accounts` 键时，会把账号、`oplog`、`cron:beat`、`updatedAt/source` 一次性搬进 D1；KV 里的旧键**不删除**，留作回滚备份。
- **回退**：不配置 `d1_databases` 绑定时，代码自动退回旧版「账号全存 KV」模式，行为与原版一致（现有 48 个单测即跑在这条路径上；新增 7 个单测用 `node:sqlite` 模拟 D1 覆盖上面所有 D1 路径）。

## 凭证存储

- 扫码拿到 token 后立刻 `AES-GCM` 加密（密钥 `ACCT_KEY`，32 字节 base64），存在账号记录的 `tokenEnc` 字段；
- 只有签到那一刻才解密，用完即弃；
- `/api/accounts` 在返回前统一剔除 `tokenEnc` / `tokenRefreshedAt`，管理员也拿不到；
- `ACCT_KEY` 没配时会用 `SHA-256('kg-acct|'+ADMIN_TOKEN+'|'+SYNC_TOKEN)` 派生，能跑，但换 `ADMIN_TOKEN` / `SYNC_TOKEN` 就会让已有凭证全部解不开。

## 签到节奏与状态字段

Cron 每分钟触发，代码按待处理账号数门控：待处理 ≤16 个时只在 5 分钟边界推进，>16 个时每 3 分钟推进；每跳最多 16 个账号。默认 `SIGNIN_CLAIMS=1`，每跳每账号领 1 次；同一账号两次自动领取至少隔 5 分钟。听歌还没完成的账号每跳最多 8 个（额外验凭证请求会多），已完成听歌的账号占剩余名额；周日换 token 时整批降到 8 个。同一跳内连续第二次广告领取会被酷狗返回 `30000`，所以不要把 `SIGNIN_CLAIMS` 调回 2。账号记录里的 `checkin` 保存当天进度：

```json
{ "date": "2026-12-14", "listen": 1, "claims": 5, "quota": false,
  "done": false, "fails": 0, "lastAt": 1734336000000 }
```

- `listen`：0 未做 / 1 成功 / 2 今日早前已领（`130012`）
- `claims`：当天已成功领取次数（上限 8）
- `adHour` / `adHours` / `adDone` / `adTotal`：看广告每次到账小时数（默认 3）、已到账广告时长、已完成次数与服务端总次数
- `vipHours`：当天实际到账的 VIP 时长（听歌 1 天 + 广告 8 次×3 小时，满额 48 小时）；前端「今日到账 X 天」按它显示，旧数据没有该字段时按次数折算
- `quota`：接口返回 `30002`，次数已用光，当天收尾
- `done`：当天不再处理；连续失败 `fails ≥ 3` 也会置为 done（成功一次会把 `fails` 清零，不再累计整天的失败）
- `risk` / `nextRetryAt`：听歌接口返回 `51002`（酷狗风控/需验证）时标记，按小时自动重试，不按普通失败提前收尾
- 收尾时写 `lastCheckin` / `ok` / `note`（`already` 表示早前已领）/ `vipExpiry` / `error`

凭证失效会写 `登录凭证已失效，重新扫码即可恢复`，前端据此显示「需重新扫码」。

### 免费版额度与容量（D1 模式 / 旧 KV 模式）

接入 D1 后，原先唯一瓶颈 KV 写（1000 次/天）已消失：Cron 每分钟一跳只读 D1、不写；VIP 工作跳只写本轮推进的账号行 + 1 次抢锁 + 1 次释放 + 心跳（每小时最多 1 次）；金币独立跳写 1~2 行账号 + 抢锁/释放。按 2 个激进版金币账号 + 46 个 VIP 账号估算约 1,000~1,500 行写/天（免费额度 10 万行/天，约 1.5%）、十几万行读/天（免费额度 500 万行/天，约 2~4%）。

以下节流逻辑保留（缩短上游间隔、减少无效写入仍然有意义）：

- 只有真的存在「到点且今天未完成、且距上次领取 ≥5 分钟」的账号时才抢 `cron:lock`、跑签到；空跳只读一次 `accounts` 不写任何存储；
- Cron 每分钟触发，但待处理 ≤16 个时只在 5 分钟边界工作，>16 个时每 3 分钟工作，避免小流量把上游打出 `30000`；
- 正常推进不再写 `oplog` / `cron:last`：定时任务只在有账号失败时才写运行日志；
- 心跳与最近一轮摘要合并进 `cron:beat`（JSON `{at, work}`），每小时最多写一次；
- VIP 的锁不主动释放，靠租约时间戳（150 秒）自然过期（小于 3 分钟快车道间隔）；金币独立拿的锁跑完立即释放；
- 资料自动刷新不再写回会话 KV（新资料随本次 `/api/accounts` 响应返回），同一 isolate 用内存表节流；头像补拉每次最多 2 个、失败 24 小时后再试；
- 写回 `accounts` 前重新读一次最新状态再合并，D1 模式再按 diff 只写变化行，配合原子账号锁基本消除并发丢更新；
- `SIGNIN_CLAIMS` / `SIGNIN_LIMIT` 都可在 `wrangler.worker.toml` 的 `[vars]` 调（`SIGNIN_LIMIT` 代码里封顶 16；听歌未完成、周日换 token 等额外请求会把单跳压回 8 个账号）。

免费版其他约束：每天 10 万次 Worker 请求（Cron 每分钟一跳约 1,440 次/天）；每次调用最多 50 个子请求（D1 每批 `batch()` 算 1 次查询，KV 和上游 fetch 也算子请求）、10ms CPU。代码默认 `totalLimit=300`，当前生产实例配置为 100。继续增长时优先检查单跳 50 子请求、上游并发和 CPU，再考虑 Paid 或 Durable Objects。

### 金币任务（标准版 / 激进版，按账号选择）

仅对管理员指定白名单账号运行，其他账号仍只领 VIP，不额外发上游请求。白名单两种方式：`wrangler.worker.toml` 的 `[vars]` 配 `COIN_USERIDS="userid1,userid2"`（优先生效），或在管理页打开某账号的「金币」面板点击「开启自动领金币」（写账号的 `coinEnabled`，同时立即执行一次）。**每个账号可独立选择版本**：账号面板的「标准版 / 激进版」切换会写入该账号的 `coinMode`，只影响这一个账号；切换版本会清空该账号当天进度，下一跳按新版本从签到开始重新跑。未单独设置过 `coinMode` 的旧账号回落到 `[vars]` 的 `COIN_MODE`（可选 `standard` / `aggressive`，默认 `standard`）。

- 用户端展示：管理端开启后，扫码登录本人的页面顶部会出现「自动领金币」卡片，显示当前金币余额、今日收益、版本（标准版 / 激进版）、阶段进度（激进版显示任务完成数、当前任务、翻倍档位）、1105 次数与最近错误，并提供「立即执行一步」；「我的」页账号行也会出现金币摘要与「领金币」按钮。已开启账号每 20 秒静默刷新（最多 2 个），未开启时每 60 秒低频检查当前账号开关，管理端关闭后自动隐藏；轮询只更新卡片和已存在的金币条，不重建账号列表。扫码用户只能查看与执行自己会话里且已开启金币的账号。
- 标准版流程：签到 → 5 个日常任务（`2002/2003/2006/2008/1139`）→ 福利中心只读扫描与领取 → 翻牌（只用免费次数）→ `1105` 定时领取（每天最多 35 次）。不提交视频/广告任务（`9/45/2022/1107`），不追翻倍链；约 120～160 次上游请求/账号/天。
- 激进版流程：签到 → **优先 `1105` 满链翻倍领取**（旧顺序放在最后，50 人竞争轮次时还没轮到就只剩很少轮次；现在签到完成后先推进 1105，1105 冷却期间穿插日常任务；长等待只记录 `next1105At`，只有达到当天上限或下一次可领时间跨出当天才收尾）→ 全量可做任务（含视频/广告任务，单任务上限 `9:60 / 45:15 / 2022:4 / 1107:10`，跳过 `1/2124`，按展示收益排序）→ 满链翻倍（每轮最多 12 档，`double_award_type=2`、`use_uni_award=1`）→ 福利扫描与领取 → 翻牌 → 收尾读余额。请求数明显高于标准版，且受下方 Worker 限速约束，适合只给少量账号使用。
- 调度（标准版 / 激进版，Worker 免费额度适配）：同一分钟有 VIP 签到就搭车用剩余子请求预算；否则金币独立拿 `cron:lock` 推进，结束后立刻释放锁，不影响下一分钟 VIP。单跳最多处理 2 个金币账号，总预算最高 28 次上游请求并按目标数公平分摊（标准版单账号最多 28，激进版单账号最多 14，刚好一轮 1105 的查询+提交+12 档翻倍一次跑完）；**两个目标都是激进版时并行推进**（每次翻倍间隔 1.5s 可重叠，避免串行跨分钟丢下一分钟 Cron 锁），标准版或混合目标仍保持顺序公平分摊；总预算与 D1 写入不变。标准版 / 激进版统一至少间隔 8 分钟再自动推进（接入 D1 后已不受 KV 1000 次写上限约束，保留 8 分钟间隔用于控制上游请求频率与单跳预算）。激进版每次上游请求间隔默认 1.2 秒（可用 `[vars] COIN_DELAY_MS` 调整，单位毫秒；`0` 可关闭间隔，仅建议测试使用）。
- 风控/频控：遇到 `51002` 或风控校验会写 `coin.retryAt` 退避，不抛异常、不影响 VIP 签到；扫码用户手动执行有 6 秒冷却。
- 说明：上游接口来自酷狗概念版网关，已在本机/Worker 实测能读取余额、提交日常任务并到账；写接口（`check_risk` / `task/submit`）会校验 token 与扫码登录设备的绑定，标准版与激进版都必须复用扫码登录时的 `dfid=-` 那组 `mid/dfid/uuid`（代码里已共享固定常量，不落库），否则会返回 `10002 系统繁忙`。首次开启或切换版本后建议先观察一轮。

### 每个账号的签到时间（`checkinAt` / `checkinWindow`）

账号记录支持两种配置（北京时间）：

- `checkinAt: "HH:MM"`：固定时间。没配任何字段 = 默认 `00:00`。
- `checkinWindow: { start: "HH:MM", end: "HH:MM" }`：每日随机时段，要求 `end > start`，且至少覆盖一个 5 分钟节点。

规则：

- 固定时间：只有北京时间的「当天第几分钟 ≥ 该时间」时 Cron 才会推进，`isDue()` 过滤。
- 随机时段：每天用 `日期 + userid + start + end` 的 FNV-1a 稳定散列，在时段内的 5 分钟节点中选一个目标时间；同一天多次 Cron 不会重抽，跨天自动换一个时间；`nowMin ≥ 当天目标` 才推进。前端 `accountStatus()` 用同一公式显示「今日抽中的时间」。
- 两个字段同时有效时随机时段优先；通过 `/api/schedule` 设置时会清掉另一种模式的字段。
- 非 `only` 路径的处理顺序：先滤掉当天 `done` 的 → 再滤掉没到点的 → 按 `checkin.lastAt` 升序（0 优先）→ 取前 `limit` 个。这样账号多时是轮转，不会总有账号排在队尾吃不到。
- `only` 路径（手动签到接口、管理页「补签」、`/internal/sign` 指定 userid）**本身不受时间门控**，随时可以手动补。但用户端「我的」页的「立即签到」按钮只在**还没到今天的开始时间**时出现；到点后账号进入自动签到流程（待签 / 已签未领满），不再显示「立即签到」。
- 当天已经 `done` 的账号改时间当天不生效，次日生效。
- 设在 23:00 之后等于跨天：那一跳要等次日 00:00 之后的第一个 Cron。

普通扫码用户可以在「我的」页设置自己验证过的账号；账号正常且尚未到今天的开始时间（随机时段按当天抽中的时间）时显示「立即签到」，到点后进入自动签到流程或已签未领满时不再显示；失败 / 风控需验证时显示「补签」，两个按钮每个账号同时只会出现一个。前端用与后端同一套时间算法判断是否到点，并在最近的开始时间边界自动重绘，收起过时的「立即签到」。管理员可以设置任意账号、批量设置全部账号，并在管理页账号行使用「补签」。`POST /api/resign` 会立即补领 1 次并把被连续失败提前 `done` 的账号放回队列，管理员可操作任意账号，扫码用户只能操作自己验证过的账号（30 秒防连点）。前端只做展示和编辑（`POST /api/schedule`），真正的门控在 Worker 的 `scheduled()` 里。

## 身份与权限

- **扫码用户**：点「用酷狗 APP 扫码」登录（不需要口令）。扫码成功后 Worker 下发 HttpOnly Cookie（`kg_sess`），身份会话只存已验证的 userid 列表、昵称与资料，**不存 token**；一次性扫码凭证 `sess:<id>` 里只存加密后的 `tokenEnc`，10 分钟过期。
- **资料自动更新**：登录状态下打开/切到「我的」页或每 10 分钟刷新时，`/api/accounts` 会用账号已入库的加密凭证重新拉取头像、等级、听歌时长（单账号 5 分钟内不重复请求；同一 isolate 用内存节流），失败保留旧资料。刷新结果**不再写回会话 KV**，只随本次响应返回。签到面板与管理页列表使用账号真实头像：扫码 / 加入签到时把头像写进账号记录（`avatar`），旧账号缺头像时 `/api/accounts` 最多为 2 个账号补拉一次（失败记 `avatarFetchedAt`，24 小时内不重试），没有头像或加载失败则退回昵称首字渐变。
- **管理员**：口令登录（初始口令为部署时设置的 `ADMIN_TOKEN`，登录后可在管理页修改），看全部账号、删号、调总账号上限与游客配额、设置任意/全部账号签到时间；也可以扫码，但不能突破总账号上限。
- **未登录**：只看不含账号细节的公共统计。

| 动作 | 需要什么 | 占配额 | 写凭证 |
|---|---|---|---|
| 扫码确认身份 | 只需 userid | 不占 | 不写 |
| 加入自动签到 / 更新凭证 | token（一次性，10 分钟） | 新增才占 | 写 `tokenEnc` |

**游客加号配额**（按 Cloudflare 看到的客户端 IP 计，换浏览器不重置）：

| 限制 | 默认 | 说明 |
|---|---|---|
| 每日加入次数 | 3 次/天 | 北京零点切日；重复扫已有账号只更新凭证，不扣 |
| 同一 IP 累计账号 | 2 个 | 清缓存不重置 |
| 每日扫码次数 | 20 次/天 | 固定防刷值，管理员不计数 |

前两项在「管理 → 账号上限与扫码权限」面板里可视化调整（0–50，设 0 即禁止加号）；
`GET/POST /api/guest-config` 对非管理员返回 403。

**总签到账号上限**：

- 同一个面板里的全局设置，默认 **300**，范围 **0–1000**；`0` 表示暂停新增账号。
- 统计的是 D1 `accounts` 表里的全部账号（未绑定 D1 时读 KV `accounts`），**管理员添加的账号也计入，管理员也不能突破**。
- 登录页展示当前总人数上限与已加入人数，并明确说明：已登录过的账号退出后仍可重新扫码登录，不受满员影响；新用户满员后无法加入（未满时显示剩余名额）。达到上限后，新访客在登录页点击「用酷狗 APP 扫码」仍可打开二维码窗口（因为可能是退出登录的原账号），扫码确认后由服务端区分：已在名单里的账号正常登录并恢复；新账号由 `/api/qr/status` / `/api/commit` 返回 429。已登录用户点「继续添加账号」属于明确新增，前端会先查容量并弹窗提示、不打开扫码窗口。
- 新账号的错误约定：`/api/qr/status` 和 `/api/commit` 返回 429：
  `{"ok":false,"code":"total_limit","error":"当前服务人数已达上限，请自行部署该项目继续使用。","quota":{...}}`。
- 只拦新增账号；已在名单里的账号仍可签到、删除，退出登录后重新扫码也能识别原账号并登录回来，已登录用户仍可点已有账号的「更新凭证」重新扫码。满员时登录页不会提前拦截扫码，避免误伤退出后想重登的原账号。把上限调到当前账号数以下也不会删除存量账号。
- 扫码确认时先识别是否已有账号：新账号才检查总上限，且检查在扣扫码次数之前；满员的新账号不会白耗访客额度。
- 写入新账号时用账号锁（D1：`meta` 表 `accounts:lock` 条件更新原子抢锁；KV 回退模式：`accounts:lock` best-effort 串行化）在锁内重新数人数再写入。D1 单主库强一致下是严格的串行化；旧 KV 模式受最终一致性限制，仍是尽力而为。逻辑租期 20 秒，KV 回退模式另有 60 秒 TTL 兜底。

**管理员登录口令**：

- 初始口令是部署时用 `wrangler secret put ADMIN_TOKEN` 设置的值。登录管理员后，在「管理 → 修改口令」输入当前口令验证通过，才能设置新口令。
- 新口令至少 12 位、最多 128 位，只允许 ASCII 可见字符（不能包含空格或换行）。KV 的 `adminauth` 键只保存随机盐和 HMAC 校验值，不保存明文。
- 修改成功后旧 `ADMIN_TOKEN` 立即失效，当前页面会自动切换为新口令；其他设备上的旧口令也不能再登录。
- 如果忘记新口令，可在 Cloudflare KV 中删除 `adminauth` 键，恢复使用环境变量里的 `ADMIN_TOKEN` 作为初始口令。
- 改密不会改变账号加密密钥，也不会改动 `accounts` 数据。没配 `ACCT_KEY` 时，改密校验密钥和账号加密都依赖环境变量，请不要在改密后更换 `ADMIN_TOKEN` / `SYNC_TOKEN`。
- 改密接口同样按 IP 限流：连续输错当前口令 3 次会锁定 10 分钟。

D1 表（绑定 `DB` 时；未绑定时 `accounts`、`oplog`、`cron:lock`、`cron:beat`、`accounts:lock` 回到 KV STATE 里，键名同旧版）：

| 表 / 键 | 内容 | 说明 |
|---|---|---|
| `accounts` | 一账号一行：`userid` PK、`data`（完整账号 JSON：昵称 / 状态 / VIP / `checkin` / `coin` / `tokenEnc` 密文）、`added_at` | 只 UPDATE 变化的行；排序 `added_at, userid` |
| `meta` | `accounts:updatedAt`、`accounts:source`、`cron:beat`（心跳 JSON）、`accounts:lock` / `cron:lock`（`token\|过期毫秒`，空闲为 `'0'`） | 原子条件更新抢锁/释放 |
| `oplog` | 一行一条：`at` / `level` / `kind` / `text` / `meta` | 读最近 120 条，写入顺手裁剪旧行 |

KV 键（`STATE`）：

| 键 | 内容 | 生命周期 |
|---|---|---|
| `gsess:<id>` | 身份会话：userid 列表 + 昵称 + 资料 | 30 天，滑动续期 |
| `gsessrev:<id>` | 注销标记，读会话时先看它 | 30 天 |
| `sess:<id>` | 一次性扫码凭证（含加密后的 `tokenEnc`），只用于「加入签到」 | 10 分钟 |
| `guestcfg` | 管理员配置的配额（`dailyLimit` / `acctLimit` / `totalLimit`） | 长期 |
| `adminauth` | 管理员改密后的口令校验记录（随机盐 + HMAC，不存明文） | 长期 |
| `addday:<ip>:<日期>` / `addacct:<ip>` / `claimday:<ip>:<日期>` | 配额计数 | 2 天 / 长期 / 2 天 |
| `authfail:<ip>` / `authlock:<ip>` | 管理员口令失败计数 / 锁定标记 | 10 分钟 / 10 分钟 |
| `announcements` | 站点公告数组：标题 / 正文 / 可选链接与链接介绍 / 强制阅读秒数 / 展示频率 / 状态 / 发布时间 / rev | 长期 |
| `ann:lock` | 公告读—改—写锁（随机令牌 + 过期时间），正常释放，异常靠 TTL | 60 秒（租期 15 秒） |
| `accounts` / `oplog` / `cron:beat` / `cron:lock` / `accounts:lock` | 仅旧 KV 回退模式或迁移备份保留（绑定 D1 后不再读写） | — |

**登录限流**：管理员口令同 IP 连错 3 次锁 10 分钟。

**退出登录**：只在「我的 / 管理」页右上角，二次确认。服务端写 `gsessrev` 注销标记 + 改写会话 + 清 Cookie，
响应带 `Clear-Site-Data: "cookies"` 兜底；读会话先看注销标记，所以刷新不会回到账号页。

**站点公告**：只在登录成功后的主页面展示，登录页不显示、也不请求公告接口。管理员在「管理 → 公告」写公告、存草稿、发布、撤回、再次推送或删除；公告默认 5 秒强制阅读（可设 0–60 秒），默认每位访客只展示一次（本机 `kgcheckin_ann_seen` 按 `id + rev` 记录；「再次推送」递增 `rev`）。可选分享链接显示为可点击的链接卡片，不展示完整网址；可另填最长 100 字的「链接介绍」作为卡片说明（必须搭配分享链接，留空显示默认提示）；服务端只接受 `http/https` 且拒绝带账号口令的地址。公告保存/管理操作请求超时或网络中断时，前端会退出编辑态并重新读取列表确认结果，不会一直转圈。正文按纯文本渲染，不解析 HTML。

## 部署 / 更新

```bash
cd web
npm ci
cp wrangler.worker.example.toml wrangler.worker.toml   # 首次；本地配置已被 gitignore
npx wrangler login
npx wrangler kv namespace create STATE      # 仅首次，id 填进 wrangler.worker.toml
npx wrangler d1 create kgcheckin-state      # 仅首次，database_id 填进 wrangler.worker.toml 的 [[d1_databases]]
npx wrangler d1 execute kgcheckin-state --remote --file=schema.sql -c wrangler.worker.toml   # 初始化表（不执行也会在首次请求时自动建表并迁移 KV 数据）
```

> 绑定 D1 后第一次访问 Worker 会自动把 KV 里的 `accounts` / `oplog` / `cron:beat` 搬进 D1；迁移前建议确认 KV 里的 `accounts` 数据正常。旧 KV 键会保留作备份，确认 D1 运行正常后可手动删除 `accounts`、`oplog` 键（其余键仍在使用，不要删）。

**Worker（网页入口 + 签到引擎）**

```bash
npx wrangler secret put ADMIN_TOKEN -c wrangler.worker.toml
npx wrangler secret put SYNC_TOKEN -c wrangler.worker.toml
npx wrangler secret put ACCT_KEY -c wrangler.worker.toml
npx wrangler deploy -c wrangler.worker.toml
```

> Worker 改密钥即时生效。
> 每次发版改一下 `src/index.js` 的 `APP_VERSION`：**用改代码当天的真实日期 + 当天序号**（如 `2026-12-14-a`，同一天第二次改动写 `-b`），不要用计划日期。`/api/session` 会下发它，页面据此带 `?v=` 重载绕开缓存。
> `ADMIN_TOKEN` 是首次登录的初始口令，登录后可在管理页「修改口令」修改；修改后旧 `ADMIN_TOKEN` 失效。忘记新口令时删除 KV 的 `adminauth` 键即可恢复。

本地调试：

```bash
cd web
cp wrangler.worker.example.toml wrangler.worker.toml   # 首次；再把 KV id 换成自己的
cp .dev.vars.example .dev.vars
npx wrangler dev -c wrangler.worker.toml --port 8788 --ip 127.0.0.1
```

注意用 `http://localhost:8788` 访问：`127.0.0.1` 上残留的 HttpOnly `kg_sess` 会让 `document.cookie` 写同名 Cookie 失效。

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/session` | 身份（`admin` / `user` / `null`）+ 已验证账号资料 + 公共统计 + `version` + 总账号容量 |
| POST | `/api/auth` | 管理员口令校验（错误限流） |
| POST | `/api/admin-password` | 修改管理员口令：`{currentPassword, newPassword}`；先验证当前口令，再存新口令哈希 |
| POST | `/api/qr/new` | 生成二维码（key + SVG） |
| GET | `/api/qr/status` | 查扫码状态；成功时下发会话 Cookie，返回一次性 `sessionId`、`inList`、`needsRelogin`、`profile` |
| POST | `/api/commit` | 凭证加密入库 + 当场签一次，返回 `existed` 与配额快照 |
| GET | `/api/accounts` | 账号元数据：管理员全部，扫码用户只看自己验证过的（未登录 401） |
| POST | `/api/remove` | 删除账号：admin 可删任意账号，扫码用户可删自己验证过的账号，直接从状态存储（D1 / 旧 KV）删除 |
| POST | `/api/schedule` | 设置账号签到时间。用户只能设自己的账号；管理员可设任意账号或 `all:true` |
| POST | `/api/resign` | 手动签到 / 补签：`{userid}`，管理员任意账号，扫码用户只能操作自己验证过的账号；立即补领 1 次，被失败提前 done 的账号会重新交给 Cron；扫码用户有 30 秒防连点 |
| POST | `/api/logout` | 退出（写注销标记 + 改写会话 + 清 Cookie） |
| GET | `/api/coin/status` | 查询金币状态：管理员任意 `userid`；扫码用户只能查自己会话里的账号（默认当前账号）；返回 `coinEnabled`、`coinMode` 与精简金币状态 |
| POST | `/api/coin/config` | 金币任务开关与版本选择（仅 admin）：`{userid, enabled, mode?:"standard"|"aggressive", runNow?}`；切换 `mode` 会清空该账号当天进度；返回 `coinEnabled` / `coinMode` / `coin` |
| POST | `/api/coin/run` | 立即推进该账号金币任务一步：管理员任意账号；扫码用户只能推进自己已开启金币的账号（6 秒冷却；激进版单跳最多 10 次上游请求） |
| GET/POST | `/api/guest-config` | 游客配额与总账号上限（仅 admin）；`totalLimit` 默认 300，`0–1000` |
| GET | `/api/logs` | 运行日志 + 运行概览（仅 admin）：`events[]` + `runtime{}` |
| GET | `/api/announcements` | 公开读取已发布公告；登录成功后的主页面才拉取，登录页不显示 |
| GET | `/api/admin/announcements` | 公告管理列表（仅 admin）：含草稿 / 已撤回 / 已发布，返回 `items[]` 与校验上限 |
| POST | `/api/admin/announcements` | 公告管理（仅 admin）：`{action: create|update|publish|repush|unpublish|delete}`；发布时校验标题 / 正文 / http(s) 链接 / 链接介绍（最长 100 字，需搭配链接）/ 0–60 秒阅读时间 / `once|always` 展示频率 |
| POST | `/internal/sign` | 手动签到 / 凭证自检（`dry=1`），Bearer `SYNC_TOKEN` 或 `X-Auth: 管理员口令` |
| POST | `/internal/import` | 一次性导入 token（迁移用），Bearer `SYNC_TOKEN` |

`POST /api/schedule` 的约定：

- `{ userid, mode:"fixed", at:"HH:MM" }`：固定时间；
- `{ userid, mode:"random", randomStart:"HH:MM", randomEnd:"HH:MM" }`：每日随机时段（`randomEnd > randomStart`，且至少覆盖一个 5 分钟节点）；
- `{ userid, mode:"default" }`：恢复默认 00:00；
- `all:true` 仅管理员可用；`runNow:true` 仅管理员对单账号可用；
- 普通用户必须已扫码验证过该 userid，否则 403；
- 旧的 `{ userid, at:"HH:MM" }` / `{ userid, at:"" }` 调用仍兼容。

返回里带 `mode`、`checkinAt` / `checkinWindow` 与最新的账号时间表，前端据此重绘。

`GET /api/session` 额外返回 `capacity: { totalLimit, totalUsed, totalLeft, totalFull }`，供已登录用户「继续添加账号」等新增入口即时判断是否满员；登录页扫码入口不会据此提前拦截，避免满员时退出登录的原账号无法重新扫码登录。

`POST /api/commit` 和 `/api/qr/status` 的总上限错误约定：新账号在 `accounts.length >= totalLimit` 时返回
429 + `code: "total_limit"`，`error` 固定为「当前服务人数已达上限，请自行部署该项目继续使用。」；
响应里的 `quota` 快照带 `totalLimit`、`totalUsed`、`totalLeft`、`totalFull`。

## 运行日志

`GET /api/logs`（仅 admin）返回两样东西：

```json
{ "events": [{ "at": "…", "kind": "sign|acct|cfg|sys", "level": "ok|warn|err",
               "text": "定时领取：2 个账号推进，本轮领到 2 次",
               "meta": { "users": [{ "nickname": "明", "claims": 5, "ok": true }] } }],
  "runtime": { "todayClaims": 9, "full": 2, "relogin": 1, "customSchedule": 3,
               "cron": { "beatAt": "…", "lastWorkAt": "…", "ok": true },
               "guest": { "dailyLimit": 3, "acctLimit": 2 } } }
```

写入点：`/api/commit` 加号、`/api/remove` 删号、`/api/schedule` 改时间、`/api/guest-config` 改配额、
口令连续错误被锁、Cron 抛异常、定时领取**有账号失败时**（正常推进不再每跳写一条，省掉每跳的日志写入）。

存储：D1 模式下 `oplog` 一行一条，追加时 `INSERT` 并顺手删掉超出 120 条的旧行，并发追加不互相覆盖；旧 KV 回退模式仍是一个键存数组（**新记录在前，最多 120 条**）。
`appendLog` 全部 try/catch，写失败绝不影响签到。

`runtime.cron` 区分两件事：`beatAt` 是心跳，`lastWorkAt` 是「最近一次真的推进了账号」，两者都来自
每小时最多写一次的 `cron:beat`（`{at, work}`，兼容旧的纯时间戳格式），都只取 48 小时内的记录，
过期记录直接忽略，避免旧架构留下的状态一直贴着「出错」。心跳按小时粒度，最多可能滞后约 1 小时。

## 加号与删号

**加号**：`/api/commit` 校验配额 → 加密凭证写 `accounts` → 立刻 `runSigninTick({only})` 走听歌 + 1 次领取 → 页面轮到「今日已签」即停。

**删号**：`/api/remove` 直接从 `accounts` 里删掉那一条，签到结束回写时按 userid 匹配，删掉的账号不会被写回来；扫码用户只能删自己会话里验证过的账号，并会从会话里同步摘除。

## 重复扫码同一个账号

`upsertAccount` 命中已有 userid 时只更新 `tokenEnc`，保留当天未失效的 `checkin` 进度（仅跨天或已确认凭证失效时重置），不新增条目，页面提示「登录已更新」。

## 常见问题

**扫码后看板是空的**：新版本扫码确认后会自动加入签到；只有旧版本残留的「已验证但未加入」账号才会出现在待加入卡片里，重新扫码即可自动加入并补签。

**某个账号显示「需重新扫码」**：凭证失效。重新扫这一次，「我的」页会给「更新凭证」按钮，不占加号额度。

**签到没跑**：先看 Worker 的 Cron 是否还在（`wrangler deployments` / 控制台 Triggers），
再 `curl -X POST /internal/sign -H "X-Auth: <管理员口令>" -d '{"dry":1}'` 看凭证是否有效。

**`*.workers.dev` 打不开**：国内部分运营商 DNS 污染，开 DoH 或改用自定义域。
