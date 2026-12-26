// 酷狗签到 · 网页控制台（Cloudflare Worker 路由与签到引擎）
//
// 身份模型：
//   admin  口令登录（请求头 X-Auth = ADMIN_TOKEN）。看全部账号、可删除、可调配额与总账号上限。
//   user   酷狗扫码登录。扫码成功后 Worker 下发 HttpOnly Cookie（kg_sess），
//          会话里只存"已验证过的 userid 列表"，不存任何酷狗 token。
//          userid 由酷狗接口直接返回，前端无法伪造，所以换网络、换设备、清缓存
//          只要重新扫码就能恢复自己的账号视图。
//   未登录 只能看到不含任何账号细节的公共统计。
//
// 路由：
//   GET  /api/session       当前身份 + 已验证账号 + 公共统计（登录页用）
//   POST /api/auth          管理员口令校验（带失败锁定）
//   POST /api/admin-password  修改管理员口令（先验证当前口令）
//   POST /api/qr/new        生成二维码（返回 key + SVG）
//   GET  /api/qr/status     查询扫码状态；status=4 时写身份会话（下发 Cookie）+ 一次性凭证
//   POST /api/commit        用一次性凭证把账号加入签到列表（凭证加密入库，Worker 自己签）
//   GET  /api/accounts      账号元数据：管理员全部，扫码用户只看自己验证过的
//   POST /api/remove        删除账号（管理员任意账号 / 扫码用户自己的账号）→ 直接从 KV 删除
//   GET  /api/announcements 公开读取已发布公告（登录后的主页面拉取）
//   GET/POST /api/admin/announcements  公告管理：列表 + create/update/publish/repush/unpublish/delete（仅管理员）
//   POST /api/logout        退出扫码登录（写注销标记 + 清 Cookie）
//   GET/POST /api/guest-config  扫码用户配额与总账号上限（仅管理员）
//   POST /internal/import   一次性把旧 USERINFO 里的凭证导入（Bearer SYNC_TOKEN）
//   POST /internal/sign     手动签到 / 凭证自检 dry=1（Bearer SYNC_TOKEN 或管理员）
//
// 设计要点：
//   1. 签到完全在 Worker 内完成：Cron 每分钟唤醒、按到点与冷却推进，听歌 1 次 + 看广告最多 8 次；
//   2. token 用 AES-GCM 加密后存在账号记录里（tokenEnc），解只在签到那一刻发生，
//      任何接口都不回传 token，浏览器和前端代码接触不到凭证；
//   3. 不再依赖 GitHub Actions / USERINFO Secret / PAT / workflow 文件，
//      增删账号都是直接改状态存储，所以"加号完成"和"删除完成"是即时的；
//   3.1 混合存储（2026-12-26 起）：绑定 D1（env.DB）时，账号/金币/运行日志/定时锁与心跳
//      走 D1（行级写入、强一致、无 KV 写/删 1000 次/天上限）；会话、扫码凭证、限流计数、
//      访客配置、公告仍留 Workers KV（依赖 TTL 与低频读写）。未绑定 DB 时自动退回旧 KV 模式。
//   4. 扫码确认身份后自动加入签到；已存在账号重复扫只更新凭证，不占新名额。
import qrcode from 'qrcode-generator'
import { createQrKey, checkQrKey, getMyUserInfo, getGradeInfo, pickAvatar } from './kugou.js'
import { listenSong, claimVip, vipDetail, refreshLoginToken, checkAccount } from './signin.js'
import { coinStep, coinDue, emptyCoinState } from './coin.js'
import { aggressiveCoinStep, emptyAggressiveState, AG_MAX_DOUBLE } from './coin-aggressive.js'

/** 一次性扫码凭证（只用于「加入签到」，里面才有 token） */
const SESSION_TTL = 600
/** 身份会话有效期：30 天 */
const ID_SESSION_TTL = 30 * 86400
/** 剩余不足 15 天才续写一次，避免每次访问都产生 KV 写入 */
const ID_SESSION_RENEW = 15 * 86400
const COOKIE_NAME = 'kg_sess'
/**
 * 前端版本号：**用改代码那天的真实日期**，同一天改多次依次加 a、b、c…
 * 例：2026-12-14-a。页面会拿它和本机记住的版本对比，不一致就带 ?v= 重新加载一次，
 * 这样即使浏览器缓存了旧页面，也会自动切到新版。
 */
const APP_VERSION = '2026-12-26-i'
/** 单 IP 每天最多扫码验证次数（防刷会话，不影响正常用户） */
const CLAIM_DAILY_LIMIT = 20

// 口令连续错 N 次，锁 M 秒。6 位纯数字口令不加限流基本等于没有门。
const AUTH_MAX_FAILS = 3
const AUTH_LOCK_SECONDS = 600

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  })

const bad = (msg, status = 400, extra = {}) => json({ ok: false, error: msg, ...extra }, status)

/**
 * 常数时间比较：先各自 SHA-256 成固定 32 字节再逐字节异或。
 * 这样比较耗时与两个输入的长度都无关（原来的写法循环次数 = 两串长度的最大值，会泄漏长度）。
 */
async function timingSafeEqual(a, b) {
  const enc = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b ?? ''))),
  ])
  const ua = new Uint8Array(ha)
  const ub = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i]
  return diff === 0
}

const ADMIN_AUTH_KEY = 'adminauth'
const ADMIN_PASSWORD_MIN = 12
const ADMIN_PASSWORD_MAX = 128
const ADMIN_PASSWORD_RE = /^[\x21-\x7E]+$/

async function readAdminAuthRecord(env) {
  const raw = await env.STATE.get(ADMIN_AUTH_KEY)
  if (!raw) return null
  try {
    const rec = JSON.parse(raw)
    if (!rec || rec.v !== 1 || typeof rec.salt !== 'string' || typeof rec.mac !== 'string') {
      return { invalid: true }
    }
    return rec
  } catch {
    return { invalid: true }
  }
}

/**
 * 管理员口令的校验值：用 ACCT_KEY 派生独立 HMAC 密钥；
 * 没配 ACCT_KEY 时退回 ADMIN_TOKEN/SYNC_TOKEN，和账号加密密钥的派生方式一致。
 * KV 里只存随机盐和 HMAC，不存口令明文。
 */
async function adminPasswordMac(env, salt, password) {
  const raw = String(env.ACCT_KEY || '').trim()
  let keySource = ''
  if (raw) {
    try {
      if (b64ToBytes(raw).length === 32) keySource = `acct:${raw}`
    } catch {
      // 无效的 ACCT_KEY 与 acctKey() 一样退回环境变量派生
    }
  }
  if (!keySource) keySource = `bootstrap:${env.ADMIN_TOKEN || ''}:${env.SYNC_TOKEN || 'kgcheckin'}`
  const material = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`kg-admin-auth|v1|${keySource}`)
  )
  const key = await crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v1|${salt}|${password}`))
  return bytesToB64(new Uint8Array(sig))
}

async function makeAdminAuthRecord(env, password) {
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)))
  return {
    v: 1,
    salt,
    mac: await adminPasswordMac(env, salt, password),
    updatedAt: new Date().toISOString(),
  }
}

/** 有 adminauth 记录时以它为准；没有记录才使用部署时设置的 ADMIN_TOKEN */
async function verifyAdminPassword(password, env) {
  if (typeof password !== 'string' || !password) return false
  const rec = await readAdminAuthRecord(env)
  if (!rec) return Boolean(env.ADMIN_TOKEN) && (await timingSafeEqual(password, env.ADMIN_TOKEN))
  if (rec.invalid) return false
  try {
    return await timingSafeEqual(await adminPasswordMac(env, rec.salt, password), rec.mac)
  } catch {
    return false
  }
}

async function isAdmin(request, env) {
  const header = request.headers.get('X-Auth') || ''
  if (!header) return false
  return verifyAdminPassword(header, env)
}

/**
 * 管理员接口统一鉴权：除了校验口令，还复用同一套失败锁定。
 * 只要请求带了错误的 X-Auth，就计入连续失败；锁定期间一律拒绝，
 * 避免只在 /api/auth 锁定、其它接口却能无限猜口令。
 */
async function adminGuard(request, env, { countFailures = true } = {}) {
  if (await isAdmin(request, env)) return { admin: true, locked: 0 }
  const header = request.headers.get('X-Auth') || ''
  if (!header || !countFailures) return { admin: false, locked: 0 }
  const ip = clientIp(request)
  const locked = await lockedSeconds(env, ip)
  if (locked > 0) return { admin: false, locked }
  try {
    const f = await noteFailure(env, ip)
    if (f.locked) return { admin: false, locked: AUTH_LOCK_SECONDS }
  } catch {
    // KV 写失败时仍按未授权处理，不阻塞请求
  }
  return { admin: false, locked: 0 }
}

function adminDenied(gate, msg) {
  if (gate && gate.locked > 0) {
    return bad(`口令错误次数过多，请 ${Math.ceil(gate.locked / 60)} 分钟后再试`, 429)
  }
  return bad(msg, 403)
}

function clientIp(request) {
  // Cloudflare 会在边缘写入不可伪造的 CF-Connecting-IP；X-Forwarded-For 客户端可以随意伪造，
  // 只收紧到前者，避免限流/锁定按伪造 IP 绕过。
  return (request.headers.get('CF-Connecting-IP') || '').trim() || 'unknown'
}

/**
 * 扫码接口的进程内限速（不占 KV 写额度；同一 isolate 生效，换 isolate 会重置）。
 * 只用来挡住「反复刷二维码 / 轮询」这类滥用，正常扫码轮询（2.5 秒一次 = 24 次/分）远低于阈值。
 */
const qrRateBuckets = new Map()
function qrRateLimited(bucket, ip, limit, windowMs = 60000) {
  const now = Date.now()
  const key = `${bucket}:${ip}`
  const cur = qrRateBuckets.get(key)
  if (!cur || now - cur.start >= windowMs) {
    if (qrRateBuckets.size > 5000) qrRateBuckets.clear()
    qrRateBuckets.set(key, { start: now, count: 1 })
    return false
  }
  cur.count += 1
  return cur.count > limit
}

const failKey = (ip) => `authfail:${ip}`
const lockKey = (ip) => `authlock:${ip}`

/* ---------- 身份会话（扫码登录） ---------- */

const idSessionKey = (id) => `gsess:${id}`
/** 注销标记：退出登录时写一条，读会话时先看它 */
const revokedKey = (id) => `gsessrev:${id}`
/** 注销后把原会话键改写成"已注销"，保留 1 小时后自然过期 */
const REVOKED_TTL = 3600

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || ''
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        return part.slice(i + 1).trim()
      }
    }
  }
  return ''
}

/**
 * 读身份会话。
 * @returns {Promise<null|{id:string,userids:string[],nicks:Record<string,string>,exp:number,createdAt:number}>}
 */
async function loadIdSession(request, env) {
  const id = readCookie(request, COOKIE_NAME)
  if (!id) return null
  const raw = await env.STATE.get(idSessionKey(id))
  if (!raw) return null
  // 已注销的会话一律当无效。KV 的删除在全球生效有延迟、浏览器也可能没清掉 Cookie，
  // 只靠 delete 会出现"退出后刷新又登录回来"，所以单独写一条注销标记来兜底。
  if (await env.STATE.get(revokedKey(id))) return null
  try {
    const s = JSON.parse(raw)
    if (!s || s.revoked || !Array.isArray(s.userids)) return null
    return {
      id,
      userids: s.userids.map(String),
      nicks: s.nicks && typeof s.nicks === 'object' ? s.nicks : {},
      // 账号资料（头像 / 等级 / 听歌时长等），扫码时顺手抓一次存下来，不含任何 token
      profiles: s.profiles && typeof s.profiles === 'object' ? s.profiles : {},
      // 最近一次扫码验证的账号，「我的」页当成"当前账号"
      last: s.last ? String(s.last) : '',
      exp: Number(s.exp) || 0,
      createdAt: Number(s.createdAt) || 0,
    }
  } catch {
    return null
  }
}

function idSessionCookie(id, request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${COOKIE_NAME}=${encodeURIComponent(id)}; Path=/; Max-Age=${ID_SESSION_TTL}; HttpOnly; SameSite=Lax${secure}`
}

/** 清 Cookie 的属性要和下发时完全一致，否则部分浏览器不会真正删掉 */
function clearIdSessionCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
}

/**
 * 会话续期：剩余寿命不足 ID_SESSION_RENEW 时才写一次 KV，避免每次访问都产生写入。
 * @returns {Promise<string|null>} 需要下发的 Set-Cookie；没续期则为 null
 */
async function maybeRenewSession(request, env, session) {
  if (!session) return null
  const now = Date.now()
  if (session.exp - now > ID_SESSION_RENEW * 1000) return null
  session.exp = now + ID_SESSION_TTL * 1000
  await env.STATE.put(
    idSessionKey(session.id),
    JSON.stringify({
      userids: session.userids,
      nicks: session.nicks,
      profiles: session.profiles,
      last: session.last,
      createdAt: session.createdAt,
      exp: session.exp,
    }),
    { expirationTtl: ID_SESSION_TTL }
  )
  return idSessionCookie(session.id, request)
}

/** 当前请求的身份：admin / user / null（管理员也带会话，方便显示自己验证过哪些账号） */
async function whoami(request, env) {
  const session = await loadIdSession(request, env)
  // 带着 X-Auth 来的管理请求统一走失败锁定，防止在 /api/accounts 上无限猜口令
  const gate = await adminGuard(request, env, { countFailures: !session })
  if (gate.admin) return { role: 'admin', session }
  if (session) return { role: 'user', session }
  return { role: null, session: null }
}

/* ---------- 扫码用户加号配额 ---------- */
// 扫码用户每天最多 N 次「新增账号」，同一个 IP 累计最多 M 个不同账号。
// 管理员不受限；重复扫已有账号只是更新凭证，不消耗配额。
// 数值由管理员在网页「账号管理 → 扫码用户权限」里调，存在 KV 的 guestcfg 键上。
const DEFAULT_DAILY_LIMIT = 3
const DEFAULT_ACCT_LIMIT = 2
const LIMIT_MIN = 0
const LIMIT_MAX = 50
const DEFAULT_TOTAL_LIMIT = 300
const TOTAL_LIMIT_MIN = 0
const TOTAL_LIMIT_MAX = 1000
const TOTAL_LIMIT_MSG = '当前服务人数已达上限，请自行部署该项目继续使用。'
const GUEST_CFG_KEY = 'guestcfg'

/** 读管理员配置的配额；没配过就用默认值，非法值一律夹回范围内 */
async function readGuestConfig(env) {
  const fallback = {
    dailyLimit: DEFAULT_DAILY_LIMIT,
    acctLimit: DEFAULT_ACCT_LIMIT,
    totalLimit: DEFAULT_TOTAL_LIMIT,
    updatedAt: null,
  }
  const raw = await env.STATE.get(GUEST_CFG_KEY)
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    const clamp = (v, d) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return d
      return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.floor(n)))
    }
    const clampTotal = (v, d) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return d
      return Math.min(TOTAL_LIMIT_MAX, Math.max(TOTAL_LIMIT_MIN, Math.floor(n)))
    }
    return {
      dailyLimit: clamp(parsed.dailyLimit, DEFAULT_DAILY_LIMIT),
      acctLimit: clamp(parsed.acctLimit, DEFAULT_ACCT_LIMIT),
      totalLimit: clampTotal(parsed.totalLimit, DEFAULT_TOTAL_LIMIT),
      updatedAt: parsed.updatedAt || null,
    }
  } catch {
    // 配置损坏时不要悄悄回退到默认值（可能比管理员设定更宽松）：
    // 标记 corrupt，由配额判断按 fail-closed 处理。
    return { ...fallback, totalLimit: 0, corrupt: true }
  }
}

/** 北京时间的日期串，跨天按国内零点算 */
function cnDate(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

const addDayKey = (ip, d = cnDate()) => `addday:${ip}:${d}`
const addAcctKey = (ip) => `addacct:${ip}`
const claimDayKey = (ip, d = cnDate()) => `claimday:${ip}:${d}`

async function readAddedAccounts(env, ip) {
  const raw = await env.STATE.get(addAcctKey(ip))
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.map(String) : []
  } catch {
    return []
  }
}

/** 当前 IP 的加号配额快照，前端直接拿去显示；总账号上限是全局值，管理员也受它约束 */
async function readAddQuota(env, ip, role, accountState = null) {
  const cfg = await readGuestConfig(env)
  const totalUsed = (accountState || (await readState(env))).accounts.length
  const totalLimit = cfg.totalLimit
  const totalLeft = Math.max(0, totalLimit - totalUsed)
  const totalFull = totalUsed >= totalLimit
  const total = { totalLimit, totalUsed, totalLeft, totalFull }
  if (role === 'admin') {
    return {
      unlimited: true,
      dailyLimit: cfg.dailyLimit,
      used: 0,
      left: cfg.dailyLimit,
      acctLimit: cfg.acctLimit,
      acctUsed: 0,
      acctLeft: cfg.acctLimit,
      canAdd: !totalFull,
      ...total,
    }
  }
  if (cfg.corrupt) {
    return {
      unlimited: false,
      dailyLimit: 0,
      used: 0,
      left: 0,
      acctLimit: 0,
      acctUsed: 0,
      acctLeft: 0,
      canAdd: false,
      ...total,
    }
  }
  const [usedRaw, added] = await Promise.all([
    env.STATE.get(addDayKey(ip)),
    readAddedAccounts(env, ip),
  ])
  const used = Number(usedRaw) || 0
  const left = Math.max(0, cfg.dailyLimit - used)
  const acctLeft = Math.max(0, cfg.acctLimit - added.length)
  return {
    unlimited: false,
    dailyLimit: cfg.dailyLimit,
    used,
    left,
    acctLimit: cfg.acctLimit,
    acctUsed: added.length,
    acctLeft,
    canAdd: left > 0 && acctLeft > 0 && !totalFull,
    ...total,
  }
}

/* ---------- 账号写入锁 ---------- */
// KV 没有 CAS；用带过期时间的锁串行化「数人数 → 写入账号」这段临界区。
// 锁在写入后做一次回读确认，释放时也只删除自己持有的那一把。
const ACCOUNT_LOCK_KEY = 'accounts:lock'
const ACCOUNT_LOCK_TTL = 60 // Workers KV 的 expirationTtl 最小为 60 秒
const ACCOUNT_LOCK_LEASE_MS = 20000
const ACCOUNT_LOCK_WAIT_MS = 2000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function quotaError(code, message, extra = {}) {
  const e = new Error(message)
  e.code = code
  Object.assign(e, extra)
  return e
}

async function acquireAccountLock(env) {
  // D1 模式：靠条件 UPDATE 原子抢锁，不需要 KV 回读确认
  if (hasD1(env)) return d1AcquireLock(env, ACCOUNT_LOCK_KEY, ACCOUNT_LOCK_LEASE_MS, ACCOUNT_LOCK_WAIT_MS)
  const token = crypto.randomUUID()
  const deadline = Date.now() + ACCOUNT_LOCK_WAIT_MS
  while (Date.now() < deadline) {
    const raw = await env.STATE.get(ACCOUNT_LOCK_KEY)
    let until = 0
    if (raw) {
      const i = String(raw).lastIndexOf('|')
      until = i >= 0 ? Number(String(raw).slice(i + 1)) || 0 : Number(raw) || 0
    }
    if (until > Date.now()) {
      await sleep(100)
      continue
    }
    const value = `${token}|${Date.now() + ACCOUNT_LOCK_LEASE_MS}`
    await env.STATE.put(ACCOUNT_LOCK_KEY, value, { expirationTtl: ACCOUNT_LOCK_TTL })
    await sleep(35)
    const seen = await env.STATE.get(ACCOUNT_LOCK_KEY)
    if (seen === value) return { value }
    await sleep(70)
  }
  return null
}

async function releaseAccountLock(env, lock) {
  if (!lock) return
  if (hasD1(env)) {
    await d1ReleaseLock(env, ACCOUNT_LOCK_KEY, lock).catch(() => {})
    return
  }
  try {
    const seen = await env.STATE.get(ACCOUNT_LOCK_KEY)
    if (seen === lock.value) await env.STATE.delete(ACCOUNT_LOCK_KEY)
  } catch {
    // 释放失败由 TTL 兜底
  }
}

/** 记一次新增：当日计数 +1（保留两天），并登记到该 IP 的账号集合 */
async function noteAdd(env, ip, userid) {
  const key = addDayKey(ip)
  const used = Number(await env.STATE.get(key)) || 0
  await env.STATE.put(key, String(used + 1), { expirationTtl: 172800 })
  const added = await readAddedAccounts(env, ip)
  if (!added.includes(String(userid))) {
    added.push(String(userid))
    await env.STATE.put(addAcctKey(ip), JSON.stringify(added))
  }
}

/** 单 IP 每天还能扫码验证几次 */
async function readClaimLeft(env, ip) {
  const used = Number(await env.STATE.get(claimDayKey(ip))) || 0
  return { used, left: Math.max(0, CLAIM_DAILY_LIMIT - used), limit: CLAIM_DAILY_LIMIT }
}

async function noteClaim(env, ip) {
  const key = claimDayKey(ip)
  const used = Number(await env.STATE.get(key)) || 0
  await env.STATE.put(key, String(used + 1), { expirationTtl: 172800 })
}

/* ---------- 管理员口令失败锁定 ---------- */

async function lockedSeconds(env, ip) {
  const raw = await env.STATE.get(lockKey(ip))
  if (!raw) return 0
  const left = Math.ceil((Number(raw) - Date.now()) / 1000)
  return left > 0 ? left : 0
}

async function noteFailure(env, ip) {
  const prev = Number(await env.STATE.get(failKey(ip))) || 0
  const count = prev + 1
  if (count >= AUTH_MAX_FAILS) {
    await env.STATE.put(lockKey(ip), String(Date.now() + AUTH_LOCK_SECONDS * 1000), {
      expirationTtl: AUTH_LOCK_SECONDS,
    })
    await env.STATE.delete(failKey(ip))
    return { count, locked: true, left: 0 }
  }
  await env.STATE.put(failKey(ip), String(count), { expirationTtl: AUTH_LOCK_SECONDS })
  return { count, locked: false, left: AUTH_MAX_FAILS - count }
}

async function clearFailures(env, ip) {
  await env.STATE.delete(failKey(ip))
  await env.STATE.delete(lockKey(ip))
}

/** 网页发的版本号，/api/session 会带出来给前端做缓存对齐 */
function qrSvg(url) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

function sessionKey(id) {
  return `sess:${id}`
}

const RELOGIN_RE = /token\s*过期|账号不存在|登录失效|登录凭证已失效|凭证已失效|invalid\s*token/i

/** 账号元数据里只有管理员该看到的字段（谁加的、认领记录），发给扫码用户前剥掉 */
const ADMIN_ONLY_FIELDS = ['addedBy', 'lastClaimAt', 'claims']
/** 任何情况下都不下发给浏览器的字段：token 密文与加密元数据 */
const SECRET_FIELDS = ['tokenEnc', 'tokenRefreshedAt']

function stripSecret(account) {
  const out = { ...account }
  for (const k of SECRET_FIELDS) delete out[k]
  return out
}

/**
 * 金币状态下发给本人时的精简视图：只保留余额、进度、错误等前端展示需要的字段，
 * 不含福利内部 ID / 队列等实现细节。仅用于已开启金币的本人账号或管理员查看。
 */
function publicCoinState(coin, mode) {
  if (!coin || typeof coin !== 'object') return null
  const rawDaily = coin.dailyTried && typeof coin.dailyTried === 'object' ? coin.dailyTried : {}
  const dailyTried = {}
  for (const [k, v] of Object.entries(rawDaily)) dailyTried[k] = String(v)
  const vals = Object.values(dailyTried)
  const queue = Array.isArray(coin.taskQueue) ? coin.taskQueue : []
  const taskTotal = queue.length
  const taskDone = queue.filter((it) => it && Number(it.left) <= 0 && it.failed !== true).length
  const taskFailed = queue.filter((it) => it && it.failed === true).length
  const taskIdx = Number.isFinite(Number(coin.taskIdx)) ? Math.max(0, Number(coin.taskIdx)) : 0
  let curTask = null
  for (let i = taskIdx; i < queue.length; i += 1) {
    const it = queue[i]
    if (it && Number(it.left) > 0 && it.failed !== true) {
      curTask = { tid: Number(it.tid) || 0, name: String(it.name || ''), left: Number(it.left) || 0 }
      break
    }
  }
  const doubleRound = coin.double ? Math.max(0, Number(coin.double.round) || 0) : 0
  return {
    date: String(coin.date || ''),
    mode: normalizeCoinMode(mode || coin.mode),
    phase: String(coin.phase || 'sign'),
    before: coin.before ?? null,
    balance: coin.balance ?? null,
    gained: Math.max(0, Number(coin.gained) || 0),
    awards: Math.max(0, Number(coin.awards) || 0),
    rounds1105: Number(coin.rounds1105) || 0,
    max1105: Number(coin.max1105) || 35,
    vipSeconds: Number(coin.vipSeconds) || 0,
    sign: String(coin.sign || ''),
    listen: coin.listen || 0,
    dailyTried,
    dailyOk: vals.filter((v) => v === 'ok').length,
    dailyFail: vals.filter((v) => v.startsWith('fail')).length,
    scanIdx: Number(coin.scanIdx) || 0,
    welfareRemaining: Array.isArray(coin.welfareQueue) ? coin.welfareQueue.length : 0,
    taskDone,
    taskTotal,
    taskFailed,
    taskCurrent: curTask,
    doubleActive: Boolean(coin.double),
    doubleRound,
    doubleMax: AG_MAX_DOUBLE,
    done: coin.done === true,
    lastError: String(coin.lastError || ''),
    risk: coin.risk === true,
    updatedAt: Number(coin.updatedAt) || 0,
    lastRunAt: Number(coin.lastRunAt) || 0,
    nextAt: Number(coin.nextAt) || 0,
    retryAt: Number(coin.retryAt) || 0,
  }
}

/**
 * 扫码用户视角的账号脱敏：隐藏管理字段，但保留本人金币开关与精简金币状态，
 * 这样管理端开启金币后用户端可以显示余额与进度并手动执行。
 */
function stripAdminFields(account, env) {
  const out = stripSecret(account)
  for (const k of ADMIN_ONLY_FIELDS) delete out[k]
  out.coinEnabled = coinEnabledFor(env, account)
  out.coinMode = coinModeFor(env, account)
  out.coin = publicCoinState(account.coin, out.coinMode)
  return out
}

/** 公共统计：只有数字，不含昵称 / userid / VIP 等任何账号细节 */
function publicStats(state) {
  const today = cnDate()
  let done = 0
  let wait = 0
  let err = 0
  for (const a of state.accounts) {
    const ck = a.checkin && a.checkin.date === today ? a.checkin : null
    // 只有领满当天次数（或服务端明确 quota）才算「已完成」，避免只领了 1～2 次也被统计成已签。
    const full = Boolean(ck && (ck.quota || (Number(ck.claims) || 0) >= (Number(ck.adTotal) || CLAIM_MAX)))
    if (RELOGIN_RE.test(String(a.error || ''))) err += 1
    else if (full) done += 1
    else if (ck && ck.risk) err += 1
    else if (a.ok === false) err += 1
    else wait += 1
  }
  return { total: state.accounts.length, done, wait, err, today }
}

function claimedList(session, state) {
  if (!session) return []
  return session.userids.map((id) => ({
    userid: id,
    nickname: session.nicks[id] || '',
    inList: state.accounts.some((a) => String(a.userid) === id),
    profile: session.profiles[id] || null,
    current: session.last ? session.last === id : false,
  }))
}

/* ---------- 账号资料（头像 / 听歌等级 / 听歌时长） ---------- */

const NICK_KEYS = ['nickname', 'nick', 'username', 'user_name']
const SIGN_KEYS = ['signature', 'sign', 'memo']

function pickStr(obj, keys) {
  for (const k of keys) {
    const v = obj && obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function pickNum(obj, keys) {
  for (const k of keys) {
    if (!obj || obj[k] === undefined || obj[k] === null || obj[k] === '') continue
    const n = Number(obj[k])
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * 读接口返回：只有 status=1 且 data 是对象才算成功。
 * 酷狗出错时 data 可能是字符串（例如「请求参数错误」）甚至 null，不能当成资料用。
 */
function readData(res, name) {
  if (res.status !== 'fulfilled') {
    return { data: null, error: String((res.reason && res.reason.message) || res.reason).slice(0, 120) }
  }
  const v = res.value
  if (!v || typeof v !== 'object') return { data: null, error: `${name} 返回的不是 JSON 对象` }
  if (v.status !== undefined && Number(v.status) !== 1) {
    return { data: null, error: `${name} status=${v.status} error_code=${v.error_code ?? '-'}` }
  }
  if (v.error_code !== undefined && Number(v.error_code) !== 0) {
    return { data: null, error: `${name} error_code=${v.error_code}` }
  }
  const d = v.data
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { data: null, error: `${name} 没有返回 data` }
  return { data: d, error: '' }
}

/**
 * 扫码成功后顺手抓一次账号资料。两个接口互相独立，任何一个失败都不影响登录。
 * 只留页面要用的几个字段，存在自己的会话里（不含 token，也不留生日 / 职业之类的原始返回）。
 */
async function fetchProfile({ token, userid, nickname, qrRaw }) {
  const profile = { nickname: nickname || '', fetchedAt: Date.now() }
  const [infoRes, gradeRes] = await Promise.allSettled([
    getMyUserInfo({ token, userid }),
    getGradeInfo({ token, userid }),
  ])
  const info = readData(infoRes, 'userinfo')
  const grade = readData(gradeRes, 'grade')

  if (info.data) {
    const d = info.data
    profile.nickname = pickStr(d, NICK_KEYS) || profile.nickname
    // 详情接口没给头像时退回扫码返回里的头像，避免登录后头像时有时无
    profile.avatar = pickAvatar(d) || (qrRaw ? pickAvatar(qrRaw) : '')
    profile.signature = pickStr(d, SIGN_KEYS)
    const province = pickStr(d, ['province', 'province_name'])
    const city = pickStr(d, ['city', 'city_name'])
    profile.region = [province, city].filter(Boolean).join(' ')
  } else if (qrRaw) {
    // 资料接口没拿到就退而求其次：扫码接口的返回里也可能带头像
    profile.avatar = pickAvatar(qrRaw)
  }

  if (grade.data) {
    const g = grade.data
    const num = (keys) => pickNum(g, keys)
    const level = num(['p_grade', 'grade', 'level'])
    const listenSec = num(['d_sec', 'total_sec', 'listen_sec'])
    const point = num(['p_current_point', 'point'])
    const gradePoint = num(['p_grade_point'])
    const nextLevel = num(['p_next_grade'])
    const nextPoint = num(['p_next_grade_point'])
    if (level !== null) profile.level = level
    if (listenSec !== null) profile.listenSec = listenSec
    if (point !== null) profile.point = point
    if (gradePoint !== null) profile.gradePoint = gradePoint
    if (nextLevel !== null) profile.nextLevel = nextLevel
    if (nextPoint !== null) profile.nextPoint = nextPoint
  }

  profile.ok = Boolean(info.data || grade.data)
  if (info.error) profile.infoError = info.error
  if (grade.error) profile.gradeError = grade.error
  return profile
}

/** 「我的」页账号资料后台自动刷新的最小间隔（毫秒） */
const PROFILE_REFRESH_MS = 5 * 60 * 1000
const PROFILE_REFRESH_CONCURRENCY = 4
/**
 * 资料刷新的进程内节流表：sessionId -> 上次真正拉取上游的时间。
 * 资料只随本次响应返回、不再写回 KV（免费版 KV 写入是签到额度的瓶颈），
 * 同一 isolate 内用内存时间戳避免频繁请求反复打上游；换 isolate 最多少节流一次，无害。
 */
const profileRefreshMemo = new Map()

/** 只取头像（签到面板用）：账号记录里没有头像时补一次，避免连带请求等级接口 */
async function fetchAccountAvatar(env, acc) {
  if (!acc || !acc.tokenEnc) return ''
  const token = await openToken(env, acc.tokenEnc)
  if (!token) return ''
  try {
    const res = await getMyUserInfo({ token, userid: acc.userid })
    // readData 接收的是 Promise.allSettled 的结果形态，这里手工包一层
    const info = readData({ status: 'fulfilled', value: res }, 'userinfo')
    return info.data ? pickAvatar(info.data) : ''
  } catch {
    return ''
  }
}

/** 头像补拉最小间隔：拿不到头像（资料接口失败/没给）也要隔一段时间再试 */
const AVATAR_RETRY_MS = 24 * 3600 * 1000

/**
 * 给签到面板里缺头像的账号补真实头像，写回账号记录。
 * 限制每次请求最多处理 limit 个，避免账号多时把接口拖慢；
 * 成功写入 avatar，失败/没拿到也写一个时间戳避免每次刷新都打上游。
 * @returns {Promise<Map<string,string>>} userid -> avatar
 */
async function refreshAccountAvatars(env, state, { limit = 2, skip = null } = {}) {
  const now = Date.now()
  const found = new Map()
  const targets = []
  for (const acc of state.accounts) {
    const id = String(acc.userid)
    if (skip && skip.has(id)) continue
    if (acc.avatar) continue
    if (!acc.tokenEnc) continue
    if (acc.avatarFetchedAt && now - Number(acc.avatarFetchedAt) < AVATAR_RETRY_MS) continue
    targets.push(acc)
    if (targets.length >= limit) break
  }
  if (!targets.length) return found

  const patches = []
  await Promise.all(
    targets.map(async (acc) => {
      const avatar = await fetchAccountAvatar(env, acc)
      const id = String(acc.userid)
      if (avatar) found.set(id, avatar)
      patches.push({
        userid: id,
        patch: { ...(avatar ? { avatar } : {}), avatarFetchedAt: Date.now() },
      })
    })
  )
  if (patches.length) {
    try {
      await applyAccountPatches(env, patches)
      // 同步内存里的 state，后面的账号列表直接用上新头像
      const byId = new Map(patches.map((p) => [p.userid, p.patch]))
      for (const acc of state.accounts) {
        const patch = byId.get(String(acc.userid))
        if (patch) Object.assign(acc, patch)
      }
    } catch {
      // 写失败只影响下次刷新，不影响本次返回
    }
  }
  return found
}

/**
 * 登录态下自动刷新「我的」页账号资料：
 * 用账号入库的加密凭证（tokenEnc）重新拉取头像 / 等级 / 听歌时长，
 * 只覆盖本会话已验证过、且在签到列表里的账号。
 * - 资料未过期（默认 5 分钟）时直接跳过，避免每次请求都打上游；
 * - 单个账号失败保留旧资料，下次再试；
 * - 不再写回会话 KV：新资料只随本次响应返回（省掉免费版最紧张的 KV 写入）。
 * @returns {Promise<number>} 成功刷新几个账号
 */
async function refreshSessionProfiles(env, session, state, { force = false } = {}) {
  if (!session || !Array.isArray(session.userids) || !session.userids.length) return 0
  const now = Date.now()
  // 进程内节流：同一 isolate 上每个会话 5 分钟内最多真正拉一次上游。
  const memoAt = profileRefreshMemo.get(session.id) || 0
  if (!force && now - memoAt < PROFILE_REFRESH_MS) return 0
  profileRefreshMemo.set(session.id, now)
  if (profileRefreshMemo.size > 2000) profileRefreshMemo.clear()
  const targets = []
  for (const id of session.userids) {
    const acc = state.accounts.find((a) => String(a.userid) === String(id))
    if (!acc || !acc.tokenEnc) continue
    const prev = session.profiles[id]
    const fresh = prev && now - Number(prev.fetchedAt || 0) < PROFILE_REFRESH_MS
    if (!force && fresh) continue
    const token = await openToken(env, acc.tokenEnc)
    if (!token) continue
    targets.push({ id, token, acc })
  }
  if (!targets.length) return 0

  let refreshed = 0
  let cursor = 0
  const worker = async () => {
    while (cursor < targets.length) {
      const t = targets[cursor++]
      try {
        const profile = await fetchProfile({
          token: t.token,
          userid: t.id,
          nickname: t.acc.nickname || '',
        })
        if (!profile || !profile.ok) continue
        session.profiles[t.id] = profile
        if (profile.nickname) session.nicks[t.id] = profile.nickname
        refreshed += 1
      } catch {
        // 单账号资料失败不影响其他账号
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(PROFILE_REFRESH_CONCURRENCY, targets.length) }, worker)
  )
  // 不再 env.STATE.put 回会话：刷新后的 profiles 已在内存里，
  // /api/accounts 的 claimedList(session) / sessionProfiles 会把新资料带给前端。
  return refreshed
}

/* =====================================================================
 * 凭证存储 + 每日签到（全部在 Worker 内跑，不再依赖 GitHub Actions）
 *   - token 用 AES-GCM 加密后存在账号记录里（tokenEnc），只在签到那一刻解开；
 *   - Cron 每 5 分钟推进一小步：先听歌，再领 1 次 VIP，一天领满 8 次；
 *   - 页面侧永远拿不到 token，接口返回里也没有 token。
 * ===================================================================== */

const RELOGIN_MSG = '登录凭证已失效，重新扫码即可恢复'
const CLAIM_MAX = 8
const FAIL_MAX = 3
const RISK_MSG = '风控/需验证（51002）'
const RISK_RETRY_MS = 60 * 60 * 1000

/** 上游错误响应里的可读文案：只用于 lastError，方便定位 error_code */
function apiErrorText(r) {
  const s = r && (r.error_msg || r.msg || r.message || r.error)
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80)
}

function b64ToBytes(b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToB64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

let acctKeyCache = null
/**
 * 加密密钥：优先用 ACCT_KEY（32 字节 base64），没配就用 ADMIN_TOKEN 派生一个。
 * 两种方式都只在 Worker 内部使用，浏览器永远看不到。
 * 缓存按"原始配置"记账：同一 isolate 里如果密钥变了（改了 ACCT_KEY / 换了环境），
 * 会重新导入，而不是继续用旧的那把。
 */
function acctKey(env) {
  const raw = String(env.ACCT_KEY || '').trim()
  const seedStr = `kg-acct|${env.ADMIN_TOKEN || ''}|${env.SYNC_TOKEN || 'kgcheckin'}`
  const sig = raw || seedStr
  if (acctKeyCache && acctKeyCache.sig === sig) return acctKeyCache.promise
  const promise = (async () => {
    if (raw) {
      try {
        const bytes = b64ToBytes(raw)
        if (bytes.length === 32) {
          return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
        }
      } catch {
        // 配错了就退回派生密钥，不让整个站点挂掉
      }
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seedStr))
    return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
  })()
  acctKeyCache = { sig, promise }
  return promise
}

async function sealToken(env, token) {
  const key = await acctKey(env)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token))
  return { v: 1, iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct)) }
}

async function openToken(env, sealed) {
  if (!sealed || !sealed.ct || !sealed.iv) return ''
  try {
    const key = await acctKey(env)
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(sealed.iv) },
      key,
      b64ToBytes(sealed.ct)
    )
    return new TextDecoder().decode(buf)
  } catch {
    return ''
  }
}

/** 听歌领取每天 +1 天（24 小时）；看广告每次 +3 小时，8 次共 +1 天 */
const VIP_DAY_HOURS = 24
const AD_VIP_HOURS_DEFAULT = 3

function emptyCheckin(today) {
  return {
    date: today, listen: 0, claims: 0, quota: false, done: false, fails: 0, risk: false, nextRetryAt: 0, lastAt: 0,
    adHour: AD_VIP_HOURS_DEFAULT, adHours: 0, adDone: 0, adTotal: CLAIM_MAX, vipHours: 0,
  }
}

/**
 * 结算当天实际到账的 VIP 时长（小时），写回 checkin.vipHours。
 * - 听歌领取成功（含 130012 已领过）：+1 天（24 小时）；
 * - 看广告每次 +award_vip_hour 小时（接口没给就按 3 小时），8 次共 +1 天；
 * - 旧记录没有 adHours / vipHours 时按 claims 次数折算，保证老数据也能显示正确天数。
 */
function settleVipHours(ck) {
  if (!ck || typeof ck !== 'object') return 0
  const adHour = Number(ck.adHour) > 0 ? Number(ck.adHour) : AD_VIP_HOURS_DEFAULT
  const adTotal = Number(ck.adTotal) > 0 ? Number(ck.adTotal) : CLAIM_MAX
  ck.adHour = adHour
  ck.adTotal = adTotal
  let adHours = Number.isFinite(Number(ck.adHours)) ? Number(ck.adHours) : (Number(ck.claims) || 0) * adHour
  const adDone = Math.max(Number(ck.claims) || 0, Number(ck.adDone) || 0)
  adHours = Math.max(adHours, adDone * adHour)
  if (ck.quota || adDone >= adTotal) adHours = Math.max(adHours, adTotal * adHour)
  ck.adDone = Math.min(adTotal, Math.max(adDone, ck.quota || adDone >= adTotal ? adTotal : adDone))
  ck.adHours = adHours
  ck.vipHours = ((ck.listen === 1 || ck.listen === 2) ? VIP_DAY_HOURS : 0) + adHours
  return ck.vipHours
}

/**
 * 合并看广告接口返回的服务端计数与到账时长。
 * 接口成功时 data 里可能带 done/total/remain/award_vip_hour；
 * 30002 表示今天次数用光，按 total 折算广告到账时长（在 APP 里领过的也算）。
 */
function mergeAdResponse(ck, r) {
  const d = r && r.data && typeof r.data === 'object' ? r.data : null
  const num = (keys) => {
    if (!d) return null
    for (const k of keys) {
      const v = d[k]
      if (v === undefined || v === null || v === '') continue
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return null
  }
  const award = num(['award_vip_hour', 'awardVipHour', 'vip_hour'])
  if (award !== null && award > 0 && award <= VIP_DAY_HOURS) ck.adHour = award
  const total = num(['total'])
  if (total !== null && total > 0 && total <= 100) ck.adTotal = Math.floor(total)
  const done = num(['done'])
  if (done !== null && done >= 0) ck.adDone = Math.max(Number(ck.adDone) || 0, Math.floor(done))
  const remain = num(['remain'])
  if (remain !== null && remain <= 0) ck.adDone = Math.max(Number(ck.adDone) || 0, ck.adTotal)
  if (Number(r?.error_code) === 30002) ck.adDone = Math.max(Number(ck.adDone) || 0, ck.adTotal)
  ck.adDone = Math.max(Number(ck.adDone) || 0, Number(ck.claims) || 0)
  const adHour = Number(ck.adHour) > 0 ? Number(ck.adHour) : AD_VIP_HOURS_DEFAULT
  ck.adHours = Math.max(Number(ck.adHours) || 0, ck.adDone * adHour)
  return ck
}

/* ---------- 每日签到时间（一律按北京时间算） ---------- */

/** 没设时间 = 零点第一跳就开始（等于「尽量早」） */
const DEFAULT_START = '00:00'

/** 'HH:MM' → 当天第几分钟；格式不对返回 null */
function parseHM(v) {
  const m = String(v || '').trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

/** 现在是北京时间当天第几分钟 */
function bjMinutes(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

/** 随机时段配置：{start,end} 的分钟数；没有或不合法返回 null */
function checkinWindowOf(acc) {
  const w = acc && acc.checkinWindow
  if (!w || typeof w !== 'object') return null
  const start = parseHM(w.start)
  const end = parseHM(w.end)
  if (start === null || end === null || end <= start) return null
  return { start, end }
}

/** 稳定的 32 位 FNV-1a：前端 accountStatus 用同一公式算当天随机时间 */
function scheduleHash(text) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * 当天随机开始时间（分钟）：从时段内 5 分钟节点里按 日期+userid+时段 稳定抽取。
 * 同一天多次 Cron 得到同一个时间，不会反复重抽；跨天自动换一个时间。
 */
function randomTargetMinute(acc, date, win = checkinWindowOf(acc)) {
  if (!win) return null
  const first = Math.ceil(win.start / 5) * 5
  const last = Math.floor(win.end / 5) * 5
  if (first > last) return win.start
  const slots = Math.floor((last - first) / 5) + 1
  const h = scheduleHash(`${date}|${acc.userid}|${win.start}|${win.end}`)
  return first + (h % slots) * 5
}

/** 这个账号今天几点开始（分钟）；随机模式返回当天抽中的时间 */
function startMinutes(acc, date = cnDate()) {
  const win = checkinWindowOf(acc)
  if (win) return randomTargetMinute(acc, date, win)
  const m = parseHM(acc && acc.checkinAt)
  return m === null ? 0 : m
}

/** 今天到点了吗 */
function isDue(acc, nowMin = bjMinutes(), date = cnDate()) {
  return nowMin >= startMinutes(acc, date)
}

/**
 * 今天这个账号还有没有活要干。scheduled() 的 due 预判与 runSigninTick 的过滤必须用同一套条件，
 * 否则「预判有活」但实际全被过滤掉 → 每跳白拿一次 cron:lock（288 次写/天）。
 */
function isPending(acc, today, nowMin, nowMs = Date.now()) {
  if (acc.checkin && acc.checkin.date === today) {
    if (acc.checkin.done) return false
    if (acc.checkin.risk && Number(acc.checkin.nextRetryAt || 0) > nowMs) return false
    // 今天已经领到过至少一次（手动「立即领取」或之前自动领过）：已经处于进行中，
    // 继续按工作跳往满额推进，不再被随机时段拦住（否则手动领 1 次后会一直等到当天随机时刻）。
    if ((Number(acc.checkin.claims) || 0) > 0) return true
  }
  return isDue(acc, nowMin, today)
}

/**
 * 推进一个账号的当天领取进度（一次只领 maxClaims 次，默认 1）。
 * 听歌：0 未做 / 1 成功 / 2 今日已领过
 * @returns {Promise<{patch: object, checkin: object|null, calls: number}>}
 */
async function signinStep(env, acc, { maxClaims = 1 } = {}) {
  const today = cnDate()
  const prev = acc.checkin && acc.checkin.date === today ? acc.checkin : null
  const ck = prev ? { ...prev } : emptyCheckin(today)
  const patch = {}
  let calls = 0

  const token = await openToken(env, acc.tokenEnc)
  if (!token) {
    // 没有可用凭证（还没导入 / 密钥换了 / 解密失败）：直接判为需要重新扫码，
    // 但只在当天第一次写一次，后面 tick 不再重复写 KV
    if (prev && prev.done && acc.error === RELOGIN_MSG) return { patch: {}, checkin: null, calls: 0 }
    settleVipHours(ck)
    return {
      patch: { ok: false, error: RELOGIN_MSG },
      checkin: { ...ck, done: true, lastAt: Date.now() },
      calls: 0,
    }
  }

  const cred = { token, userid: acc.userid }

  // 周日换一次新 token。成功才记 tokenRefreshedAt；失败就隔 6 小时再试，
  // 老 token 继续用，避免失败也永久标记成"今天已刷新"。
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const nowMs = Date.now()
  const retryAt = Number(acc.tokenRefreshNextAt) || 0
  if (bj.getUTCDay() === 0 && acc.tokenRefreshedAt !== today && nowMs >= retryAt) {
    calls++
    try {
      const r = await refreshLoginToken(cred)
      if (r.ok && r.token) {
        if (r.token !== token) {
          cred.token = r.token
          patch.tokenEnc = await sealToken(env, r.token)
        }
        patch.tokenRefreshedAt = today
        patch.tokenRefreshNextAt = 0
        patch.tokenRefreshOk = true
      } else {
        patch.tokenRefreshNextAt = nowMs + 6 * 3600 * 1000
      }
    } catch {
      patch.tokenRefreshNextAt = nowMs + 6 * 3600 * 1000
    }
  }

  // 1) 听歌领取（每天一次）
  if (!ck.done && ck.listen === 0) {
    calls++
    try {
      const r = await listenSong(cred)
      if (Number(r?.status) === 1) {
        ck.listen = 1
        ck.fails = 0
        ck.risk = false
        delete ck.nextRetryAt
        ck.lastError = ''
      } else if (Number(r?.error_code) === 130012) {
        ck.listen = 2
        ck.fails = 0
        ck.risk = false
        delete ck.nextRetryAt
        ck.lastError = ''
      } else if (Number(r?.error_code) === 51002) {
        // 酷狗风控/需要安全验证：不要按普通失败累计到 done，隔一小时再试
        ck.risk = true
        ck.fails = 0
        ck.nextRetryAt = Date.now() + RISK_RETRY_MS
        ck.lastError = RISK_MSG
      } else {
        ck.fails += 1
        ck.risk = false
        delete ck.nextRetryAt
        ck.lastError = `听歌 status=${r?.status} code=${r?.error_code ?? '-'}${apiErrorText(r) ? ` msg=${apiErrorText(r)}` : ''}`
      }
    } catch {
      ck.fails += 1
      ck.risk = false
      delete ck.nextRetryAt
      ck.lastError = '听歌请求失败'
    }

    // 听歌失败就顺手验一下凭证：能确认是 token 废了就直接让用户重扫，不用等 3 次失败。
    if (ck.listen === 0 && !ck.authInvalid) {
      calls++
      const c = await checkAccount(cred)
      if (!c.ok && c.authInvalid) {
        ck.authInvalid = true
        ck.done = true
        ck.risk = false
        delete ck.nextRetryAt
      }
    }
  }

  // 2) 看广告领取（每天 8 次，本次 tick 最多领 maxClaims 次）
  let got = 0
  while (!ck.done && got < maxClaims && (ck.listen === 1 || ck.listen === 2)) {
    calls++
    let r
    try {
      r = await claimVip(cred)
    } catch {
      ck.fails += 1
      ck.lastError = '领取请求失败'
      break
    }
    if (Number(r?.status) === 1) {
      ck.claims += 1
      got += 1
      // 成功一次就把连续失败计数清零：同一跳内第二次被限流（30000）不应该把当天提前 done。
      ck.fails = 0
      ck.lastError = ''
      // 服务端返回的 done/total/remain/award_vip_hour 才是真实计数与到账时长；
      // 在 APP 里已经领过的次数也会体现在 done 里，这里以服务端为准。
      mergeAdResponse(ck, r)
      if (Number(ck.adDone) >= Number(ck.adTotal) || Number(r?.data?.remain) <= 0) {
        ck.quota = true
        ck.done = true
      }
    } else if (Number(r?.error_code) === 30002) {
      // 今天次数已用光，属于正常完成
      ck.quota = true
      ck.done = true
      mergeAdResponse(ck, r)
      break
    } else if (Number(r?.error_code) === 51002) {
      // 看广告领取也会触发风控：与听歌同口径，进入风控状态并延迟重试，不按普通失败收尾
      ck.risk = true
      ck.fails = 0
      ck.nextRetryAt = Date.now() + RISK_RETRY_MS
      ck.lastError = RISK_MSG
      break
    } else {
      ck.fails += 1
      ck.lastError = `领取 status=${r?.status} code=${r?.error_code ?? '-'}${apiErrorText(r) ? ` msg=${apiErrorText(r)}` : ''}`
      break
    }
  }

  if (ck.claims >= (Number(ck.adTotal) || CLAIM_MAX)) ck.done = true
  if (!ck.risk && ck.fails >= FAIL_MAX) ck.done = true
  settleVipHours(ck)
  ck.lastAt = Date.now()

  // 3) 收尾：写回当天状态
  const already = ck.listen === 2 && ck.claims === 0
  const gotAny = ck.claims > 0 || ck.quota || already
  // 已经领到过就算今天成功（哪怕后面被限流/失败提前收工），失败只在"一次都没领到"时才报
  const ok = gotAny && !ck.authInvalid
  const risk = Boolean(ck.risk) && !ck.authInvalid

  if (ck.done) {
    let vipExpiry = acc.vipExpiry || ''
    if (!ck.authInvalid) {
      try {
        calls++
        const v = await vipDetail(cred)
        if (v.ok && v.vipExpiry) vipExpiry = v.vipExpiry
      } catch {
        // 查不到就沿用旧值
      }
    }
    Object.assign(patch, {
      lastCheckin: today,
      ok,
      note: ok && already ? 'already' : '',
      vipExpiry,
      error: ck.authInvalid ? RELOGIN_MSG : ok ? '' : ck.lastError || '今日未领取成功',
    })
  } else if (risk) {
    Object.assign(patch, { lastCheckin: today, ok: false, note: '', error: RISK_MSG })
  } else if (gotAny) {
    // 已经领到至少一次就先记成"今日已签"，后台继续把 8 次领满
    Object.assign(patch, { lastCheckin: today, ok: true, note: already ? 'already' : '', error: '' })
  }

  return { patch, checkin: ck, calls, gained: got }
}

/**
 * 所有「读整键 accounts → 改 → 写回」的路径统一走这里：拿锁 → 读最新 → mutate → 写回。
 * 以前只有 upsertAccount 拿锁，其它写入（删号 / 改时间 / 签到补丁 / 认领元数据）都是
 * 无锁读改写，并发时会互相覆盖（KV 没有 CAS）。mutate(state) 返回要写回的 state；
 * 返回 null 表示本次不写。
 */
async function mutateAccounts(env, mutate) {
  const lock = await acquireAccountLock(env)
  if (!lock) throw quotaError('account_busy', '当前操作较多，请稍后重试')
  try {
    const state = await readState(env)
    assertStateWritable(state)
    const next = await mutate(state)
    if (next) await persistAccountsState(env, state, next)
    return next
  } finally {
    await releaseAccountLock(env, lock)
  }
}

/**
 * 按 userid 打补丁；账号期间被删掉就跳过，不会被签到写回来。
 * 现在整段读改写都在账号锁里，不会和删号 / 改时间 / 认领元数据互相覆盖。
 */
async function applyAccountPatches(env, items) {
  if (!items.length) return
  await mutateAccounts(env, (state) => {
    const byId = new Map(state.accounts.map((a) => [String(a.userid), a]))
    let touched = false
    for (const it of items) {
      const cur = byId.get(String(it.userid))
      if (!cur) continue
      const next = { ...cur, ...it.patch }
      if (it.checkin) next.checkin = it.checkin
      if (it.patch && it.patch.lastCheckin === cnDate()) touched = true
      byId.set(String(it.userid), next)
    }
    const accounts = [...byId.values()].sort((a, b) =>
      String(a.addedAt || '').localeCompare(String(b.addedAt || ''))
    )
    return {
      accounts,
      updatedAt: touched ? new Date().toISOString() : state.updatedAt,
      source: touched ? 'checkin' : state.source,
    }
  })
}

/** 新增 / 更新一个账号的凭证（扫码「加入自动签到」时调用） */
async function upsertAccount(env, { userid, nickname, avatar, tokenEnc, addedBy }) {
  const lock = await acquireAccountLock(env)
  if (!lock) throw quotaError('account_busy', '当前加入人数较多，请稍后重试')
  try {
    const state = await readState(env)
    assertStateWritable(state)
    const accounts = state.accounts.slice()
    const idx = accounts.findIndex((a) => String(a.userid) === String(userid))
    const existed = idx >= 0
    if (!existed) {
      const cfg = await readGuestConfig(env)
      if (accounts.length >= cfg.totalLimit) {
        throw quotaError('total_limit', TOTAL_LIMIT_MSG, {
          totalLimit: cfg.totalLimit,
          totalUsed: accounts.length,
        })
      }
    }
    const today = cnDate()
    if (existed) {
      const prev = accounts[idx]
      const prevCk = prev.checkin && prev.checkin.date === today ? prev.checkin : null
      // 重新扫码更新凭证时保留当天进度，避免重复领取；
      // 只有凭证已确认失效或跨天时才从空进度开始。
      const keep = prevCk && !prevCk.authInvalid
      accounts[idx] = {
        ...prev,
        tokenEnc,
        checkin: keep ? prevCk : emptyCheckin(today),
        error: '',
        ...(nickname ? { nickname } : {}),
        ...(avatar ? { avatar } : {}),
      }
    } else {
      accounts.push({
        userid: String(userid),
        nickname: nickname || '',
        avatar: avatar || '',
        addedAt: new Date().toISOString(),
        addedBy: addedBy || 'user',
        tokenEnc,
        checkin: emptyCheckin(today),
      })
    }
    const nextState = { accounts, updatedAt: new Date().toISOString(), source: 'add', corrupt: false }
    await persistAccountsState(env, state, nextState)
    return { existed, state: nextState }
  } finally {
    await releaseAccountLock(env, lock)
  }
}

/**
 * 跑一轮签到：默认处理"今天还没领完、而且已经到点"的账号，每个账号最多领 maxClaims 次。
 * 处理顺序按 lastAt 从旧到新排，账号多了也是轮着来，不会总卡在前几个上。
 * @param {{only?: string, maxClaims?: number, limit?: number, src?: string, silent?: boolean}} opts
 *        silent=true 时只在有账号失败时才写运行日志（定时任务走这条，省掉每跳的 oplog 读写）
 */
function shouldRunCronNow(dueCount, minute) {
  const m = Number(minute)
  if (!Number.isInteger(m)) return true
  if (Number(dueCount) > SIGNIN_FAST_THRESHOLD) return m % SIGNIN_FAST_EVERY_MIN === 0
  return m % SIGNIN_SLOW_EVERY_MIN === 0
}

/** 同一账号两次自动领取之间至少隔 5 分钟，防止快车道把上游打出 30000。 */
function cronEligible(a, nowMs = Date.now()) {
  const last = Number(a && a.checkin && a.checkin.lastAt) || 0
  return !last || nowMs - last >= SIGNIN_MIN_GAP_MS
}

/** 定时任务选批：听歌还没完成的账号优先，但最多 8 个；其余名额给只需要广告领取的账号。 */
function pickCronBatch(pending, limit, today, nowMs = Date.now()) {
  const max = Math.max(1, Math.min(16, Number(limit) || 16))
  const sortOldest = (a, b) => Number(a.checkin && a.checkin.lastAt || 0) - Number(b.checkin && b.checkin.lastAt || 0)
  const listen = []
  const ads = []
  for (const a of pending || []) {
    if (!cronEligible(a, nowMs)) continue
    const ck = a && a.checkin && a.checkin.date === today ? a.checkin : null
    if (ck && (ck.listen === 1 || ck.listen === 2)) ads.push(a)
    else listen.push(a)
  }
  listen.sort(sortOldest)
  ads.sort(sortOldest)
  const pickedListen = listen.slice(0, Math.min(8, max))
  return pickedListen.concat(ads.slice(0, Math.max(0, max - pickedListen.length)))
}

async function runSigninTick(env, { only = '', maxClaims = 1, limit = 10, src = 'cron', silent = false, manual = false, cronBatch = false } = {}, preloadedState = null) {
  const state = preloadedState || (await readState(env))
  assertStateWritable(state)
  const today = cnDate()
  const nowMin = bjMinutes()
  let list = state.accounts
  if (only) {
    // 手工指定账号（管理页「立即签到」）不受定时约束
    list = list.filter((a) => String(a.userid) === String(only))
  } else {
    const pending = list
      .filter((a) => isPending(a, today, nowMin))
      .sort((a, b) => Number(a.checkin?.lastAt || 0) - Number(b.checkin?.lastAt || 0))
    list = cronBatch ? pickCronBatch(pending, limit, today) : pending
  }

  const results = []
  const details = []
  let calls = 0
  let totalGained = 0
  for (const acc of list.slice(0, limit)) {
    try {
      let target = acc
      if (only) {
        // 手动重试：当天因连续失败提前 done 的账号，允许用户主动再试一轮
        const prev = target.checkin && target.checkin.date === today ? target.checkin : null
        if (prev && prev.done && !prev.quota && !prev.authInvalid && Number(prev.claims || 0) < CLAIM_MAX) {
          target = { ...target, checkin: { ...prev, done: false, fails: 0 } }
        }
      }
      const r = await signinStep(env, target, { maxClaims })
      // 手动触发的时间戳单独记，供 /api/resign 的 30 秒防连点使用（不再借用会被 Cron 刷新的 lastAt）
      if (manual && r.checkin) r.checkin.lastManualAt = Date.now()
      calls += r.calls
      totalGained += Number(r.gained || 0)
      if (r.checkin || Object.keys(r.patch).length) {
        results.push({ userid: acc.userid, patch: r.patch, checkin: r.checkin })
        details.push({
          userid: acc.userid,
          nickname: acc.nickname || '',
          claims: r.checkin?.claims ?? null,
          listen: r.checkin?.listen ?? null,
          vipHours: r.checkin ? settleVipHours(r.checkin) : null,
          adHours: r.checkin?.adHours ?? null,
          adDone: r.checkin?.adDone ?? null,
          adTotal: r.checkin?.adTotal ?? null,
          fails: r.checkin?.fails ?? 0,
          lastError: r.checkin?.lastError || '',
          gained: Number(r.gained || 0),
          ok: r.patch.ok !== false,
          error: r.patch.error || '',
        })
      }
    } catch (e) {
      // 单账号异常隔离
      results.push({
        userid: acc.userid,
        patch: { ok: false, error: (e && e.message) || '签到异常' },
        checkin: null,
      })
      details.push({
        userid: acc.userid,
        nickname: acc.nickname || '',
        claims: null,
        listen: null,
        vipHours: null,
        adHours: null,
        adDone: null,
        adTotal: null,
        ok: false,
        error: (e && e.message) || '签到异常',
      })
    }
  }
  if (results.length) await applyAccountPatches(env, results)
  if (details.length) {
    if (!silent) {
      await logSignin(env, details, src)
    } else {
      // 定时任务只在有失败时才写运行日志：正常推进不再每跳读+写整个 oplog（省 KV 写与 CPU）。
      const bad = details.filter((d) => !d.ok || Number(d.fails) > 0)
      if (bad.length) await logSignin(env, bad, src)
    }
  }
  return { ticked: results.length, calls, claimed: totalGained }
}

/* ============================================================
   金币任务（标准版）：只有管理员开启 / COIN_USERIDS 白名单里的账号才执行。
   VIP 签到逻辑完全不受影响；金币进度单独存在账号的 coin 字段里。
   ============================================================ */
const COIN_BUDGET_DEFAULT = 28
// 激进版有 1.2 秒请求间隔，必须限制单跳预算与自动推进节奏，避免 Worker 单次执行过久、
// 以及免费版每天 1000 次 KV 写被持续调度耗尽。
// 14 = 任务 1105 的 1 次 task/info + 1 次 submit + 12 档翻倍，正好一轮一截；
// 以前 10 会让一轮 1105 拆成两跳（16 分钟），既慢又多一倍 KV 写。
const AGGRESSIVE_BUDGET_CAP = 14
const AGGRESSIVE_DELAY_MS = 1200
// 自动推进的最小间隔（标准版 / 激进版统一 8 分钟）：
// 免费版 KV 每天只有 1000 次写；金币独立推进一次会消耗 3 次 KV 写
// （cron:lock + 账号锁 + accounts 状态）。8 分钟间隔最多约 180 跳 = 540 次写/天，
// 给 VIP 签到、心跳和网页操作留出足够余量，避免免费版写额度被打满。
const COIN_TICK_MIN_GAP_MS = 8 * 60 * 1000

function normalizeCoinMode(mode) {
  return String(mode || '').trim().toLowerCase() === 'aggressive' ? 'aggressive' : 'standard'
}

function coinModeLabel(mode) {
  return normalizeCoinMode(mode) === 'aggressive' ? '激进版' : '标准版'
}

/**
 * 账号的金币版本：管理员按账号保存 coinMode（standard / aggressive）。
 * 未单独设置的旧账号回落到环境变量 COIN_MODE（没有则标准版），避免升级时行为突变。
 */
function coinModeFor(env, acc) {
  const own = acc && acc.coinMode
  if (own === 'aggressive' || own === 'standard') return own
  return normalizeCoinMode(env && env.COIN_MODE)
}

/** 这个账号是否允许自动领金币（默认关闭；COIN_USERIDS 非空时只认白名单） */
function coinEnabledFor(env, acc) {
  if (!acc) return false
  const raw = String((env && env.COIN_USERIDS) || '').trim()
  if (raw) {
    const ids = raw.split(/[\s,，]+/).filter(Boolean)
    if (ids.length) return ids.includes(String(acc.userid))
  }
  return acc.coinEnabled === true
}

/**
 * 推进白名单账号的金币进度（只处理到点的账号，每跳最多 limit 个）。
 * @param {object} state 调用方已读到的账号状态
 * @param {{only?:string, today?:string, now?:number, budget?:number, limit?:number, force?:boolean}} opts
 */
async function runCoinTick(env, state, { only = '', today = cnDate(), now = Date.now(), budget = COIN_BUDGET_DEFAULT, limit = 1, force = false } = {}) {
  // 每个账号独立选择标准版 / 激进版（管理端设置 coinMode），同一次调度互不影响。
  const uid = String(only || '')
  const targets = (state.accounts || [])
    .filter((a) => {
      if (uid) return String(a.userid) === uid && (force || coinEnabledFor(env, a))
      if (!coinEnabledFor(env, a)) return false
      return coinDue(a, today, now)
    })
    .sort((a, b) => Number((a.coin && a.coin.lastRunAt) || 0) - Number((b.coin && b.coin.lastRunAt) || 0))
  if (!targets.length) return { processed: 0, calls: 0, gained: 0 }

  const results = []
  let calls = 0
  let gained = 0
  let processed = 0
  // 一次 tick 的总预算由所有目标账号共享；按剩余目标数公平分摊，
  // 避免排在前面的标准版账号一次吃光预算，把后面的激进版账号饿住。
  // 两个账号时 28 按 14/14 分摊，刚好覆盖激进版一轮 1105（不含空转）。
  const totalBudget = Math.max(4, Math.min(48, Number(budget) || COIN_BUDGET_DEFAULT))
  const selected = targets.slice(0, Math.max(1, Math.min(4, Number(limit) || 1)))
  const selectedModes = selected.map((acc) => coinModeFor(env, acc))

  const runOne = async (acc, accBudget) => {
    const mode = coinModeFor(env, acc)
    const aggressive = mode === 'aggressive'
    const coinStepFn = aggressive ? aggressiveCoinStep : coinStep
    const emptyState = aggressive ? emptyAggressiveState : emptyCoinState
    const token = await openToken(env, acc.tokenEnc)
    if (!token) {
      const prev = acc.coin && acc.coin.date === today ? acc.coin : emptyState(today)
      const next = {
        ...prev,
        lastError: '凭证不可用，请重新扫码',
        retryAt: now + 30 * 60 * 1000,
        nextAt: now + 30 * 60 * 1000,
        updatedAt: now,
      }
      return { result: { userid: acc.userid, patch: { coin: next } }, calls: 0, gained: 0, processed: 0 }
    }
    // 旧账号若残留另一版本的今日状态，忽略它从新版本签到重来
    const stepAcc = (!aggressive && acc.coin && acc.coin.mode === 'aggressive')
      ? { ...acc, coin: null }
      : acc
    try {
      let r
      if (aggressive) {
        const delayRaw = env && env.COIN_DELAY_MS != null && env.COIN_DELAY_MS !== ''
          ? Number(env.COIN_DELAY_MS)
          : AGGRESSIVE_DELAY_MS
        const delay = Math.max(0, Math.min(5000, Number.isFinite(delayRaw) ? delayRaw : AGGRESSIVE_DELAY_MS))
        r = await coinStepFn({
          acc: stepAcc,
          token,
          today,
          now,
          budget: accBudget,
          force,
          delayRoundMs: delay,
          delayDoubleMs: delay,
        })
      } else {
        r = await coinStepFn({ acc: stepAcc, token, today, now, budget: accBudget, force })
      }
      if (r.coin && !r.coin.done) {
        const nextAt = Number(r.coin.nextAt) || 0
        // 无论标准版还是激进版、无论是否显式等待，自动推进至少隔 8 分钟：
        // 既保证免费版写额度不被跑爆，也让激进版在免费 Worker 里持续推进。
        if (!nextAt || nextAt <= now || nextAt - now < COIN_TICK_MIN_GAP_MS) {
          r.coin.nextAt = now + COIN_TICK_MIN_GAP_MS
        }
      }
      return {
        result: { userid: acc.userid, patch: { coin: r.coin } },
        calls: Number(r.calls) || 0,
        gained: Math.max(0, Number(r.coin && r.coin.gained) || 0),
        processed: 1,
      }
    } catch (e) {
      const prev = acc.coin && acc.coin.date === today ? acc.coin : emptyState(today)
      const next = {
        ...prev,
        lastError: (e && e.message) || '金币领取异常',
        retryAt: now + 5 * 60 * 1000,
        nextAt: now + 5 * 60 * 1000,
        updatedAt: now,
      }
      return { result: { userid: acc.userid, patch: { coin: next } }, calls: 0, gained: 0, processed: 0 }
    }
  }

  // 两个目标都是激进版时并行推进：各自最多 14 次请求且内部有 1.5s 翻倍间隔，
  // 串行可能超过 50 秒跨过分钟边界，错失下一分钟 Cron 的锁。
  // 标准版/混合目标保持顺序分摊，避免破坏预算让渡逻辑与标准版任务节奏。
  const runParallel = selected.length === 2
    && selectedModes[0] === 'aggressive'
    && selectedModes[1] === 'aggressive'
    && totalBudget >= 8
  if (runParallel) {
    const eachBudget = Math.max(4, Math.min(AGGRESSIVE_BUDGET_CAP, Math.floor(totalBudget / selected.length)))
    const outs = await Promise.all(selected.map((acc) => runOne(acc, eachBudget)))
    for (const out of outs) {
      if (out.result) results.push(out.result)
      calls += out.calls
      gained += out.gained
      processed += out.processed
    }
  } else {
    for (let i = 0; i < selected.length; i += 1) {
      const remainingTargets = selected.length - i
      const remainingBudget = totalBudget - calls
      if (remainingBudget < 4) break
      const acc = selected[i]
      const aggressive = selectedModes[i] === 'aggressive'
      const perCap = aggressive ? AGGRESSIVE_BUDGET_CAP : 36
      const share = Math.max(4, Math.floor(remainingBudget / remainingTargets))
      const accBudget = Math.max(4, Math.min(perCap, remainingBudget, share))
      const out = await runOne(acc, accBudget)
      if (out.result) results.push(out.result)
      calls += out.calls
      gained += out.gained
      processed += out.processed
    }
  }
  if (results.length) await applyAccountPatches(env, results)
  return { processed, calls, gained }
}

/* ============================================================
   运行日志：KV 里一个环形数组（只留最近 LOG_MAX 条），管理员窗口读它。
   best-effort —— 读写失败一律吞掉，绝不影响签到和加号。
   ============================================================ */
const LOG_KEY = 'oplog'
const LOG_MAX = 120
const CRON_LOCK_KEY = 'cron:lock'
// Cron 改为每分钟触发，但只有到点且账号数超过阈值时才会真正跑签到；
// 锁 TTL 要短于最快 3 分钟的工作间隔，避免下一轮被上一轮锁住。
const CRON_LOCK_TTL = 150
const SIGNIN_FAST_THRESHOLD = 16
const SIGNIN_FAST_EVERY_MIN = 3
const SIGNIN_SLOW_EVERY_MIN = 5
const SIGNIN_MIN_GAP_MS = 5 * 60 * 1000

/**
 * cron:beat 现在存 JSON：{ at: 心跳毫秒时间戳, work: 最近一轮摘要 | null }。
 * 兼容旧格式（纯数字时间戳字符串）。
 */
function parseCronBeat(raw) {
  if (!raw) return { at: 0, work: null }
  if (/^\d+$/.test(raw)) return { at: Number(raw) || 0, work: null }
  try {
    const o = JSON.parse(raw)
    return {
      at: Number(o && o.at) || 0,
      work: o && o.work && typeof o.work === 'object' ? o.work : null,
    }
  } catch {
    return { at: 0, work: null }
  }
}

async function readLog(env) {
  try {
    if (hasD1(env)) {
      await ensureD1(env)
      const res = await env.DB.prepare(
        'SELECT at, level, kind, text, meta FROM oplog ORDER BY id DESC LIMIT ?'
      ).bind(LOG_MAX).all()
      return (res.results || []).map((r) => {
        const o = { at: r.at, level: r.level || 'info' }
        if (r.kind != null) o.kind = r.kind
        if (r.text != null) o.text = r.text
        if (r.meta != null && r.meta !== '') {
          try { o.meta = JSON.parse(r.meta) } catch { o.meta = r.meta }
        }
        return o
      })
    }
    const raw = await env.STATE.get(LOG_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

/**
 * 追加一条日志。
 * KV 模式：整键改写环形数组，并发时可能丢最新几条（日志是观测用的，不为它加锁）。
 * D1 模式：一行一条 INSERT，再顺手删掉超出 LOG_MAX 的旧行；并发追加不会互相覆盖。
 */
async function appendLog(env, entry) {
  try {
    if (hasD1(env)) {
      await ensureD1(env)
      const db = env.DB
      const e = { at: new Date().toISOString(), level: 'info', ...entry }
      await db.batch([
        db.prepare('INSERT INTO oplog(at, level, kind, text, meta) VALUES (?, ?, ?, ?, ?)').bind(
          e.at,
          e.level || 'info',
          e.kind != null ? String(e.kind) : null,
          e.text != null ? String(e.text) : null,
          e.meta !== undefined ? JSON.stringify(e.meta) : null
        ),
        db.prepare('DELETE FROM oplog WHERE id <= (SELECT id FROM oplog ORDER BY id DESC LIMIT 1 OFFSET ?)').bind(LOG_MAX),
      ])
      return
    }
    const cur = await readLog(env)
    const next = [{ at: new Date().toISOString(), level: 'info', ...entry }, ...cur].slice(0, LOG_MAX)
    await env.STATE.put(LOG_KEY, JSON.stringify(next))
  } catch {
    // 日志写失败不影响主流程
  }
}

/* ---------- 定时锁 / 心跳：D1 模式走 meta 表原子条件更新，KV 模式保持原样 ---------- */

/** 抢一把租约锁；成功返回 { value }，被占用 / 超时返回 null */
async function acquireCronLock(env, ttlSec) {
  if (hasD1(env)) {
    try {
      return await d1AcquireLock(env, CRON_LOCK_KEY, ttlSec * 1000, 0)
    } catch {
      return null
    }
  }
  const lockRaw = await env.STATE.get(CRON_LOCK_KEY).catch(() => null)
  const lockedUntil = Number(lockRaw) || 0
  if (lockedUntil > Date.now()) return null
  const value = String(Date.now() + ttlSec * 1000)
  await env.STATE.put(CRON_LOCK_KEY, value, { expirationTtl: ttlSec }).catch(() => {})
  return { value, kv: true }
}

async function releaseCronLock(env, lock) {
  if (!lock) return
  if (lock.kv || !hasD1(env)) {
    await env.STATE.delete(CRON_LOCK_KEY).catch(() => {})
    return
  }
  await d1ReleaseLock(env, CRON_LOCK_KEY, lock).catch(() => {})
}

async function readCronBeatRaw(env) {
  try {
    if (hasD1(env)) return await d1MetaGet(env, 'cron:beat')
    return await env.STATE.get('cron:beat')
  } catch {
    return null
  }
}

async function writeCronBeatRaw(env, raw) {
  if (hasD1(env)) await d1MetaSet(env, 'cron:beat', raw)
  else await env.STATE.put('cron:beat', raw)
}

/** 一轮签到的汇总：一条记录里带上每个账号的结果，窗口里展开就能看到是谁失败了 */
async function logSignin(env, details, src) {
  const claimed = details.reduce((n, d) => n + (Number(d.gained) || 0), 0)
  const relogin = details.filter((d) => RELOGIN_RE.test(String(d.error || '')))
  const failed = details.filter((d) => !d.ok && !RELOGIN_RE.test(String(d.error || '')))
  const partial = details.filter((d) => d.ok && Number(d.fails) > 0)
  const where = src === 'commit' ? '加号后' : src === 'manual' ? '手动' : '定时'
  let text = `${where}领取：${details.length} 个账号推进，本轮领到 ${claimed} 次`
  if (relogin.length) text += `，${relogin.length} 个凭证失效`
  if (failed.length) text += `，${failed.length} 个失败`
  if (partial.length) text += `，${partial.length} 个有失败尝试`
  await appendLog(env, {
    kind: 'sign',
    level: relogin.length || failed.length || partial.length ? 'warn' : 'ok',
    text,
    meta: { src, users: details },
  })
}

/* ---------- 公告：公开读取已发布公告；管理员在 /api/admin/announcements 写、发、改、撤、删 ---------- */

const ANN_KEY = 'announcements'
const ANN_LOCK_KEY = 'ann:lock'
const ANN_LOCK_TTL = 60
const ANN_LOCK_LEASE_MS = 15000
const ANN_LOCK_WAIT_MS = 1800
const ANN_MAX_ITEMS = 50
const ANN_TITLE_MAX = 80
const ANN_CONTENT_MAX = 4000
const ANN_LINK_MAX = 1000
const ANN_LINK_INTRO_MAX = 100
const ANN_WAIT_DEFAULT = 5
const ANN_WAIT_MAX = 60
const ANN_FREQUENCIES = ['once', 'always']
const ANN_STATUSES = ['draft', 'published', 'withdrawn']

function annFail(message, status = 400, code = '') {
  const e = new Error(message)
  e.status = status
  if (code) e.code = code
  return e
}

/** 只接受 http/https 的绝对地址；不允许带账号口令，也不允许空白/控制字符。 */
function cleanAnnLink(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.length > ANN_LINK_MAX) throw annFail(`分享链接最长 ${ANN_LINK_MAX} 个字符`)
  if (/[\s\u0000-\u001f\u007f]/.test(s)) throw annFail('分享链接不能包含空格或控制字符')
  let u
  try {
    u = new URL(s)
  } catch {
    throw annFail('分享链接格式不正确，请填写以 http:// 或 https:// 开头的完整网址')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw annFail('分享链接只支持 http:// 或 https:// 开头的网址')
  if (u.username || u.password) throw annFail('分享链接不能包含账号或口令信息')
  if (u.href.length > ANN_LINK_MAX) throw annFail(`分享链接最长 ${ANN_LINK_MAX} 个字符`)
  return u.href
}

function cleanAnnText(raw, max, label, { singleLine = false } = {}) {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n')
  if (singleLine) s = s.replace(/[\s\u0000-\u001f\u007f]+/g, ' ')
  else s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  s = s.trim()
  if (!s) throw annFail(`请填写公告${label}`)
  if (Array.from(s).length > max) throw annFail(`公告${label}最长 ${max} 个字符`)
  return s
}

/** 可选单行文本（如链接介绍）：留空返回空串，填写时清理控制字符并按字符数限制长度。 */
function cleanAnnOptionalLine(raw, max, label) {
  if (raw === undefined || raw === null) return ''
  const s = String(raw).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!s) return ''
  if (Array.from(s).length > max) throw annFail(`公告${label}最长 ${max} 个字符`)
  return s
}

function cleanAnnWait(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw.trim()) : NaN)
  if (!Number.isInteger(n) || n < 0 || n > ANN_WAIT_MAX) {
    throw annFail(`强制阅读时间需为 0–${ANN_WAIT_MAX} 之间的整数秒`)
  }
  return n
}

/** 把请求体规范成可入库的字段；base 存在时表示更新，缺省字段沿用旧值。 */
function normalizeAnnouncement(body, base = null) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k)
  const pick = (k, fallback) => (has(k) ? body[k] : (base && base[k] !== undefined ? base[k] : fallback))
  const title = cleanAnnText(pick('title', ''), ANN_TITLE_MAX, '标题', { singleLine: true })
  const content = cleanAnnText(pick('content', ''), ANN_CONTENT_MAX, '正文')
  const link = cleanAnnLink(pick('link', ''))
  let linkIntro = cleanAnnOptionalLine(pick('linkIntro', ''), ANN_LINK_INTRO_MAX, '链接介绍')
  if (!link && linkIntro) {
    // 新建或显式填写了介绍却没有链接：报错提醒；更新时只清空链接的旧记录则自动清掉旧介绍。
    if (has('linkIntro') || !base) throw annFail('填写链接介绍前请先填写分享链接')
    linkIntro = ''
  }
  const waitSeconds = cleanAnnWait(pick('waitSeconds', undefined), base && base.waitSeconds !== undefined ? base.waitSeconds : ANN_WAIT_DEFAULT)
  const frequencyRaw = pick('frequency', 'once')
  if (!ANN_FREQUENCIES.includes(frequencyRaw)) throw annFail('展示频率只能选择「仅展示一次」或「每次打开都展示」')
  return { title, content, link, linkIntro, waitSeconds, frequency: frequencyRaw }
}

function sortAdminAnnouncements(items) {
  return items.slice().sort((a, b) => {
    const rank = (s) => (s === 'published' ? 0 : 1)
    const r = rank(a.status) - rank(b.status)
    if (r) return r
    return (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0)
  })
}

async function readAnnouncements(env) {
  const raw = await env.STATE.get(ANN_KEY)
  if (!raw) return { items: [], updatedAt: null }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('公告数据解析失败（KV announcements 键损坏），已停止处理；请检查 KV 中的 announcements 键')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
    throw new Error('公告数据格式异常（KV announcements 键），已停止处理；请检查 KV 中的 announcements 键')
  }
  return { items: parsed.items, updatedAt: parsed.updatedAt || null }
}

async function acquireAnnLock(env) {
  const token = crypto.randomUUID()
  const deadline = Date.now() + ANN_LOCK_WAIT_MS
  while (Date.now() < deadline) {
    const raw = await env.STATE.get(ANN_LOCK_KEY)
    let until = 0
    if (raw) {
      const i = String(raw).lastIndexOf('|')
      until = i >= 0 ? Number(String(raw).slice(i + 1)) || 0 : 0
    }
    if (until > Date.now()) {
      await sleep(70)
      continue
    }
    const value = `${token}|${Date.now() + ANN_LOCK_LEASE_MS}`
    await env.STATE.put(ANN_LOCK_KEY, value, { expirationTtl: ANN_LOCK_TTL })
    await sleep(30)
    const seen = await env.STATE.get(ANN_LOCK_KEY)
    if (seen === value) return { value }
    await sleep(50)
  }
  return null
}

async function releaseAnnLock(env, lock) {
  if (!lock) return
  try {
    const seen = await env.STATE.get(ANN_LOCK_KEY)
    if (seen === lock.value) await env.STATE.delete(ANN_LOCK_KEY)
  } catch {
    // 释放失败由 TTL 兜底
  }
}

/**
 * 公告的读—改—写放在同一把 KV 锁里（管理员操作频率低，KV 写额度可控）。
 * mutate 抛错时不写回；KV 数据损坏时 readAnnouncements 会直接报错，不会把原数据覆盖成空列表。
 */
async function mutateAnnouncements(env, mutate) {
  const lock = await acquireAnnLock(env)
  if (!lock) throw annFail('公告正在被其他操作修改，请稍后重试', 409, 'ann_busy')
  try {
    const cur = await readAnnouncements(env)
    const res = mutate(cur.items.slice())
    if (!res) return null
    const updatedAt = new Date().toISOString()
    const next = { v: 1, items: res.items, updatedAt }
    await env.STATE.put(ANN_KEY, JSON.stringify(next))
    return { items: res.items, item: res.item || null, updatedAt }
  } finally {
    await releaseAnnLock(env, lock)
  }
}

function publicAnnouncement(a) {
  const wait = Number(a && a.waitSeconds)
  let link = ''
  try { link = cleanAnnLink(a && a.link || '') } catch { link = '' }
  let linkIntro = ''
  if (link) {
    try { linkIntro = cleanAnnOptionalLine(a && a.linkIntro, ANN_LINK_INTRO_MAX, '链接介绍') } catch { linkIntro = '' }
  }
  return {
    id: String(a && a.id || ''),
    title: String(a && a.title || ''),
    content: String(a && a.content || ''),
    link,
    linkIntro,
    waitSeconds: Number.isFinite(wait) ? Math.min(ANN_WAIT_MAX, Math.max(0, Math.floor(wait))) : ANN_WAIT_DEFAULT,
    frequency: a && a.frequency === 'always' ? 'always' : 'once',
    publishedAt: a && a.publishedAt ? String(a.publishedAt) : null,
    rev: Number(a && a.rev) || 0,
  }
}

export default {
  /**
   * Cron Trigger 入口：每分钟触发，但按待处理账号数做门控（见 shouldRunCronNow）。
   * 免费版每天只有 1000 次 KV 写、每次调用 50 个子请求 / 10ms CPU，所以：
   *   - 只有真的有账号到点未完成、且到了允许工作的分钟才拿锁、跑签到，空跳只读不写；
   *   - 正常推进不写 oplog / cron:last，只在有失败时写日志；
   *   - 心跳与最近一轮摘要合并成一个 cron:beat，每小时最多写一次；
   *   - VIP 的 cron:lock 不主动删除，靠 150 秒 TTL 自然过期（小于 3 分钟的快车道间隔）；
   *     金币独立推进时用完即删锁，避免挡住下一分钟的 VIP 工作，且统一至少隔 8 分钟推进一截以保住 1000 次 KV 写额度。
   * 每账号每跳领取次数 / 每跳处理账号数由 SIGNIN_CLAIMS / SIGNIN_LIMIT 控制；
   * 迟到账号先听歌、最多 8 个；已完成听歌的账号用剩余名额，稳态最多 16 个。
   */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const at = new Date().toISOString()
        const today = cnDate()
        const nowMin = bjMinutes()
        let work = null
        let failure = null
        let state = null
        let lockHeld = false
        let vipCalls = 0
        let vipGated = false
        try {
          state = await readState(env)
          assertStateWritable(state)
          const pending = state.accounts.filter((a) => isPending(a, today, nowMin))
          if (pending.length) {
            // 快车道：账号多时缩短工作间隔；账号少时保持 5 分钟节奏，避免同一账号
            // 两次领取间隔过短触发酷狗 30000。Cron 本身每分钟触发，但会在这里做门控。
            const minute = Number.isFinite(Number(event && event.scheduledTime))
              ? new Date(Number(event.scheduledTime)).getUTCMinutes()
              : bjMinutes() % 60
            const eligible = pending.filter((a) => cronEligible(a))
            // 非工作分钟不跑 VIP；但不直接 return，后面到点的金币任务仍可独立推进。
            if (eligible.length && shouldRunCronNow(eligible.length, minute)) {
              // 只有有活干才拿锁：避免空跳也消耗写入。VIP 锁不主动删——上游变慢时
              // 一轮可能跑超过锁租期，靠它避免两轮重叠、互相覆盖进度。
              const cronLock = await acquireCronLock(env, CRON_LOCK_TTL)
              if (cronLock) {
                lockHeld = true
                const maxClaims = Math.max(1, Math.min(CLAIM_MAX, Number(env.SIGNIN_CLAIMS) || 1))
                // 稳态最多 16 个广告领取；听歌/周末换 token 会额外消耗子请求，周日降到 8。
                const configured = Math.max(1, Math.min(16, Number(env.SIGNIN_LIMIT) || 16))
                const isSunday = new Date(Date.now() + 8 * 3600 * 1000).getUTCDay() === 0
                const limit = isSunday ? Math.min(configured, 8) : configured
                const r = await runSigninTick(env, { maxClaims, limit, src: 'cron', silent: true, cronBatch: true }, state)
                vipCalls = Number(r.calls) || 0
                if (r.ticked > 0) {
                  work = { at, ok: true, ticked: r.ticked, calls: r.calls, claimed: r.claimed }
                }
              } else {
                vipGated = true
              }
            } else {
              vipGated = true
            }
          }
        } catch (e) {
          failure = e
          work = { at, ok: false, error: (e && e.message) || String(e) }
          await appendLog(env, {
            kind: 'sys',
            level: 'err',
            text: `定时任务出错：${(e && e.message) || e}`,
          })
        }
        // 金币任务（标准版 / 激进版按账号选择）：只对管理员开启 / 白名单账号生效。
        //  - 同一分钟若已跑 VIP，金币搭车用剩余子请求预算；
        //  - 否则金币自己拿 cron:lock 独立推进（标准版 / 激进版统一至少隔 8 分钟一截），
        //    跑完立刻释放锁，避免下一分钟的 VIP 工作被判为锁占用而延误；
        //  - 只有真有到点账号才拿锁；空跳不写 KV。
        try {
          if (state && !failure) {
            // 同一跳里 VIP 签到可能刚刷新过 token（周日换 token）或写入新进度；
            // 金币继续用内存里旧 state 的话会拿旧 token 请求，所以先重读一次最新状态。
            if (lockHeld) {
              try { state = await readState(env) } catch {}
            }
            const now = Date.now()
            const coinDueList = state.accounts.filter((a) => coinEnabledFor(env, a) && coinDue(a, today, now))
            if (coinDueList.length) {
              let canRun = false
              let coinLockHeld = false
              let coinCronLock = null
              if (lockHeld) {
                canRun = true
              } else {
                coinCronLock = await acquireCronLock(env, CRON_LOCK_TTL)
                if (coinCronLock) {
                  canRun = true
                  coinLockHeld = true
                }
              }
              if (canRun) {
                try {
                  const budget = lockHeld
                    ? Math.min(COIN_BUDGET_DEFAULT, Math.max(4, 46 - vipCalls - 4))
                    : Math.min(COIN_BUDGET_DEFAULT, Math.max(8, Number(env.COIN_BUDGET) || COIN_BUDGET_DEFAULT))
                  // 最多同时推进 2 个金币账号；预算按目标数公平分摊，标准版不会一次吃光把激进版饿住。
                  const cr = await runCoinTick(env, state, { today, now, budget, limit: 2 })
                  if (cr.processed > 0) {
                    const coinInfo = { processed: cr.processed, calls: cr.calls, gained: cr.gained }
                    if (work) work.coin = coinInfo
                    else work = { at, ok: true, ticked: 0, calls: cr.calls, claimed: 0, coin: coinInfo }
                  }
                } finally {
                  // 金币独立拿的锁用完即释放，让下一分钟 VIP 仍能正常拿锁
                  if (coinLockHeld) await releaseCronLock(env, coinCronLock)
                }
              }
            }
          }
        } catch (e) {
          // 金币失败不影响 VIP 签到和心跳，只记日志
          await appendLog(env, {
            kind: 'sys',
            level: 'err',
            text: `金币任务出错：${(e && e.message) || e}`,
          }).catch(() => {})
        }
        // 非工作分钟且没有金币推进：保持旧行为直接结束，不读 / 不写小时心跳。
        if (vipGated && !work && !failure) return
        // 心跳 + 最近一轮摘要：每小时最多写一次（读一次判断是否已满一小时）。
        try {
          const beat = parseCronBeat(await readCronBeatRaw(env))
          if (failure || !beat.at || Date.now() - beat.at > 3600 * 1000) {
            await writeCronBeatRaw(env, JSON.stringify({ at: Date.now(), work }))
          }
        } catch {
          // 心跳写失败不影响签到
        }
      })()
    )
  },

  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    try {
      /* ---------- 站点公告：公开读取已发布公告（未登录访客也能看到） ---------- */
      if (path === '/api/announcements') {
        if (request.method !== 'GET') return bad('method not allowed', 405)
        const data = await readAnnouncements(env)
        const items = data.items
          .filter((a) => a && a.status === 'published' && a.id && a.title && a.publishedAt)
          .map(publicAnnouncement)
          .sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0))
        return json({ ok: true, now: Date.now(), items })
      }

      /* ---------- 当前身份 + 公共统计（登录页 / 启动时用） ---------- */
      if (path === '/api/session') {
        const me = await whoami(request, env)
        const state = await readState(env)
        const cfg = await readGuestConfig(env)
        const totalUsed = state.accounts.length
        const totalLimit = cfg.totalLimit
        const body = {
          ok: true,
          version: APP_VERSION,
          coinMode: String((env && env.COIN_MODE) || 'standard') === 'aggressive' ? 'aggressive' : 'standard',
          role: me.role,
          claimed: claimedList(me.session, state),
          public: publicStats(state),
          capacity: {
            totalLimit,
            totalUsed,
            totalLeft: Math.max(0, totalLimit - totalUsed),
            totalFull: totalUsed >= totalLimit,
          },
        }
        if (me.role === 'user') body.quota = await readAddQuota(env, clientIp(request), 'user', state)
        const cookie = await maybeRenewSession(request, env, me.session)
        return json(body, 200, cookie ? { 'Set-Cookie': cookie } : {})
      }

      /* ---------- 管理员口令 ---------- */
      if (path === '/api/auth') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        if (await isAdmin(request, env)) {
          await clearFailures(env, clientIp(request))
          return json({ ok: true, role: 'admin' })
        }

        const ip = clientIp(request)
        const locked = await lockedSeconds(env, ip)
        if (locked > 0) {
          return json(
            { ok: false, error: `口令错误次数过多，请 ${Math.ceil(locked / 60)} 分钟后再试` },
            429
          )
        }

        const f = await noteFailure(env, ip)
        if (f.locked) {
          await appendLog(env, {
            kind: 'sys',
            level: 'err',
            text: `管理口令连续错误 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟`,
            meta: { ip },
          })
          return json(
            { ok: false, error: `口令连续错误 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟` },
            429
          )
        }
        return json({ ok: false, error: `口令不正确，还可尝试 ${f.left} 次` }, 401)
      }

      /* ---------- 修改管理员登录口令（先验证当前口令） ---------- */
      if (path === '/api/admin-password') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const body = await request.json().catch(() => null)
        const currentPassword = String(body?.currentPassword ?? '')
        const newPassword = String(body?.newPassword ?? '')
        if (!currentPassword || !newPassword) return bad('请输入当前口令和新口令')

        const ip = clientIp(request)
        const locked = await lockedSeconds(env, ip)
        if (locked > 0) {
          return json(
            { ok: false, error: `口令错误次数过多，请 ${Math.ceil(locked / 60)} 分钟后再试` },
            429
          )
        }
        if (!(await verifyAdminPassword(currentPassword, env))) {
          const f = await noteFailure(env, ip)
          if (f.locked) {
            await appendLog(env, {
              kind: 'sys',
              level: 'err',
              text: `管理员改密时连续输错当前口令 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟`,
              meta: { ip },
            })
            return json(
              { ok: false, error: `当前口令连续错误 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟` },
              429
            )
          }
          // 不用 401：前端的通用 api() 会把 401 当成登录失效并退回登录页。
          return json({ ok: false, error: `当前口令不正确，还可尝试 ${f.left} 次` }, 403)
        }
        await clearFailures(env, ip)

        if (newPassword.length < ADMIN_PASSWORD_MIN) return bad(`新口令至少 ${ADMIN_PASSWORD_MIN} 位`)
        if (newPassword.length > ADMIN_PASSWORD_MAX) return bad(`新口令最长 ${ADMIN_PASSWORD_MAX} 位`)
        if (!ADMIN_PASSWORD_RE.test(newPassword)) {
          return bad('新口令只能包含英文字母、数字和常见 ASCII 符号，不能包含空格或换行')
        }
        if (newPassword === currentPassword) return bad('新口令不能和当前口令相同')

        const record = await makeAdminAuthRecord(env, newPassword)
        await env.STATE.put(ADMIN_AUTH_KEY, JSON.stringify(record))
        await appendLog(env, {
          kind: 'cfg',
          level: 'ok',
          text: '管理员登录口令已修改',
          meta: { by: 'admin' },
        })
        return json({ ok: true, updatedAt: record.updatedAt })
      }

      /* ---------- 扫码：生成二维码 ---------- */
      if (path === '/api/qr/new') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        if (qrRateLimited('qrnew', clientIp(request), 20)) {
          return json({ ok: false, error: '操作过于频繁，请稍后再试' }, 429)
        }
        const { key, url: qrUrl } = await createQrKey()
        return json({ ok: true, key, svg: qrSvg(qrUrl) })
      }

      /* ---------- 扫码：查询状态 ---------- */
      if (path === '/api/qr/status') {
        const key = url.searchParams.get('key')
        if (!key) return bad('缺少 key')
        if (qrRateLimited('qrstat', clientIp(request), 90)) {
          return json({ ok: false, error: '查询过于频繁，请稍后再试' }, 429)
        }
        const st = await checkQrKey(key)
        if (!(st.status === 4 && st.token && st.userid)) {
          return json({ ok: true, status: st.status ?? 0 })
        }

        const userid = String(st.userid)
        const nickname = st.nickname || ''
        const ip = clientIp(request)
        // 这里只是用管理员口令做配额豁免，失败不计入锁定：游客请求也会带一个
        // 可能已过期的 X-Auth，不能因此把整个 IP 锁死。
        const admin = await isAdmin(request, env)

        const state = await readState(env)
        const acc = state.accounts.find((a) => String(a.userid) === userid)
        const inList = Boolean(acc)
        const needsRelogin = acc ? RELOGIN_RE.test(String(acc.error || '')) : false
        const quota = await readAddQuota(env, ip, admin ? 'admin' : 'user', state)

        // 总账号上限：只拦新增账号，已有账号重新扫码更新凭证不受影响。
        // 在扣扫码次数之前判断，避免满员时白白消耗访客额度。
        if (!inList && quota.totalFull) {
          return json(
            {
              ok: false,
              code: 'total_limit',
              error: TOTAL_LIMIT_MSG,
              totalLimit: quota.totalLimit,
              totalUsed: quota.totalUsed,
              quota,
            },
            429
          )
        }

        // 防刷：单 IP 每天扫码验证次数有上限（管理员不计数）
        if (!admin) {
          const claim = await readClaimLeft(env, ip)
          if (claim.left <= 0) {
            return json(
              { ok: false, error: `今日扫码次数已达上限（每天 ${claim.limit} 次），明天再来`, claim },
              429
            )
          }
          await noteClaim(env, ip)
        }

        // 身份会话：已有就追加 userid，没有就新建。会话里只有 userid、昵称和资料，没有 token。
        const now = Date.now()
        let session = await loadIdSession(request, env)
        if (!session) {
          session = { id: crypto.randomUUID(), userids: [], nicks: {}, profiles: {}, last: '', createdAt: now, exp: 0 }
        }
        if (!session.userids.includes(userid)) session.userids.push(userid)
        if (nickname) session.nicks[userid] = nickname

        // 顺手抓一次账号资料（头像 / 听歌等级 / 听歌时长），失败不影响登录
        let profile = null
        try {
          profile = await fetchProfile({ token: st.token, userid, nickname, qrRaw: st.raw })
        } catch {
          // 资料拿不到就只记 userid，页面显示"暂无资料"
        }
        if (profile) {
          session.profiles[userid] = profile
          if (profile.nickname) session.nicks[userid] = profile.nickname
        }
        // 最近一次扫码的账号就是「我的」页里的当前账号
        session.last = userid
        session.exp = now + ID_SESSION_TTL * 1000
        await env.STATE.put(
          idSessionKey(session.id),
          JSON.stringify({
            userids: session.userids,
            nicks: session.nicks,
            profiles: session.profiles,
            last: session.last,
            createdAt: session.createdAt,
            exp: session.exp,
          }),
          { expirationTtl: ID_SESSION_TTL }
        )

        // 一次性凭证：只有点「加入自动签到」时才会被 commit 用掉
        const sid = crypto.randomUUID()
        await env.STATE.put(
          sessionKey(sid),
          JSON.stringify({
            userid,
            tokenEnc: await sealToken(env, st.token),
            nickname,
            // 头像随一次性凭证带过去，点「加入签到」时写进账号记录，签到面板才能显示真实头像
            avatar: (profile && profile.avatar) || '',
            at: now,
          }),
          { expirationTtl: SESSION_TTL }
        )

        // 认领记录只给管理员看
        if (acc) {
          try {
            await patchAccountMeta(env, userid, {
              lastClaimAt: new Date(now).toISOString(),
              claims: (Number(acc.claims) || 0) + 1,
            })
          } catch {
            // 元数据写失败不影响登录
          }
        }

        return json(
          {
            ok: true,
            status: 4,
            userid,
            nickname: (profile && profile.nickname) || nickname,
            sessionId: sid,
            inList,
            needsRelogin,
            profile,
            claimed: claimedList(session, state),
            quota,
          },
          200,
          { 'Set-Cookie': idSessionCookie(session.id, request) }
        )
      }

      /* ---------- 加入签到列表 ---------- */
      if (path === '/api/commit') {
        if (request.method !== 'POST') return bad('method not allowed', 405)

        const { sessionId } = await request.json().catch(() => ({}))
        if (!sessionId) return bad('缺少 sessionId')

        const raw = await env.STATE.get(sessionKey(sessionId))
        if (!raw) return bad('扫码凭证已过期，请重新扫码', 410)

        let cred
        try { cred = JSON.parse(raw) } catch { cred = null }
        if (!cred || !cred.userid || (!cred.token && !cred.tokenEnc)) return bad('扫码凭证无效，请重新扫码', 410)
        // 兼容旧数据（明文 token）与新数据（加密 token）
        let rawToken = cred.token || ''
        if (cred.tokenEnc) rawToken = await openToken(env, cred.tokenEnc)
        if (!rawToken) return bad('扫码凭证已失效，请重新扫码', 410)
        cred = { ...cred, token: rawToken }
        const adminGate = await adminGuard(request, env)
        const admin = adminGate.admin
        // 在合并前判断：这个账号是不是本来就在列表里（决定页面显示"新增"还是"更新登录"）
        const prevState = await readState(env)
        assertStateWritable(prevState)
        const existedBefore = prevState.accounts.some((a) => String(a.userid) === String(cred.userid))

        // 配额：重复扫已有账号（全局已存在或本 IP 已加过）只算更新，不占额度
        const ip = clientIp(request)
        const q = await readAddQuota(env, ip, admin ? 'admin' : 'user', prevState)
        // 总账号上限是全局硬上限：管理员也不能突破；已有账号重新扫码只更新凭证。
        if (!existedBefore && q.totalFull) {
          return json(
            {
              ok: false,
              code: 'total_limit',
              error: TOTAL_LIMIT_MSG,
              totalLimit: q.totalLimit,
              totalUsed: q.totalUsed,
              quota: q,
            },
            429
          )
        }
        const addedByIp = admin ? [] : await readAddedAccounts(env, ip)
        const isRepeat = existedBefore || addedByIp.includes(String(cred.userid))
        if (!admin && !isRepeat) {
          if (q.left <= 0) {
            return json(
              { ok: false, error: `今日加号次数已用完（每天 ${q.dailyLimit} 次），明天再来`, quota: q },
              429
            )
          }
          if (q.acctLeft <= 0) {
            return json(
              { ok: false, error: `当前网络已添加过 ${q.acctLimit} 个账号，无法再加新账号`, quota: q },
              429
            )
          }
        }

        // 凭证直接加密存进账号记录，不再进 Actions：Worker 自己就能签到
        const tokenEnc = await sealToken(env, cred.token)
        let up
        try {
          up = await upsertAccount(env, {
            userid: cred.userid,
            nickname: cred.nickname,
            avatar: cred.avatar || '',
            tokenEnc,
            addedBy: admin ? 'admin' : 'user',
          })
        } catch (e) {
          // 预检后可能有并发请求抢走最后一个名额；upsertAccount 在锁内会再检查一次。
          if (e && e.code === 'total_limit') {
            const latest = await readAddQuota(env, ip, admin ? 'admin' : 'user')
            return json(
              {
                ok: false,
                code: 'total_limit',
                error: TOTAL_LIMIT_MSG,
                totalLimit: e.totalLimit ?? latest.totalLimit,
                totalUsed: e.totalUsed ?? latest.totalUsed,
                quota: latest,
              },
              429
            )
          }
          if (e && e.code === 'account_busy') {
            return json({ ok: false, code: 'account_busy', error: e.message }, 409)
          }
          throw e
        }
        await env.STATE.delete(sessionKey(sessionId))

        // 立刻把这个账号推进两步（听歌 + 领 1 次），页面几秒内就能看到"今日已签"，
        // 剩下 7 次由 Cron 每 5 分钟接着领满。
        let tick = null
        try {
          tick = await runSigninTick(env, { only: String(cred.userid), maxClaims: 1, src: 'commit' }, up.state)
        } catch {
          // 签到失败不影响"已加入"这个结果，失败原因会落在账号状态里
        }

        await appendLog(env, {
          kind: 'acct',
          level: 'ok',
          text: `${admin ? '管理员' : '扫码用户'}${existedBefore ? '更新了账号' : '加入账号'} ${cred.nickname || cred.userid}`,
          meta: { userid: String(cred.userid), existed: existedBefore, by: admin ? 'admin' : 'user', ip },
        })

        // 新增才扣额度；更新凭证不扣
        if (!admin && !isRepeat) {
          try {
            await noteAdd(env, ip, cred.userid)
          } catch {
            // 计数写失败不影响本次添加
          }
        }

        return json({
          ok: true,
          userid: cred.userid,
          nickname: cred.nickname,
          existed: existedBefore,
          tick,
          quota: await readAddQuota(env, ip, admin ? 'admin' : 'user', up.state),
        })
      }

      /* ---------- 配额与总账号上限（仅管理员） ---------- */
      if (path === '/api/guest-config') {
        const gate = await adminGuard(request, env)
        if (!gate.admin) return adminDenied(gate, '只有管理员可以调整配额与总账号上限')

        if (request.method === 'GET') {
          return json({
            ok: true,
            config: await readGuestConfig(env),
            min: LIMIT_MIN,
            max: LIMIT_MAX,
            totalMin: TOTAL_LIMIT_MIN,
            totalMax: TOTAL_LIMIT_MAX,
            claimLimit: CLAIM_DAILY_LIMIT,
          })
        }
        if (request.method !== 'POST') return bad('method not allowed', 405)

        const body = await request.json().catch(() => null)
        const pick = (v) => {
          const n = Number(v)
          if (!Number.isFinite(n)) return null
          return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.floor(n)))
        }
        const pickTotal = (v) => {
          const n = Number(v)
          if (!Number.isFinite(n)) return null
          return Math.min(TOTAL_LIMIT_MAX, Math.max(TOTAL_LIMIT_MIN, Math.floor(n)))
        }
        const cur = await readGuestConfig(env)
        const dailyLimit = body?.dailyLimit === undefined ? cur.dailyLimit : pick(body.dailyLimit)
        const acctLimit = body?.acctLimit === undefined ? cur.acctLimit : pick(body.acctLimit)
        const totalLimit = body?.totalLimit === undefined ? cur.totalLimit : pickTotal(body.totalLimit)
        if (dailyLimit === null || acctLimit === null || totalLimit === null) return bad('配额必须是数字')

        const config = { dailyLimit, acctLimit, totalLimit, updatedAt: new Date().toISOString() }
        await env.STATE.put(GUEST_CFG_KEY, JSON.stringify(config))
        await appendLog(env, {
          kind: 'cfg',
          level: 'ok',
          text: `配额已更新：总账号上限 ${totalLimit} / 每天 ${dailyLimit} 次加号 / 单 IP 累计 ${acctLimit} 个账号`,
          meta: { dailyLimit, acctLimit, totalLimit },
        })
        return json({
          ok: true,
          config,
          min: LIMIT_MIN,
          max: LIMIT_MAX,
          totalMin: TOTAL_LIMIT_MIN,
          totalMax: TOTAL_LIMIT_MAX,
          claimLimit: CLAIM_DAILY_LIMIT,
        })
      }

      /* ---------- 删除账号（仅管理员） ---------- */
      if (path === '/api/remove') {
        if (request.method !== 'POST') return bad('method not allowed', 405)

        const body = await request.json().catch(() => null)
        const userid = String(body?.userid || '').trim()
        if (!userid) return bad('缺少 userid')

        // 管理员能删任何账号；扫码用户只能删自己验证过的账号（删除即不可恢复）
        const session = await loadIdSession(request, env)
        // 没有会话的人才把错误口令计入锁定；已登录游客携带的过期管理员口令不算。
        const adminGate = await adminGuard(request, env, { countFailures: !session })
        const admin = adminGate.admin
        if (!admin && !(session && session.userids.includes(userid))) {
          return bad('只能移除你自己扫码登录的账号', 403)
        }

        let target = null
        try {
          await mutateAccounts(env, (state) => {
            target = state.accounts.find((a) => String(a.userid) === userid)
            if (!target) return null
            return {
              accounts: state.accounts.filter((a) => String(a.userid) !== userid),
              updatedAt: new Date().toISOString(),
              source: 'remove',
            }
          })
        } catch (e) {
          if (e && e.code === 'account_busy') {
            return json({ ok: false, code: 'account_busy', error: e.message }, 409)
          }
          throw e
        }

        if (!target) {
          // 账号不在签到列表但属于当前扫码会话：允许从自己的「已验证列表」里摘掉
          if (!admin && session) {
            const nick = session.nicks[userid] || ''
            const rest = session.userids.filter((u) => u !== userid)
            const nicks = { ...session.nicks }
            const profiles = { ...session.profiles }
            delete nicks[userid]
            delete profiles[userid]
            await env.STATE.put(
              idSessionKey(session.id),
              JSON.stringify({
                userids: rest,
                nicks,
                profiles,
                last: session.last === userid ? rest[0] || '' : session.last,
                createdAt: session.createdAt,
                exp: session.exp,
              }),
              { expirationTtl: ID_SESSION_TTL }
            )
            return json({ ok: true, userid, nickname: nick, sessionOnly: true })
          }
          return bad('该账号不在列表中', 404)
        }

        // 凭证也在 KV 里，Worker 自己就能删干净：丢一条记录 = 不再签到、页面也不再显示
        // （账号已在上面的 mutateAccounts 里删掉）

        // 扫码用户删完自己的账号，会话里也要摘掉，否则刷新后还会挂在"已验证列表"里
        if (!admin && session) {
          const rest = session.userids.filter((u) => u !== userid)
          const nicks = { ...session.nicks }
          const profiles = { ...session.profiles }
          delete nicks[userid]
          delete profiles[userid]
          await env.STATE.put(
            idSessionKey(session.id),
            JSON.stringify({
              userids: rest,
              nicks,
              profiles,
              last: session.last === userid ? rest[0] || '' : session.last,
              createdAt: session.createdAt,
              exp: session.exp,
            }),
            { expirationTtl: ID_SESSION_TTL }
          )
        }

        await appendLog(env, {
          kind: 'acct',
          level: 'warn',
          text: `${admin ? '管理员' : '扫码用户'}删除账号 ${target.nickname || userid}`,
          meta: { userid, by: admin ? 'admin' : 'guest' },
        })

        return json({ ok: true, userid, nickname: target.nickname || '' })
      }

      /* ---------- 退出扫码登录 ---------- */
      if (path === '/api/logout') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const id = readCookie(request, COOKIE_NAME)
        // 只注销确实存在的会话，避免任意伪造 Cookie 触发 KV 写入（写额度 DoS）。
        const existing = id ? await env.STATE.get(idSessionKey(id)) : null
        if (id && existing) {
          const now = Date.now()
          // 1) 注销标记（独立键）：读会话时先看它，所以就算下面这次改写还没生效、旧值被读到，也会被拦住
          await env.STATE.put(revokedKey(id), String(now), { expirationTtl: ID_SESSION_TTL })
          // 2) 把原会话键改写成"已注销"，1 小时后自然过期（不直接 delete，删除的全球生效更慢）
          await env.STATE.put(
            idSessionKey(id),
            JSON.stringify({ revoked: true, userids: [], nicks: {}, createdAt: now, exp: now }),
            { expirationTtl: REVOKED_TTL }
          )
        }
        return json({ ok: true }, 200, {
          'Set-Cookie': clearIdSessionCookie(request),
          // 兜底：万一 Set-Cookie 没被浏览器接受，让浏览器把本源 Cookie 全清一遍（本域只有会话 Cookie）
          'Clear-Site-Data': '"cookies"',
        })
      }

      /* ---------- 每日签到时间：用户可设自己的账号，管理员可设全部 ---------- */
      if (path === '/api/schedule') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const me = await whoami(request, env)
        if (!me.role) return bad('请先登录', 401)
        const admin = me.role === 'admin'

        const body = await request.json().catch(() => null)
        if (!body) return bad('请求体不是合法 JSON')
        const all = Boolean(body.all)
        const userid = String(body.userid || '').trim()
        if (all && !admin) return bad('只有管理员可以批量设置全部账号', 403)
        if (!all && !userid) return bad('需要 userid 或 all=true')
        if (!admin) {
          if (!me.session || !me.session.userids.includes(userid)) {
            return bad('只能设置自己扫码验证过的账号', 403)
          }
          if (body.runNow) return bad('只有管理员可以立即签到', 403)
        }

        let mode = String(body.mode || '').trim().toLowerCase()
        if (!mode) {
          if (body.clear === true || body.at === '' || body.at === null) mode = 'default'
          else if (body.randomStart !== undefined || body.randomEnd !== undefined) mode = 'random'
          else mode = 'fixed'
        }
        if (!['fixed', 'random', 'default'].includes(mode)) {
          return bad('mode 只能是 fixed、random 或 default')
        }
        const normalizeHM = (v) => {
          const m = parseHM(v)
          return m === null ? null : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
        }
        let at = ''
        let randomStart = ''
        let randomEnd = ''
        if (mode === 'fixed') {
          at = normalizeHM(body.at)
          if (!at) return bad('时间格式应为 HH:MM（00:00–23:59）')
        } else if (mode === 'random') {
          randomStart = normalizeHM(body.randomStart)
          randomEnd = normalizeHM(body.randomEnd)
          if (!randomStart || !randomEnd) return bad('随机时段需要 randomStart 和 randomEnd（HH:MM）')
          const s = parseHM(randomStart)
          const e = parseHM(randomEnd)
          if (e <= s) return bad('随机时段的结束时间必须晚于开始时间')
          if (Math.ceil(s / 5) * 5 > Math.floor(e / 5) * 5) {
            return bad('随机时段至少要覆盖一个 5 分钟节点')
          }
        }

        let state = null
        let accounts = []
        let updated = 0
        try {
          await mutateAccounts(env, (s) => {
            state = s
            updated = 0
            accounts = s.accounts.map((a) => {
              if (!all && String(a.userid) !== userid) return a
              updated += 1
              const next = { ...a }
              delete next.checkinAt
              delete next.checkinWindow
              if (mode === 'fixed') next.checkinAt = at
              else if (mode === 'random') next.checkinWindow = { start: randomStart, end: randomEnd }
              return next
            })
            if (!updated) return null
            return { accounts, updatedAt: s.updatedAt, source: s.source, corrupt: false }
          })
        } catch (e) {
          if (e && e.code === 'account_busy') {
            return json({ ok: false, code: 'account_busy', error: e.message }, 409)
          }
          throw e
        }
        if (!updated) return bad('该账号不在列表中', 404)

        // 管理员单账号可以顺手立即签到；普通用户只能改时间
        let tick = null
        if (admin && body.runNow && !all && userid) {
          try {
            tick = await runSigninTick(env, { only: userid, maxClaims: 1, src: 'manual' })
          } catch {
            // 签到失败不影响时间设置的结果
          }
        }

        const nick = (state.accounts.find((a) => String(a.userid) === userid) || {}).nickname || userid
        let changeText = ''
        if (mode === 'fixed') {
          changeText = all ? `全部账号改为每天 ${at} 起自动领取` : `${nick} 的每日领取时间设为 ${at}`
        } else if (mode === 'random') {
          changeText = all
            ? `全部账号改为每天 ${randomStart}–${randomEnd} 随机时段自动领取`
            : `${nick} 的每日随机时段设为 ${randomStart}–${randomEnd}`
        } else {
          changeText = all ? '全部账号恢复默认（每天 00:00 起）' : `${nick} 恢复默认（每天 00:00 起）`
        }
        if (!admin) changeText = `扫码用户 ${changeText}`
        await appendLog(env, {
          kind: 'cfg',
          level: 'ok',
          text: changeText,
          meta: {
            all,
            userid: all ? '' : userid,
            mode,
            at: at || null,
            randomStart: randomStart || null,
            randomEnd: randomEnd || null,
            by: admin ? 'admin' : 'user',
            runNow: Boolean(body.runNow),
          },
        })

        // 普通扫码用户只回自己这一行；不能把全站账号的 userid / 昵称带出去
        const visibleAccounts = admin ? accounts : accounts.filter((a) => String(a.userid) === userid)
        return json({
          ok: true,
          mode,
          checkinAt: mode === 'fixed' ? at : null,
          checkinWindow: mode === 'random' ? { start: randomStart, end: randomEnd } : null,
          updated,
          runNow: Boolean(body.runNow),
          tick,
          accounts: visibleAccounts.map((a) => {
            const s = stripSecret(a)
            return {
              userid: s.userid,
              nickname: s.nickname,
              checkinAt: s.checkinAt || null,
              checkinWindow: s.checkinWindow || null,
            }
          }),
        })
      }

      /* ---------- 金币任务（标准版 / 激进版按账号选择）：管理员可开关/选版本/执行；扫码用户只能查看并推进自己已开启金币的账号 ---------- */
      if (path === '/api/coin/status') {
        if (request.method !== 'GET') return bad('method not allowed', 405)
        const me = await whoami(request, env)
        if (!me.role) return bad('请先登录', 401)
        let userid = String(new URL(request.url).searchParams.get('userid') || '').trim()
        if (me.role !== 'admin') {
          const mine = (me.session && me.session.userids) || []
          if (!userid) {
            const last = String((me.session && me.session.last) || '')
            userid = mine.includes(last) ? last : (mine[mine.length - 1] || '')
          }
          if (!userid || !mine.includes(userid)) return bad('无权查看该账号', 403)
        }
        if (!userid) return bad('缺少 userid')
        const state = await readState(env)
        const acc = state.accounts.find((a) => String(a.userid) === userid)
        if (!acc) return bad('该账号不在列表中', 404)
        const on = coinEnabledFor(env, acc)
        const mode = coinModeFor(env, acc)
        return json({
          ok: true,
          userid,
          coinEnabled: on,
          coinMode: mode,
          coin: on ? publicCoinState(acc.coin, mode) : null,
          updatedAt: state.updatedAt || null,
        })
      }

      if (path === '/api/coin/config') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const gate = await adminGuard(request, env)
        if (!gate.admin) return adminDenied(gate, 'forbidden')
        const body = await request.json().catch(() => null)
        if (!body) return bad('请求体不是合法 JSON')
        const userid = String(body.userid || '').trim()
        if (!userid) return bad('缺少 userid')
        const enabled = body.enabled === true
        const requestedMode = body.mode == null ? null : normalizeCoinMode(body.mode)
        let found = false
        let changed = null
        let beforeAcc = null
        try {
          await mutateAccounts(env, (s) => {
            let hit = -1
            const accounts = s.accounts.map((a, i) => {
              if (String(a.userid) !== userid) return a
              hit = i
              beforeAcc = a
              const prevMode = coinModeFor(env, a)
              const nextMode = requestedMode || prevMode
              const modeChanged = nextMode !== prevMode
              const next = { ...a, coinEnabled: enabled, coinMode: nextMode }
              // 切换版本时清空当天状态，避免把上一版本的进度按另一套状态机继续跑
              if (modeChanged) next.coin = null
              return next
            })
            if (hit < 0) return null
            found = true
            changed = accounts[hit]
            return { accounts, updatedAt: s.updatedAt, source: s.source, corrupt: false }
          })
        } catch (e) {
          if (e && e.code === 'account_busy') {
            return json({ ok: false, code: 'account_busy', error: e.message }, 409)
          }
          throw e
        }
        if (!found) return bad('该账号不在列表中', 404)

        const nick = (changed && changed.nickname) || userid
        const mode = coinModeFor(env, changed)
        const wasEnabled = Boolean(beforeAcc && coinEnabledFor(env, beforeAcc))
        const wasMode = beforeAcc ? coinModeFor(env, beforeAcc) : mode
        const modeChanged = mode !== wasMode
        let logText
        if (!enabled) logText = `关闭「${nick}」自动领金币`
        else if (modeChanged) logText = `切换「${nick}」自动领金币为${coinModeLabel(mode)}${wasEnabled ? '' : '并开启'}`
        else logText = wasEnabled ? `更新「${nick}」自动领金币（${coinModeLabel(mode)}）` : `开启「${nick}」自动领金币（${coinModeLabel(mode)}，仅该账号生效）`
        await appendLog(env, {
          kind: 'cfg',
          level: 'ok',
          text: logText,
          meta: { userid, enabled, coinMode: mode },
        })

        let tick = null
        if (enabled && body.runNow) {
          try {
            const fresh = await readState(env)
            // 激进版单跳有间隔，管理端首次开启只先跑一小步，避免请求等待过久；后续交给定时/用户执行
            const runBudget = mode === 'aggressive' ? AGGRESSIVE_BUDGET_CAP : COIN_BUDGET_DEFAULT
            tick = await runCoinTick(env, fresh, { only: userid, budget: runBudget, force: true })
          } catch (e) {
            tick = { error: (e && e.message) || '执行失败' }
          }
        }
        const after = (await readState(env)).accounts.find((a) => String(a.userid) === userid) || changed
        const afterMode = coinModeFor(env, after)
        return json({
          ok: true,
          userid,
          enabled,
          coinMode: afterMode,
          coin: (after && after.coin) || null,
          tick,
        })
      }

      if (path === '/api/coin/run') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const me = await whoami(request, env)
        if (!me.role) return bad('请先登录', 401)
        const body = await request.json().catch(() => ({}))
        let userid = String((body && body.userid) || '').trim()
        if (me.role !== 'admin') {
          const mine = (me.session && me.session.userids) || []
          if (!userid) {
            const last = String((me.session && me.session.last) || '')
            userid = mine.includes(last) ? last : (mine[mine.length - 1] || '')
          }
          if (!userid || !mine.includes(userid)) return bad('无权操作该账号', 403)
        }
        if (!userid) return bad('缺少 userid')
        const state = await readState(env)
        const acc = state.accounts.find((a) => String(a.userid) === userid)
        if (!acc) return bad('该账号不在列表中', 404)
        if (!coinEnabledFor(env, acc)) {
          return bad(me.role === 'admin' ? '请先开启该账号的自动领金币' : '该账号暂未开启自动领金币', 400)
        }
        // 扫码用户手动执行做 6 秒冷却，避免连续点击把上游请求打得太密
        if (me.role !== 'admin') {
          const lastRun = Number(acc.coin && acc.coin.lastRunAt) || 0
          if (lastRun && Date.now() - lastRun < 6000) {
            return json({
              ok: true,
              cooldown: true,
              tick: { processed: 0, calls: 0, gained: 0 },
              coinMode: coinModeFor(env, acc),
              coin: publicCoinState(acc.coin, coinModeFor(env, acc)),
            })
          }
        }
        try {
          const t = await runCoinTick(env, state, { only: userid, budget: Math.min(30, Number(env.COIN_BUDGET) || COIN_BUDGET_DEFAULT), force: true })
          const fresh = await readState(env)
          const nowAcc = fresh.accounts.find((a) => String(a.userid) === userid)
          const nowMode = coinModeFor(env, nowAcc || acc)
          return json({
            ok: true,
            tick: t,
            coinMode: nowMode,
            coin: me.role === 'admin' ? ((nowAcc && nowAcc.coin) || null) : publicCoinState(nowAcc && nowAcc.coin, nowMode),
          })
        } catch (e) {
          if (e && e.code === 'account_busy') {
            return json({ ok: false, code: 'account_busy', error: e.message }, 409)
          }
          throw e
        }
      }

      /* ---------- 手动签到 / 补签（管理员任意账号；扫码用户只能操作自己验证过的账号） ---------- */
      if (path === '/api/resign') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const me = await whoami(request, env)
        if (!me.role) return bad('请先登录', 401)
        const admin = me.role === 'admin'

        const body = await request.json().catch(() => null)
        const userid = String(body?.userid || '').trim()
        if (!userid) return bad('缺少 userid')
        if (!admin && (!me.session || !me.session.userids.includes(userid))) {
          return bad('只能补签自己扫码验证过的账号', 403)
        }

        const state = await readState(env)
        assertStateWritable(state)
        const target = state.accounts.find((a) => String(a.userid) === userid)
        if (!target) return bad('该账号不在列表中', 404)

        const today = cnDate()
        const prev = target.checkin && target.checkin.date === today ? target.checkin : null
        const prevClaims = Number(prev?.claims || 0)
        const adTotal = Number(prev?.adTotal) || CLAIM_MAX
        if (prev && (prev.quota || prevClaims >= adTotal)) {
          return json({ ok: true, full: true, userid, message: '今日已领满，无需补签' })
        }
        if (prev && prev.authInvalid) return json({ ok: false, userid, error: RELOGIN_MSG }, 409)
        // 风控冷却期内非管理员不再打上游（避免反复触发风控）；管理员可以强制重试
        if (!admin && prev && prev.risk && Number(prev.nextRetryAt || 0) > Date.now()) {
          const mins = Math.ceil((Number(prev.nextRetryAt) - Date.now()) / 60000)
          return json({ ok: false, userid, error: `风控冷却中，请先在酷狗概念版完成验证，约 ${mins} 分钟后再试` }, 429)
        }
        // 扫码用户防连点：同一账号 30 秒内只允许一次手动触发；管理员不受限
        if (!admin && prev && Date.now() - Number(prev.lastManualAt || 0) < 30 * 1000) {
          return json({ ok: false, userid, error: '刚刚才尝试过，请 30 秒后再试' }, 429)
        }

        // runSigninTick 的 only 分支会先清掉「失败提前 done」的标记，再不受签到时间限制地补一次
        const r = await runSigninTick(env, { only: userid, maxClaims: 1, limit: 1, src: 'manual', manual: true })
        const after = await readState(env)
        const acc = after.accounts.find((a) => String(a.userid) === userid)
        const ck = acc && acc.checkin && acc.checkin.date === today ? acc.checkin : null
        return json({
          ok: true,
          full: false,
          userid,
          claimed: Number(r.claimed) || 0,
          ticked: r.ticked,
          claims: ck ? Number(ck.claims) || 0 : null,
          adTotal: ck ? Number(ck.adTotal) || adTotal : adTotal,
          vipHours: ck ? settleVipHours({ ...ck }) : null,
          done: ck ? Boolean(ck.done) : null,
          error: ck ? String(ck.lastError || '') : '',
        })
      }

      /* ---------- 运行日志（仅管理员） ---------- */
      if (path === '/api/logs') {
        const gate = await adminGuard(request, env)
        if (!gate.admin) return adminDenied(gate, '只有管理员可以查看运行日志')

        const [state, cfg, beatRaw, events] = await Promise.all([
          readState(env),
          readGuestConfig(env),
          readCronBeatRaw(env),
          readLog(env),
        ])
        const today = cnDate()
        let todayClaims = 0
        let todayVipHours = 0
        let full = 0
        let relogin = 0
        for (const a of state.accounts) {
          if (RELOGIN_RE.test(String(a.error || ''))) relogin += 1
          if (a.checkin && a.checkin.date === today) {
            todayClaims += Number(a.checkin.claims) || 0
            todayVipHours += settleVipHours({ ...a.checkin })
            if ((Number(a.checkin.claims) || 0) >= (Number(a.checkin.adTotal) || CLAIM_MAX) || a.checkin.quota) full += 1
          }
        }
        // Cron 状态分两件事：心跳（还在跳）和最近一次真正干了活。
        // 两者都来自每小时最多写一次的 cron:beat（{at, work}），只保留 48 小时内的记录。
        let cronBeatAt = null
        let cronWork = null
        const beat = parseCronBeat(beatRaw)
        if (beat.at && Date.now() - beat.at < 48 * 3600 * 1000) cronBeatAt = new Date(beat.at).toISOString()
        if (beat.work && beat.work.at) {
          const t = Date.parse(beat.work.at)
          if (t && Date.now() - t < 48 * 3600 * 1000) cronWork = beat.work
        }
        return json({
          ok: true,
          version: APP_VERSION,
          now: Date.now(),
          events,
          runtime: {
            today,
            accounts: state.accounts.length,
            todayClaims,
            todayVipHours,
            full,
            relogin,
            stats: publicStats(state),
            customSchedule: state.accounts.filter((a) => parseHM(a.checkinAt) !== null || checkinWindowOf(a) !== null).length,
            guest: {
              dailyLimit: cfg.dailyLimit,
              acctLimit: cfg.acctLimit,
              totalLimit: cfg.totalLimit,
              totalUsed: state.accounts.length,
              updatedAt: cfg.updatedAt,
            },
            cron: {
              beatAt: cronBeatAt,
              lastWorkAt: cronWork && cronWork.at ? cronWork.at : null,
              ok: cronWork ? cronWork.ok !== false : null,
              ticked: cronWork ? (cronWork.ticked ?? null) : null,
              calls: cronWork ? (cronWork.calls ?? null) : null,
              error: cronWork && cronWork.error ? String(cronWork.error) : '',
            },
            cronExpr: '* * * * *',
            logCount: events.length,
            logMax: LOG_MAX,
            acctKeySet: Boolean(env.ACCT_KEY),
            adminTokenSet: Boolean(env.ADMIN_TOKEN),
          },
        })
      }

      /* ---------- 公告管理（仅管理员）：列表 + create / update / publish / repush / unpublish / delete ---------- */
      if (path === '/api/admin/announcements') {
        const gate = await adminGuard(request, env)
        if (!gate.admin) return adminDenied(gate, '只有管理员可以管理公告')

        if (request.method === 'GET') {
          const data = await readAnnouncements(env)
          return json({
            ok: true,
            now: Date.now(),
            items: sortAdminAnnouncements(data.items.filter((a) => a && typeof a === 'object')),
            updatedAt: data.updatedAt,
            limits: {
              maxItems: ANN_MAX_ITEMS,
              titleMax: ANN_TITLE_MAX,
              contentMax: ANN_CONTENT_MAX,
              linkMax: ANN_LINK_MAX,
              linkIntroMax: ANN_LINK_INTRO_MAX,
              waitDefault: ANN_WAIT_DEFAULT,
              waitMax: ANN_WAIT_MAX,
            },
          })
        }
        if (request.method !== 'POST') return bad('method not allowed', 405)

        const body = await request.json().catch(() => null)
        if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('请求格式不正确')
        const action = String(body.action || '')
        const now = new Date().toISOString()
        let logText = ''

        try {
          if (action === 'create') {
            const input = normalizeAnnouncement(body)
            const publishNow = body.publish === true
            const result = await mutateAnnouncements(env, (items) => {
              if (items.length >= ANN_MAX_ITEMS) {
                throw annFail(`公告数量已达上限（${ANN_MAX_ITEMS} 条），请先删除不再需要的公告`, 409, 'ann_limit')
              }
              const item = {
                id: 'ann_' + crypto.randomUUID(),
                ...input,
                status: publishNow ? 'published' : 'draft',
                createdAt: now,
                updatedAt: now,
                publishedAt: publishNow ? now : null,
                rev: publishNow ? 1 : 0,
              }
              return { items: [...items, item], item }
            })
            logText = publishNow ? `管理员发布公告《${result.item.title}》` : `管理员保存公告草稿《${result.item.title}》`
            await appendLog(env, { kind: 'cfg', level: 'ok', text: logText, meta: { announcement: result.item.id, action } })
            return json({ ok: true, action, item: result.item, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          const id = String(body.id || '')
          if (!id) return bad('缺少公告 id')

          if (action === 'update') {
            const result = await mutateAnnouncements(env, (items) => {
              const idx = items.findIndex((a) => a && a.id === id)
              if (idx < 0) throw annFail('公告不存在或已被删除', 404)
              const input = normalizeAnnouncement(body, items[idx])
              const item = { ...items[idx], ...input, updatedAt: now }
              const next = items.slice()
              next[idx] = item
              return { items: next, item }
            })
            await appendLog(env, { kind: 'cfg', level: 'ok', text: `管理员更新公告《${result.item.title}》`, meta: { announcement: id, action } })
            return json({ ok: true, action, item: result.item, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          if (action === 'publish') {
            const result = await mutateAnnouncements(env, (items) => {
              const idx = items.findIndex((a) => a && a.id === id)
              if (idx < 0) throw annFail('公告不存在或已被删除', 404)
              const cur = items[idx]
              if (cur.status === 'published') throw annFail('公告已经发布，如需再次提醒请使用「再次推送」', 409, 'ann_already_published')
              // 发布时一并保存编辑中的内容：草稿/已撤回公告可以「改完直接发布」
              const input = normalizeAnnouncement(body, cur)
              const item = {
                ...cur,
                ...input,
                status: 'published',
                updatedAt: now,
                publishedAt: now,
                rev: (Number(cur.rev) || 0) + 1,
              }
              const next = items.slice()
              next[idx] = item
              return { items: next, item }
            })
            await appendLog(env, { kind: 'cfg', level: 'ok', text: `管理员发布公告《${result.item.title}》`, meta: { announcement: id, action } })
            return json({ ok: true, action, item: result.item, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          if (action === 'repush') {
            const result = await mutateAnnouncements(env, (items) => {
              const idx = items.findIndex((a) => a && a.id === id)
              if (idx < 0) throw annFail('公告不存在或已被删除', 404)
              const cur = items[idx]
              if (cur.status !== 'published') throw annFail('只有已发布的公告可以再次推送', 400)
              const item = { ...cur, updatedAt: now, publishedAt: now, rev: (Number(cur.rev) || 0) + 1 }
              const next = items.slice()
              next[idx] = item
              return { items: next, item }
            })
            await appendLog(env, { kind: 'cfg', level: 'ok', text: `管理员再次推送公告《${result.item.title}》`, meta: { announcement: id, action } })
            return json({ ok: true, action, item: result.item, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          if (action === 'unpublish') {
            const result = await mutateAnnouncements(env, (items) => {
              const idx = items.findIndex((a) => a && a.id === id)
              if (idx < 0) throw annFail('公告不存在或已被删除', 404)
              const cur = items[idx]
              if (cur.status !== 'published') throw annFail('只有已发布的公告可以撤回', 400)
              const item = { ...cur, status: 'withdrawn', updatedAt: now }
              const next = items.slice()
              next[idx] = item
              return { items: next, item }
            })
            await appendLog(env, { kind: 'cfg', level: 'warn', text: `管理员撤回公告《${result.item.title}》`, meta: { announcement: id, action } })
            return json({ ok: true, action, item: result.item, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          if (action === 'delete') {
            const result = await mutateAnnouncements(env, (items) => {
              const target = items.find((a) => a && a.id === id)
              if (!target) throw annFail('公告不存在或已被删除', 404)
              return { items: items.filter((a) => !(a && a.id === id)), item: target }
            })
            await appendLog(env, { kind: 'cfg', level: 'warn', text: `管理员删除公告《${result.item.title}》`, meta: { announcement: id, action } })
            return json({ ok: true, action, deleted: id, items: sortAdminAnnouncements(result.items), updatedAt: result.updatedAt })
          }

          return bad('不支持的公告操作')
        } catch (e) {
          if (e && e.status) return json({ ok: false, code: e.code || undefined, error: e.message }, e.status)
          throw e
        }
      }

      /* ---------- 账号列表 ---------- */
      if (path === '/api/accounts') {
        const me = await whoami(request, env)
        if (!me.role) return bad('请先扫码登录', 401)

        const [state, beatRaw] = await Promise.all([
          readState(env),
          readCronBeatRaw(env),
        ])
        const quota = await readAddQuota(env, clientIp(request), me.role, state)
        const cookie = await maybeRenewSession(request, env, me.session)
        // 登录状态下自动刷新「我的」页资料（超过间隔才真正请求上游）
        if (me.role === 'user' && me.session) {
          try {
            await refreshSessionProfiles(env, me.session, state)
          } catch {
            // 资料刷新失败不影响账号列表
          }
        }
        // 签到面板要显示真实头像：给缺头像的账号补拉一次（最多 2 个，失败隔 24 小时再试）
        // 扫码用户只补自己名下账号，不替别人的账号打上游
        try {
          const skip = me.role === 'user' && me.session
            ? new Set(state.accounts.map((a) => String(a.userid)).filter((id) => !me.session.userids.includes(id)))
            : null
          await refreshAccountAvatars(env, state, { limit: 2, skip })
        } catch {
          // 头像补拉失败不影响账号列表
        }
        // 签到在 Worker 内就地推进，这里只需要告诉页面"有没有正在跑的批次"
        const now = Date.now()
        const active = state.accounts.some(
          (a) => a.checkin && a.checkin.lastAt && now - a.checkin.lastAt < 120000 && !a.checkin.done
        )
        // 今天有账号失败/需重新扫码时，最近一轮不能显示「成功」
        const today = cnDate()
        const failedToday = state.accounts.some((a) => a.lastCheckin === today && a.ok === false)
        const run = active
          ? { status: 'in_progress' }
          : { status: 'completed', conclusion: failedToday ? 'failed' : 'success' }
        // 最近一轮定时签到摘要（来自每小时一次的 cron:beat；没有就是 null）
        const cronLast = parseCronBeat(beatRaw).work

        // 签到面板头像：优先用账号记录里存的头像，旧数据没有就借用会话资料里的头像
        const sessionProfiles = (me.session && me.session.profiles) || {}
        const withAvatar = (a) => {
          const p = sessionProfiles[String(a.userid)]
          const avatar = a.avatar || (p && p.avatar) || ''
          return avatar ? { ...a, avatar } : a
        }
        let accounts = state.accounts.map(stripSecret).map(withAvatar).map((a) => ({
          ...a,
          coinEnabled: coinEnabledFor(env, a),
          coinMode: coinModeFor(env, a),
        }))
        if (me.role !== 'admin') {
          const mine = new Set(me.session.userids)
          accounts = accounts.filter((a) => mine.has(String(a.userid))).map((a) => stripAdminFields(a, env))
        }

        return json(
          {
            ok: true,
            role: me.role,
            accounts,
            updatedAt: state.updatedAt,
            source: state.source || null,
            claimed: claimedList(me.session, state),
            latestRun: run,
            cronLast,
            quota,
          },
          200,
          cookie ? { 'Set-Cookie': cookie } : {}
        )
      }

      /* ---------- 一次性迁移：把旧 Actions 里的 USERINFO 凭证导入（Bearer SYNC_TOKEN） ---------- */
      if (path === '/internal/import') {
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        if (!env.SYNC_TOKEN || !(await timingSafeEqual(token, env.SYNC_TOKEN))) return bad('forbidden', 403)

        const body = await request.json().catch(() => null)
        if (!body || !Array.isArray(body.accounts)) return bad('accounts 必须是数组')

        const done = []
        for (const item of body.accounts) {
          const userid = String(item?.userid ?? '').trim()
          const tk = String(item?.token ?? '').trim()
          if (!userid || !tk) {
            done.push({ userid, ok: false, error: '缺少 userid 或 token' })
            continue
          }
          try {
            const tokenEnc = await sealToken(env, tk)
            const { existed } = await upsertAccount(env, {
              userid,
              nickname: item?.nickname ? String(item.nickname) : '',
              tokenEnc,
              addedBy: 'import',
            })
            done.push({ userid, ok: true, existed })
          } catch (e) {
            done.push({ userid, ok: false, error: (e && e.message) || '写入失败' })
          }
        }
        const state = await readState(env)
        return json({ ok: true, imported: done.filter((d) => d.ok).length, details: done, total: state.accounts.length })
      }

      /* ---------- 手动签到 / 凭证自检（SYNC_TOKEN 或管理员） ---------- */
      if (path === '/internal/sign') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        const byToken = Boolean(env.SYNC_TOKEN) && (await timingSafeEqual(token, env.SYNC_TOKEN))
        if (!byToken) {
          const gate = await adminGuard(request, env)
          if (!gate.admin) return adminDenied(gate, 'forbidden')
        }

        const body = await request.json().catch(() => ({}))
        const userid = String(body?.userid || '').trim()
        const state = await readState(env)
        const targets = userid ? state.accounts.filter((a) => String(a.userid) === userid) : state.accounts
        if (!targets.length) return bad('没有可处理的账号', 404)

        // dry=1 只校验凭证是否还能用，不产生任何签到请求
        if (body?.dry) {
          const checks = []
          // 每账号 1 次上游 fetch；未指定 userid 时一次最多校验 8 个，避免撞 50 子请求上限
          const dryTargets = userid ? targets : targets.slice(0, 8)
          for (const acc of dryTargets) {
            const tk = await openToken(env, acc.tokenEnc)
            if (!tk) {
              checks.push({ userid: acc.userid, ok: false, error: '没有已导入的凭证' })
              continue
            }
            try {
              const c = await checkAccount({ token: tk, userid: acc.userid })
              checks.push({ userid: acc.userid, nickname: c.nickname, ok: c.ok, error: c.error || '' })
            } catch (e) {
              checks.push({ userid: acc.userid, ok: false, error: (e && e.message) || '校验失败' })
            }
          }
          return json({ ok: true, dry: true, checks, total: targets.length, truncated: targets.length > dryTargets.length })
        }

        const maxClaims = Math.max(1, Math.min(CLAIM_MAX, Number(body?.max) || 1))
        // 单次调用最多 50 个子请求：每账号按「听歌 1 + 广告 maxClaims + 收尾 1」估算并留出 KV 余量。
        // 指定了 userid 就只处理 1 个；批量时按预算封顶，不再固定 20 个。
        const batchLimit = Math.max(1, Math.min(8, Number(body?.limit) || 8, Math.floor(30 / (2 + maxClaims)) || 1))
        const limit = userid ? 1 : batchLimit
        const r = await runSigninTick(env, { only: userid, maxClaims, limit, src: 'manual' })
        const after = await readState(env)
        return json({
          ok: true,
          ...r,
          accounts: after.accounts.map((a) => {
            const s = stripSecret(a)
            return {
              userid: s.userid,
              nickname: s.nickname,
              lastCheckin: s.lastCheckin || null,
              ok: s.ok,
              note: s.note || '',
              error: s.error || '',
              claims: s.checkin?.claims ?? null,
              done: s.checkin?.done ?? null,
            }
          }),
        })
      }

      if (path.startsWith('/api/') || path.startsWith('/internal/')) return bad('not found', 404)

      if (env.ASSETS) return env.ASSETS.fetch(request)
      return new Response('Not Found', { status: 404 })
    } catch (e) {
      return json({ ok: false, error: e && e.message ? e.message : String(e) }, 500)
    }
  },
}

/* ============================================================
   混合状态层
   - 绑定 D1（env.DB）时：accounts 表（一账号一行，data 为完整 JSON）、meta 表
     （updatedAt / source / 锁 / 心跳）、oplog 表；只按变化行写，强一致，不再受
     KV 1000 写+删/天上限约束。
   - 没绑定 DB（旧部署 / 本地单测）：沿用 KV 整键 accounts JSON，行为与之前一致。
   会话、扫码凭证、限流计数、访客配置、公告始终留在 KV。
   ============================================================ */
// 注意：D1 的 exec() 按行拆语句，多行 DDL 会报 incomplete input，所以用 prepare + batch 逐条执行
const D1_SCHEMA_STMTS = [
  `CREATE TABLE IF NOT EXISTS accounts (
    userid TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    added_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oplog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    level TEXT,
    kind TEXT,
    text TEXT,
    meta TEXT
  )`,
]
/** 每个 isolate 只做一次建表 / 迁移检查（换 DB 对象也能识别） */
const D1_SCHEMA_BY_DB = new WeakMap()
let d1SchemaReady = false

function hasD1(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === 'function')
}

function ensureD1(env) {
  const db = env.DB
  const cached = D1_SCHEMA_BY_DB.get(db)
  if (cached) return cached
  const p = (d1SchemaReady ? Promise.resolve() : initD1(env, db))
    .then(() => { d1SchemaReady = true })
    .catch((e) => { D1_SCHEMA_BY_DB.delete(db); throw e })
  D1_SCHEMA_BY_DB.set(db, p)
  return p
}

async function d1BatchChunks(db, stmts, size = 50) {
  for (let i = 0; i < stmts.length; i += size) {
    await db.batch(stmts.slice(i, i + size))
  }
}

async function initD1(env, db) {
  // 快速路径：表结构和 KV→D1 迁移都已完成时（migrate:kv 已写入认领 token），
  // 每个新 isolate 只读这一行 meta 就直接返回，不再执行 DDL / 种子写入。
  // （D1 的 CREATE TABLE IF NOT EXISTS 也会计入 rows written，Cron 每次冷启动都跑会很浪费额度。）
  try {
    const ready = await db.prepare("SELECT value FROM meta WHERE key='migrate:kv'").first()
    if (ready && ready.value && String(ready.value) !== '0') return
  } catch {
    // meta 表还不存在：本地首次运行或全新数据库，继续走完整建表流程
  }
  await db.batch(D1_SCHEMA_STMTS.map((sql) => db.prepare(sql)))
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:updatedAt', '')"),
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:source', '')"),
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:lock', '0')"),
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('cron:lock', '0')"),
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('migrate:kv', '0')"),
  ])
  const cntRow = await db.prepare('SELECT COUNT(*) AS n FROM accounts').first()
  if (Number(cntRow && cntRow.n) > 0) {
    // D1 里已有账号数据，不需要从 KV 迁移；把标记置为非 0，后续 isolate 走快速路径
    await db.prepare("UPDATE meta SET value='skip' WHERE key='migrate:kv' AND value='0'").run()
    return
  }
  // 首次绑定 D1 且表为空：把 KV 里已有的旧状态一次性搬过来（KV 原键保留做备份，不删）。
  // 条件更新抢占迁移权，避免多个 isolate 同时冷启动时把旧日志重复搬两遍。
  const claim = await db.prepare(
    "UPDATE meta SET value=? WHERE key='migrate:kv' AND value='0'"
  ).bind(crypto.randomUUID()).run()
  if (!claim || !claim.meta || Number(claim.meta.changes) !== 1) return
  try {
    await migrateKvStateToD1(env, db)
  } catch (e) {
    await db.prepare("UPDATE meta SET value='0' WHERE key='migrate:kv'").run().catch(() => {})
    throw e
  }
}

async function migrateKvStateToD1(env, db) {
  const kv = env && env.STATE
  if (!kv || typeof kv.get !== 'function') return
  const raw = await kv.get('accounts').catch(() => null)
  if (!raw) return
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('账号数据解析失败（KV accounts 键损坏），无法迁移到 D1；请先修复 KV 中的 accounts 键')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    throw new Error('账号数据格式异常（KV accounts 键），无法迁移到 D1；请先修复 KV 中的 accounts 键')
  }
  const stmts = []
  for (const a of parsed.accounts) {
    if (!a || a.userid == null) continue
    stmts.push(
      db.prepare('INSERT OR IGNORE INTO accounts(userid, data, added_at) VALUES (?, ?, ?)').bind(
        String(a.userid), JSON.stringify(a), String(a.addedAt || '')
      )
    )
  }
  const metaUpsert = (k, v) => db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, String(v))
  if (parsed.updatedAt) stmts.push(metaUpsert('accounts:updatedAt', parsed.updatedAt))
  if (parsed.source) stmts.push(metaUpsert('accounts:source', parsed.source))
  // 旧 logs（KV 数组是最新在前）与心跳也一起搬，面板不会因为切换而丢历史
  const logRaw = await kv.get('oplog').catch(() => null)
  if (logRaw) {
    try {
      const arr = JSON.parse(logRaw)
      if (Array.isArray(arr)) {
        for (const e of arr.slice(0, LOG_MAX).reverse()) {
          if (!e || typeof e !== 'object') continue
          stmts.push(
            db.prepare('INSERT INTO oplog(at, level, kind, text, meta) VALUES (?, ?, ?, ?, ?)').bind(
              String(e.at || new Date().toISOString()),
              String(e.level || 'info'),
              e.kind != null ? String(e.kind) : null,
              e.text != null ? String(e.text) : null,
              e.meta !== undefined ? JSON.stringify(e.meta) : null
            )
          )
        }
      }
    } catch {
      // 旧日志损坏就跳过，不阻塞账号迁移
    }
  }
  const beatRaw = await kv.get('cron:beat').catch(() => null)
  if (beatRaw) stmts.push(metaUpsert('cron:beat', beatRaw))
  await d1BatchChunks(db, stmts, 40)
}

async function readStateD1(env) {
  await ensureD1(env)
  const db = env.DB
  const [rowsRes, metaRes] = await db.batch([
    db.prepare('SELECT userid, data FROM accounts ORDER BY added_at ASC, userid ASC'),
    db.prepare("SELECT key, value FROM meta WHERE key IN ('accounts:updatedAt', 'accounts:source')"),
  ])
  const accounts = []
  for (const row of (rowsRes.results || [])) {
    let acc
    try {
      acc = JSON.parse(row.data)
    } catch {
      throw new Error(`账号数据解析失败（D1 accounts 表 ${row.userid} 行损坏），已停止处理；请检查 D1 中的 accounts 表`)
    }
    if (!acc || typeof acc !== 'object' || Array.isArray(acc)) {
      throw new Error(`账号数据格式异常（D1 accounts 表 ${row.userid} 行），已停止处理；请检查 D1 中的 accounts 表`)
    }
    accounts.push(acc)
  }
  const meta = {}
  for (const r of (metaRes.results || [])) meta[r.key] = r.value
  return {
    accounts,
    updatedAt: meta['accounts:updatedAt'] || null,
    source: meta['accounts:source'] || null,
    corrupt: false,
  }
}

/** 把新状态写回：D1 只 UPDATE 真正有变化的账号行（+ 增删行 + meta），KV 模式整键写 */
async function persistAccountsState(env, prev, next) {
  if (!hasD1(env)) {
    await env.STATE.put('accounts', JSON.stringify(next))
    return
  }
  await ensureD1(env)
  const db = env.DB
  const oldMap = new Map((prev.accounts || []).map((a) => [String(a.userid), JSON.stringify(a)]))
  const seen = new Set()
  const stmts = []
  for (const a of next.accounts || []) {
    const uid = String(a.userid)
    seen.add(uid)
    const data = JSON.stringify(a)
    if (oldMap.get(uid) === data) continue
    stmts.push(
      db.prepare(
        'INSERT INTO accounts(userid, data, added_at) VALUES (?, ?, ?) ON CONFLICT(userid) DO UPDATE SET data=excluded.data, added_at=excluded.added_at'
      ).bind(uid, data, String(a.addedAt || ''))
    )
  }
  for (const uid of oldMap.keys()) {
    if (!seen.has(uid)) stmts.push(db.prepare('DELETE FROM accounts WHERE userid=?').bind(uid))
  }
  const metaUpsert = (k, v) => db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, v)
  if ((next.updatedAt || null) !== (prev.updatedAt || null)) {
    stmts.push(metaUpsert('accounts:updatedAt', next.updatedAt ? String(next.updatedAt) : ''))
  }
  if ((next.source || null) !== (prev.source || null)) {
    stmts.push(metaUpsert('accounts:source', next.source ? String(next.source) : ''))
  }
  if (!stmts.length) return
  await d1BatchChunks(db, stmts, 40)
}

/**
 * D1 租约锁：一条 INSERT .. ON CONFLICT DO UPDATE .. WHERE 原子判断并抢占，
 * 值是 "token|过期毫秒时间戳"；释放时只把自己持有的那把改回 '0'。
 */
async function d1AcquireLock(env, key, leaseMs, waitMs) {
  await ensureD1(env)
  const token = crypto.randomUUID()
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0)
  for (;;) {
    const now = Date.now()
    const value = `${token}|${now + leaseMs}`
    const res = await env.DB.prepare(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value='' OR CAST(substr(meta.value, instr(meta.value,'|')+1) AS INTEGER) < ?"
    ).bind(key, value, now).run()
    if (res && res.meta && Number(res.meta.changes) === 1) return { value, token }
    if (Date.now() >= deadline) return null
    await sleep(40)
  }
}

async function d1ReleaseLock(env, key, lock) {
  if (!lock || !lock.value) return
  await env.DB.prepare("UPDATE meta SET value='0' WHERE key=? AND value=?").bind(key, lock.value).run()
}

async function d1MetaGet(env, key) {
  await ensureD1(env)
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key=?').bind(key).first()
  return row && row.value != null ? String(row.value) : null
}

async function d1MetaSet(env, key, value) {
  await ensureD1(env)
  await env.DB.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind(key, String(value)).run()
}

async function readState(env) {
  if (hasD1(env)) return readStateD1(env)
  const raw = await env.STATE.get('accounts')
  if (!raw) return { accounts: [], updatedAt: null, source: null, corrupt: false }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 数据损坏时不能当成空列表继续写回，也不能当空列表返回给页面（会显示「没有账号」误导人）。
    throw new Error('账号数据解析失败（KV accounts 键损坏），已停止处理；请检查 KV 中的 accounts 键')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    throw new Error('账号数据格式异常（KV accounts 键），已停止处理；请检查 KV 中的 accounts 键')
  }
  return {
    accounts: parsed.accounts,
    updatedAt: parsed.updatedAt || null,
    source: parsed.source || null,
    corrupt: false,
  }
}

/** 写回 accounts 前的保护：读到的数据已损坏就拒绝写入，等人工修复存储。 */
function assertStateWritable(state) {
  if (state && state.corrupt) {
    throw new Error('账号数据解析失败，已停止写入以避免清空数据；请检查状态存储中的 accounts 数据')
  }
}

/**
 * 只改某一条账号的元数据，不动 updatedAt（避免把"数据更新时间"刷成管理操作时间）
 */
async function patchAccountMeta(env, userid, patch) {
  let found = false
  await mutateAccounts(env, (state) => {
    const idx = state.accounts.findIndex((a) => String(a.userid) === String(userid))
    if (idx < 0) return null
    found = true
    const accounts = state.accounts.slice()
    accounts[idx] = { ...accounts[idx], ...patch }
    return { accounts, updatedAt: state.updatedAt, source: state.source }
  })
  return found
}

/** 仅供本地测试使用：导出纯函数与状态机入口（不参与 Worker 路由，不影响线上行为） */
export const __test = {
  isPending,
  isDue,
  settleVipHours,
  scheduleHash,
  randomTargetMinute,
  pickCronBatch,
  shouldRunCronNow,
  cronEligible,
  parseHM,
  cnDate,
  signinStep,
  sealToken,
  openToken,
  emptyCheckin,
  mutateAccounts,
  coinEnabledFor,
  coinModeFor,
  runCoinTick,
  publicCoinState,
  publicStats,
  stripAdminFields,
  readState,
  readLog,
  appendLog,
  resetD1SchemaCache: () => { d1SchemaReady = false },
}
