// 酷狗签到 · 网页控制台（Cloudflare Worker 与 Pages Functions 共用同一份路由）
//
// 身份模型：
//   admin  口令登录（请求头 X-Auth = ADMIN_TOKEN）。看全部账号、可删除、可调扫码用户配额。
//   user   酷狗扫码登录。扫码成功后 Worker 下发 HttpOnly Cookie（kg_sess），
//          会话里只存"已验证过的 userid 列表"，不存任何酷狗 token。
//          userid 由酷狗接口直接返回，前端无法伪造，所以换网络、换设备、清缓存
//          只要重新扫码就能恢复自己的账号视图。
//   未登录 只能看到不含任何账号细节的公共统计。
//
// 路由：
//   GET  /api/session       当前身份 + 已验证账号 + 公共统计（登录页用）
//   POST /api/auth          管理员口令校验（带失败锁定）
//   POST /api/qr/new        生成二维码（返回 key + SVG）
//   GET  /api/qr/status     查询扫码状态；status=4 时写身份会话（下发 Cookie）+ 一次性凭证
//   POST /api/commit        用一次性凭证把账号加入签到列表（触发 Actions）
//   GET  /api/accounts      账号元数据：管理员全部，扫码用户只看自己验证过的
//   POST /api/remove        删除账号（仅管理员）→ 触发删除 workflow
//   POST /api/logout        退出扫码登录（写注销标记 + 清 Cookie）
//   GET/POST /api/guest-config  扫码用户配额（仅管理员）
//   GET  /internal/pending  Actions 来领取待添加的凭证（Bearer SYNC_TOKEN，一次性）
//   POST /internal/sync     Actions 上报账号状态（Bearer SYNC_TOKEN）
//   POST /internal/remove   Actions 删完 USERINFO 后回调（Bearer SYNC_TOKEN）
//
// 设计要点：
//   1. token 只在 Worker 内流转，永远不回传浏览器；
//   2. 页面没有任何写仓库配置的接口，唯一动作是"触发一次固定 workflow"；
//   3. 因此 GH_PAT 只需 Actions 读写权限，拿不到代码、改不了 Secret；
//   4. "认领查看"与"加入签到"是两件事：扫码即认领（不占额度、不写仓库），
//      只有点「加入自动签到」才消耗配额并触发 Actions。
import qrcode from 'qrcode-generator'
import { createQrKey, checkQrKey, getMyUserInfo, getGradeInfo } from './kugou.js'
import { dispatchWorkflow, latestRun } from './github.js'

/** 一次性扫码凭证（只用于「加入签到」，里面才有 token） */
const SESSION_TTL = 600/** 身份会话有效期：30 天 */
const ID_SESSION_TTL = 30 * 86400
/** 剩余不足 15 天才续写一次，避免每次访问都产生 KV 写入 */
const ID_SESSION_RENEW = 15 * 86400
const COOKIE_NAME = 'kg_sess'
/**
 * 前端版本号：每次发新版都改一下。
 * 页面会拿它和本机记住的版本对比，不一致就带 ?v= 重新加载一次，
 * 这样即使浏览器缓存了旧页面，也会自动切到新版。
 */
const APP_VERSION = '2026-12-14-b'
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
      ...extraHeaders,
    },
  })

const bad = (msg, status = 400, extra = {}) => json({ ok: false, error: msg, ...extra }, status)

function timingSafeEqual(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa.length !== sb.length) return false
  let diff = 0
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i)
  return diff === 0
}

function isAdmin(request, env) {
  const header = request.headers.get('X-Auth') || ''
  return Boolean(env.ADMIN_TOKEN) && timingSafeEqual(header, env.ADMIN_TOKEN)
}

function clientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    'unknown'
  )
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
  if (isAdmin(request, env)) return { role: 'admin', session }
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
const GUEST_CFG_KEY = 'guestcfg'

/** 读管理员配置的配额；没配过就用默认值，非法值一律夹回范围内 */
async function readGuestConfig(env) {
  const fallback = { dailyLimit: DEFAULT_DAILY_LIMIT, acctLimit: DEFAULT_ACCT_LIMIT, updatedAt: null }
  const raw = await env.STATE.get(GUEST_CFG_KEY)
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    const clamp = (v, d) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return d
      return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.floor(n)))
    }
    return {
      dailyLimit: clamp(parsed.dailyLimit, DEFAULT_DAILY_LIMIT),
      acctLimit: clamp(parsed.acctLimit, DEFAULT_ACCT_LIMIT),
      updatedAt: parsed.updatedAt || null,
    }
  } catch {
    return fallback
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

/** 当前 IP 的加号配额快照，前端直接拿去显示 */
async function readAddQuota(env, ip, role) {
  const cfg = await readGuestConfig(env)
  if (role === 'admin') {
    return {
      unlimited: true,
      dailyLimit: cfg.dailyLimit,
      used: 0,
      left: cfg.dailyLimit,
      acctLimit: cfg.acctLimit,
      acctUsed: 0,
      acctLeft: cfg.acctLimit,
      canAdd: true,
    }
  }
  const used = Number(await env.STATE.get(addDayKey(ip))) || 0
  const added = await readAddedAccounts(env, ip)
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
    canAdd: left > 0 && acctLeft > 0,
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

/** 有任务在跑时不允许删账号，避免"删到一半又被签到写回来" */
async function anyRunningRun(env) {
  const workflows = [
    env.ADD_WORKFLOW || '快捷添加账号.yml',
    env.CHECKIN_WORKFLOW || '签到.yml',
  ]
  for (const workflow of workflows) {
    try {
      const run = await latestRun({ token: env.GH_PAT, repo: env.GH_REPO, workflow })
      if (run && (run.status === 'in_progress' || run.status === 'queued')) {
        return { workflow, run }
      }
    } catch {
      // 查询失败不当作"在跑"，否则 PAT 抖一下就永远删不了
    }
  }
  return null
}

function qrSvg(url) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

function sessionKey(id) {
  return `sess:${id}`
}

const RELOGIN_RE = /token\s*过期|账号不存在|登录失效|invalid\s*token/i

/** 账号元数据里只有管理员该看到的字段（谁加的、认领记录），发给扫码用户前剥掉 */
const ADMIN_ONLY_FIELDS = ['addedBy', 'lastClaimAt', 'claims']

function stripAdminFields(account) {
  const out = { ...account }
  for (const k of ADMIN_ONLY_FIELDS) delete out[k]
  return out
}

/** 公共统计：只有数字，不含昵称 / userid / VIP 等任何账号细节 */
function publicStats(state) {
  const today = cnDate()
  let done = 0
  let wait = 0
  let err = 0
  for (const a of state.accounts) {
    if (RELOGIN_RE.test(String(a.error || ''))) err += 1
    else if (a.lastCheckin === today && a.ok !== false) done += 1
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

const AVATAR_KEYS = ['pic', 'photo', 'headimg', 'head_img', 'avatar', 'avatar_url', 'logo', 'user_pic']
const NICK_KEYS = ['nickname', 'nick', 'username', 'user_name']
const SIGN_KEYS = ['signature', 'sign', 'memo']
const SENSITIVE_KEY_RE = /token|cookie|secret|password|phone|mobile|email|auth/i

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

/** 头像可能是完整 URL，也可能只是图床文件名 */
function normalizeAvatar(raw) {
  const v = String(raw || '').trim()
  if (!v) return ''
  if (/^https?:\/\//i.test(v)) return v.replace(/^http:\/\//i, 'https://')
  if (v.startsWith('//')) return 'https:' + v
  if (/[\s/]/.test(v)) return ''
  return 'https://c1.kgimg.com/v2/kugouicon/' + v
}

/** 只留标量字段，方便排查接口到底返回了什么（不含任何敏感键） */
function sanitizeRaw(data) {
  const out = {}
  if (!data || typeof data !== 'object') return out
  for (const [k, v] of Object.entries(data)) {
    if (SENSITIVE_KEY_RE.test(k)) continue
    if (v === null || v === undefined) continue
    if (typeof v === 'string') out[k] = v.length > 400 ? v.slice(0, 400) : v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v) && v.length <= 3 && v.every((x) => typeof x !== 'object')) out[k] = v.slice(0, 3)
  }
  return out
}

/**
 * 扫码成功后顺手抓一次账号资料。两个接口互相独立，任何一个失败都不影响登录。
 * 资料只存在会话里（自己的 Cookie 对应的 KV 记录），不含 token。
 */
async function fetchProfile({ token, userid, nickname, qrRaw }) {
  const profile = { nickname: nickname || '', fetchedAt: Date.now() }
  const [infoRes, gradeRes] = await Promise.allSettled([
    getMyUserInfo({ token, userid }),
    getGradeInfo({ token, userid }),
  ])

  const info = infoRes.status === 'fulfilled' && infoRes.value && infoRes.value.data ? infoRes.value.data : null
  const grade = gradeRes.status === 'fulfilled' && gradeRes.value && gradeRes.value.data ? gradeRes.value.data : null

  if (info) {
    profile.nickname = pickStr(info, NICK_KEYS) || profile.nickname
    profile.avatar = normalizeAvatar(pickStr(info, AVATAR_KEYS))
    profile.signature = pickStr(info, SIGN_KEYS)
    const province = pickStr(info, ['province', 'province_name'])
    const city = pickStr(info, ['city', 'city_name'])
    profile.region = [province, city].filter(Boolean).join(' ')
    profile.follows = pickNum(info, ['follows', 'follow', 'follow_count'])
    profile.fans = pickNum(info, ['fans', 'fans_count', 'followed'])
    profile.level = pickNum(info, ['level', 'user_level', 'grade', 'p_grade'])
    profile.raw = sanitizeRaw(info)
  } else if (qrRaw) {
    // 资料接口没拿到就退而求其次：扫码接口的返回里也可能带头像
    profile.avatar = normalizeAvatar(pickStr(qrRaw, AVATAR_KEYS))
  }

  if (grade) {
    const g = {
      level: pickNum(grade, ['p_grade', 'grade', 'level']),
      listenSec: pickNum(grade, ['d_sec', 'total_sec', 'listen_sec']),
      duration: pickNum(grade, ['duration']),
      point: pickNum(grade, ['p_current_point', 'point']),
      nextLevel: pickNum(grade, ['p_next_grade']),
      nextPoint: pickNum(grade, ['p_next_grade_point']),
      serverTime: pickStr(grade, ['servertime']),
    }
    if (g.level !== null) profile.level = g.level
    if (g.listenSec !== null) profile.listenSec = g.listenSec
    if (g.point !== null) profile.point = g.point
    if (g.nextLevel !== null) profile.nextLevel = g.nextLevel
    if (g.nextPoint !== null) profile.nextPoint = g.nextPoint
    profile.gradeRaw = sanitizeRaw(grade)
  }

  profile.ok = Boolean(info || grade)
  if (infoRes.status === 'rejected') profile.infoError = String(infoRes.reason && infoRes.reason.message || infoRes.reason).slice(0, 120)
  if (gradeRes.status === 'rejected') profile.gradeError = String(gradeRes.reason && gradeRes.reason.message || gradeRes.reason).slice(0, 120)
  return profile
}

export default {
  /**
   * Cron Trigger 入口：每天 UTC 17:10（北京 01:10）触发一次签到。
   * GitHub 自己的 schedule 会延迟数小时，这里换成 Cloudflare 准点发 dispatch。
   */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const at = new Date().toISOString()
        console.log('cron fired', at, event.cron)
        try {
          await dispatchWorkflow({
            token: env.GH_PAT,
            repo: env.GH_REPO,
            workflow: env.CHECKIN_WORKFLOW || '签到.yml',
            ref: env.GH_REF || 'main',
          })
          await env.STATE.put('cron:last', JSON.stringify({ at, cron: event.cron, ok: true }))
        } catch (e) {
          console.error('定时签到触发失败:', e.message)
          await env.STATE.put(
            'cron:last',
            JSON.stringify({ at, cron: event.cron, ok: false, error: e.message })
          )
        }
      })()
    )
  },

  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    try {
      /* ---------- 当前身份 + 公共统计（登录页 / 启动时用） ---------- */
      if (path === '/api/session') {
        const me = await whoami(request, env)
        const state = await readState(env)
        const body = {
          ok: true,
          version: APP_VERSION,
          role: me.role,
          claimed: claimedList(me.session, state),
          public: publicStats(state),
        }
        if (me.role === 'user') body.quota = await readAddQuota(env, clientIp(request), 'user')
        const cookie = await maybeRenewSession(request, env, me.session)
        return json(body, 200, cookie ? { 'Set-Cookie': cookie } : {})
      }

      /* ---------- 管理员口令 ---------- */
      if (path === '/api/auth') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        if (isAdmin(request, env)) {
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
          return json(
            { ok: false, error: `口令连续错误 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟` },
            429
          )
        }
        return json({ ok: false, error: `口令不正确，还可尝试 ${f.left} 次` }, 401)
      }

      /* ---------- 扫码：生成二维码 ---------- */
      if (path === '/api/qr/new') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const { key, url: qrUrl } = await createQrKey()
        return json({ ok: true, key, svg: qrSvg(qrUrl) })
      }

      /* ---------- 扫码：查询状态 ---------- */
      if (path === '/api/qr/status') {
        const key = url.searchParams.get('key')
        if (!key) return bad('缺少 key')
        const st = await checkQrKey(key)
        if (!(st.status === 4 && st.token && st.userid)) {
          return json({ ok: true, status: st.status ?? 0 })
        }

        const userid = String(st.userid)
        const nickname = st.nickname || ''
        const ip = clientIp(request)
        const admin = isAdmin(request, env)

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

        const state = await readState(env)
        const acc = state.accounts.find((a) => String(a.userid) === userid)
        const inList = Boolean(acc)
        const needsRelogin = acc ? RELOGIN_RE.test(String(acc.error || '')) : false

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
          JSON.stringify({ userid, token: st.token, nickname, at: now }),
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
            quota: await readAddQuota(env, ip, admin ? 'admin' : 'user'),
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

        const cred = JSON.parse(raw)
        const admin = isAdmin(request, env)
        // 在合并前判断：这个账号是不是本来就在列表里（决定页面显示"新增"还是"更新登录"）
        const prevState = await readState(env)
        const existedBefore = prevState.accounts.some((a) => String(a.userid) === String(cred.userid))

        // 配额：重复扫已有账号（全局已存在或本 IP 已加过）只算更新，不占额度
        const ip = clientIp(request)
        const addedByIp = admin ? [] : await readAddedAccounts(env, ip)
        const isRepeat = existedBefore || addedByIp.includes(String(cred.userid))
        if (!admin && !isRepeat) {
          const q = await readAddQuota(env, ip, 'user')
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

        // 凭证放进一次性队列，由 Actions 主动领取：
        // 这样页面侧不写任何仓库配置（Secret / workflow 文件都不碰）
        const pendingId = crypto.randomUUID()
        await env.STATE.put(
          `pending:${pendingId}`,
          JSON.stringify({ userid: cred.userid, token: cred.token, nickname: cred.nickname, at: Date.now() }),
          { expirationTtl: SESSION_TTL }
        )

        try {
          await dispatchWorkflow({
            token: env.GH_PAT,
            repo: env.GH_REPO,
            workflow: env.ADD_WORKFLOW || '快捷添加账号.yml',
            ref: env.GH_REF || 'main',
            inputs: { pending_id: pendingId },
          })
        } catch (e) {
          await env.STATE.delete(`pending:${pendingId}`)
          throw e
        }

        await env.STATE.delete(sessionKey(sessionId))

        // 立刻把新账号写进本地元数据，页面不用等 Actions 就能看到（昵称为空时后续同步会补）
        await mergeAccounts(env, [{ userid: cred.userid, nickname: cred.nickname }], { touch: false })
        if (!existedBefore) {
          try {
            await patchAccountMeta(env, cred.userid, { addedBy: admin ? 'admin' : 'user' })
          } catch {
            // 元数据写失败不影响本次添加
          }
        }

        // 新增才扣额度；更新凭证不扣
        if (!admin && !isRepeat) {
          try {
            await noteAdd(env, ip, cred.userid)
          } catch {
            // 计数写失败不影响本次添加
          }
        }

        // existed=true 表示这个账号本来就在 USERINFO 里，Actions 那边只会更新 token
        return json({
          ok: true,
          userid: cred.userid,
          nickname: cred.nickname,
          pendingId,
          existed: existedBefore,
          quota: await readAddQuota(env, ip, admin ? 'admin' : 'user'),
        })
      }

      /* ---------- 扫码用户配额（仅管理员） ---------- */
      if (path === '/api/guest-config') {
        if (!isAdmin(request, env)) return bad('只有管理员可以调整扫码用户权限', 403)

        if (request.method === 'GET') {
          return json({
            ok: true,
            config: await readGuestConfig(env),
            min: LIMIT_MIN,
            max: LIMIT_MAX,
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
        const cur = await readGuestConfig(env)
        const dailyLimit = body?.dailyLimit === undefined ? cur.dailyLimit : pick(body.dailyLimit)
        const acctLimit = body?.acctLimit === undefined ? cur.acctLimit : pick(body.acctLimit)
        if (dailyLimit === null || acctLimit === null) return bad('次数必须是数字')

        const config = { dailyLimit, acctLimit, updatedAt: new Date().toISOString() }
        await env.STATE.put(GUEST_CFG_KEY, JSON.stringify(config))
        return json({ ok: true, config, min: LIMIT_MIN, max: LIMIT_MAX, claimLimit: CLAIM_DAILY_LIMIT })
      }

      /* ---------- 删除账号（仅管理员） ---------- */
      if (path === '/api/remove') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        if (!isAdmin(request, env)) return bad('只有管理员可以删除账号', 403)

        const body = await request.json().catch(() => null)
        const userid = String(body?.userid || '').trim()
        if (!userid) return bad('缺少 userid')

        const state = await readState(env)
        const target = state.accounts.find((a) => String(a.userid) === userid)
        if (!target) return bad('该账号不在列表中', 404)

        const busy = await anyRunningRun(env)
        if (busy) return bad('签到任务正在运行，请稍后再试', 409)

        // 真正的删除发生在 Actions 里：Secret 不可读，Worker 无法"从 USERINFO 里摘掉一个"
        await dispatchWorkflow({
          token: env.GH_PAT,
          repo: env.GH_REPO,
          workflow: env.REMOVE_WORKFLOW || '删除账号.yml',
          ref: env.GH_REF || 'main',
          inputs: { userid },
        })

        return json({ ok: true, userid, nickname: target.nickname || '' })
      }

      /* ---------- 退出扫码登录 ---------- */
      if (path === '/api/logout') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const id = readCookie(request, COOKIE_NAME)
        if (id) {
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
        return json({ ok: true }, 200, { 'Set-Cookie': clearIdSessionCookie(request) })
      }

      /* ---------- Actions 领取待添加凭证 ---------- */
      if (path === '/internal/pending') {
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        if (!env.SYNC_TOKEN || !timingSafeEqual(token, env.SYNC_TOKEN)) return bad('forbidden', 403)

        const id = url.searchParams.get('id')
        if (!id) return bad('缺少 id')

        const raw = await env.STATE.get(`pending:${id}`)
        if (!raw) return bad('待添加凭证不存在或已过期', 404)

        // 一次性领取：先删再返回，避免重复添加
        await env.STATE.delete(`pending:${id}`)
        return json({ ok: true, ...JSON.parse(raw) })
      }

      /* ---------- 账号列表 ---------- */
      if (path === '/api/accounts') {
        const me = await whoami(request, env)
        if (!me.role) return bad('请先扫码登录', 401)

        const state = await readState(env)
        let run = null
        let runError = null
        try {
          run = await latestRun({
            token: env.GH_PAT,
            repo: env.GH_REPO,
            workflow: env.ADD_WORKFLOW || '快捷添加账号.yml',
          })
        } catch (e) {
          // 只暴露状态码级信息，便于排查 PAT 失效，不泄露令牌本身
          runError = e && e.message ? String(e.message).slice(0, 200) : String(e)
        }
        const cronRaw = await env.STATE.get('cron:last')
        let cronLast = null
        try {
          cronLast = cronRaw ? JSON.parse(cronRaw) : null
        } catch {
          cronLast = { raw: cronRaw }
        }

        let accounts = state.accounts
        if (me.role !== 'admin') {
          const mine = new Set(me.session.userids)
          accounts = accounts.filter((a) => mine.has(String(a.userid))).map(stripAdminFields)
        }

        const cookie = await maybeRenewSession(request, env, me.session)
        return json(
          {
            ok: true,
            role: me.role,
            accounts,
            updatedAt: state.updatedAt,
            source: state.source || null,
            claimed: claimedList(me.session, state),
            latestRun: run,
            runError,
            hasPat: Boolean(env.GH_PAT),
            cronLast,
            quota: await readAddQuota(env, clientIp(request), me.role),
          },
          200,
          cookie ? { 'Set-Cookie': cookie } : {}
        )
      }

      /* ---------- Actions 上报账号状态 ---------- */
      if (path === '/internal/sync') {
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        if (!env.SYNC_TOKEN || !timingSafeEqual(token, env.SYNC_TOKEN)) return bad('forbidden', 403)

        const body = await request.json().catch(() => null)
        if (!body || !Array.isArray(body.accounts)) return bad('accounts 必须是数组')

        const state = await mergeAccounts(env, body.accounts, { touch: true, source: body.source })
        return json({ ok: true, total: state.accounts.length, updatedAt: state.updatedAt })
      }

      /* ---------- Actions 删除完成回调 ---------- */
      if (path === '/internal/remove') {
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        if (!env.SYNC_TOKEN || !timingSafeEqual(token, env.SYNC_TOKEN)) return bad('forbidden', 403)

        const body = await request.json().catch(() => null)
        const userid = String(body?.userid || '').trim()
        if (!userid) return bad('缺少 userid')

        const state = await readState(env)
        const accounts = state.accounts.filter((a) => String(a.userid) !== userid)
        const removed = state.accounts.length - accounts.length

        await env.STATE.put(
          'accounts',
          JSON.stringify({
            accounts,
            updatedAt: new Date().toISOString(),
            source: 'remove',
          })
        )
        return json({ ok: true, removed, total: accounts.length })
      }

      if (path.startsWith('/api/')) return bad('not found', 404)

      if (env.ASSETS) return env.ASSETS.fetch(request)
      return new Response('Not Found', { status: 404 })
    } catch (e) {
      return json({ ok: false, error: e && e.message ? e.message : String(e) }, 500)
    }
  },
}

async function readState(env) {
  const raw = await env.STATE.get('accounts')
  if (!raw) return { accounts: [], updatedAt: null }
  try {
    const parsed = JSON.parse(raw)
    return {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      updatedAt: parsed.updatedAt || null,
      source: parsed.source || null,
    }
  } catch {
    return { accounts: [], updatedAt: null }
  }
}

/**
 * 按 userid 合并账号元数据。
 * 只存昵称 / 签到状态 / VIP 到期时间，绝不存 token。
 * 未知的旧字段一律保留（addedBy / lastClaimAt / claims 等靠这个不被覆盖）。
 */
async function mergeAccounts(env, incoming, { touch = true, source = 'add' } = {}) {
  const state = await readState(env)
  const byId = new Map(state.accounts.map((a) => [String(a.userid), a]))

  for (const item of incoming) {
    const userid = String(item.userid ?? '').trim()
    if (!userid) continue
    const prev = byId.get(userid) || { userid, addedAt: new Date().toISOString() }
    const next = { ...prev }
    if (item.nickname) next.nickname = String(item.nickname)
    if (item.lastCheckin) next.lastCheckin = String(item.lastCheckin)
    if (typeof item.ok === 'boolean') next.ok = item.ok
    if (item.note !== undefined) next.note = String(item.note)
    if (item.vipExpiry) next.vipExpiry = String(item.vipExpiry)
    if (item.error) next.error = String(item.error)
    else if (item.ok === true) next.error = ''
    byId.set(userid, next)
  }

  const merged = {
    accounts: [...byId.values()].sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt))),
    updatedAt: touch ? new Date().toISOString() : state.updatedAt,
    source,
  }
  await env.STATE.put('accounts', JSON.stringify(merged))
  return merged
}

/** 只改某一条账号的元数据，不动 updatedAt（避免把"数据更新时间"刷成管理操作时间） */
async function patchAccountMeta(env, userid, patch) {
  const state = await readState(env)
  const idx = state.accounts.findIndex((a) => String(a.userid) === String(userid))
  if (idx < 0) return false
  const accounts = state.accounts.slice()
  accounts[idx] = { ...accounts[idx], ...patch }
  await env.STATE.put(
    'accounts',
    JSON.stringify({ accounts, updatedAt: state.updatedAt, source: state.source })
  )
  return true
}
