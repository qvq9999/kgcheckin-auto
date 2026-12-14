// 酷狗签到 · 网页加账号（Cloudflare Worker）
// 路由：
//   POST /api/auth          校验身份，返回 role（admin / guest）；游客免口令
//   POST /api/qr/new        生成二维码（返回 key + SVG）
//   GET  /api/qr/status     查询扫码状态；status=4 时写会话并返回 sessionId
//   POST /api/commit        把会话凭证挂到待领取队列 + 触发 Actions（不写任何仓库配置）
//   GET  /api/accounts      读取账号元数据（来自 Actions 同步）
//   POST /api/remove        删除账号（仅管理员）→ 触发删除 workflow
//   GET  /internal/pending  Actions 来领取待添加的凭证（Bearer SYNC_TOKEN，一次性）
//   POST /internal/sync     Actions 上报账号状态（Bearer SYNC_TOKEN）
//   POST /internal/remove   Actions 删完 USERINFO 后回调，清掉 KV 里那一条（Bearer SYNC_TOKEN）
// 设计要点：
//   1. token 只在 Worker 内流转，永远不回传浏览器；
//   2. 页面没有任何写仓库配置的接口，唯一动作是"触发一次固定 workflow"；
//   3. 因此 GH_PAT 只需 Actions 读写权限，拿不到代码、改不了 Secret。
import qrcode from 'qrcode-generator'
import { createQrKey, checkQrKey } from './kugou.js'
import { dispatchWorkflow, latestRun } from './github.js'

const SESSION_TTL = 600

// 口令连续错 N 次，锁 M 秒。6 位纯数字口令不加限流基本等于没有门。
const AUTH_MAX_FAILS = 3
const AUTH_LOCK_SECONDS = 600

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })

const bad = (msg, status = 400) => json({ ok: false, error: msg }, status)

function timingSafeEqual(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  if (sa.length !== sb.length) return false
  let diff = 0
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i)
  return diff === 0
}

/** 游客身份：免口令浏览，前端固定发这个值（不是机密，本来就允许任何人进入） */
const GUEST_TOKEN = 'guest'

/**
 * 判断请求带的是哪种身份。
 * @returns {'admin'|'guest'|null}
 */
function accessRole(request, env) {
  const header = request.headers.get('X-Auth') || ''
  if (env.ADMIN_TOKEN && timingSafeEqual(header, env.ADMIN_TOKEN)) return 'admin'
  // 兼容：老的通用口令仍然能进，但只给游客权限（只读）
  if (env.ACCESS_TOKEN && timingSafeEqual(header, env.ACCESS_TOKEN)) return 'guest'
  if (header === GUEST_TOKEN) return 'guest'
  return null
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

/* ---------- 游客加号配额 ---------- */
// 游客（免口令）每天最多 N 次「新增账号」，同一个 IP 累计最多 M 个不同账号。
// 管理员不受限；重复扫已有账号只是更新凭证，不消耗配额。
// 数值由管理员在网页「账号管理 → 游客权限」里调，存在 KV 的 guestcfg 键上。
const DEFAULT_DAILY_LIMIT = 3
const DEFAULT_ACCT_LIMIT = 2
const LIMIT_MIN = 0
const LIMIT_MAX = 50
const GUEST_CFG_KEY = 'guestcfg'

/** 读管理员配置的游客配额；没配过就用默认值，非法值一律夹回范围内 */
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
      if (path === '/api/auth') {
        if (request.method !== 'POST') return bad('method not allowed', 405)

        const role = accessRole(request, env)
        // 游客：不校验、不限流，直接放行（本来就是公开看板）
        if (role === 'guest') return json({ ok: true, role: 'guest' })

        const ip = clientIp(request)
        const locked = await lockedSeconds(env, ip)
        if (locked > 0) {
          return json(
            { ok: false, error: `口令错误次数过多，请 ${Math.ceil(locked / 60)} 分钟后再试` },
            429
          )
        }

        if (!role) {
          const f = await noteFailure(env, ip)
          if (f.locked) {
            return json(
              { ok: false, error: `口令连续错误 ${AUTH_MAX_FAILS} 次，已锁定 ${AUTH_LOCK_SECONDS / 60} 分钟` },
              429
            )
          }
          return json({ ok: false, error: `口令不正确，还可尝试 ${f.left} 次` }, 401)
        }

        await clearFailures(env, ip)
        return json({ ok: true, role })
      }

      if (path === '/api/qr/new') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        if (!accessRole(request, env)) return bad('口令不正确', 401)
        const { key, url: qrUrl } = await createQrKey()
        return json({ ok: true, key, svg: qrSvg(qrUrl) })
      }

      if (path === '/api/qr/status') {
        if (!accessRole(request, env)) return bad('口令不正确', 401)
        const key = url.searchParams.get('key')
        if (!key) return bad('缺少 key')
        const st = await checkQrKey(key)

        if (st.status === 4 && st.token && st.userid) {
          // 凭证落到 KV，浏览器只拿到一次性 sessionId
          const id = crypto.randomUUID()
          await env.STATE.put(
            sessionKey(id),
            JSON.stringify({
              userid: String(st.userid),
              token: st.token,
              nickname: st.nickname || '',
              at: Date.now(),
            }),
            { expirationTtl: SESSION_TTL }
          )
          // 重复扫码同一个账号：这里先告诉页面"已经在列表里"，
          // 页面就能提示"将更新登录凭证"而不是假装新增
          const known = await readState(env)
          const existed = known.accounts.some((a) => String(a.userid) === String(st.userid))
          return json({ ok: true, status: 4, nickname: st.nickname || '', sessionId: id, existed })
        }
        return json({ ok: true, status: st.status ?? 0 })
      }

      if (path === '/api/commit') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const role = accessRole(request, env)
        if (!role) return bad('口令不正确', 401)

        const { sessionId } = await request.json().catch(() => ({}))
        if (!sessionId) return bad('缺少 sessionId')

        const raw = await env.STATE.get(sessionKey(sessionId))
        if (!raw) return bad('登录已过期，请重新扫码', 410)

        const cred = JSON.parse(raw)
        // 在合并前判断：这个账号是不是本来就在列表里（决定页面显示"新增"还是"更新登录"）
        const prevState = await readState(env)
        const existedBefore = prevState.accounts.some((a) => String(a.userid) === String(cred.userid))

        // 游客配额：重复扫已有账号（全局已存在或本 IP 已加过）只算更新，不占额度
        const ip = clientIp(request)
        const addedByIp = role === 'admin' ? [] : await readAddedAccounts(env, ip)
        const isRepeat = existedBefore || addedByIp.includes(String(cred.userid))
        if (role !== 'admin' && !isRepeat) {
          const q = await readAddQuota(env, ip, role)
          if (q.left <= 0) {
            return json(
              { ok: false, error: `今日扫码加号次数已用完（每天 ${q.dailyLimit} 次），明天再来`, quota: q },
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

        // 新增才扣额度；更新凭证不扣
        if (role !== 'admin' && !isRepeat) {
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
          quota: await readAddQuota(env, ip, role),
        })
      }

      // 管理员调整游客权限：每天可新增次数、单 IP 累计账号数
      if (path === '/api/guest-config') {
        const role = accessRole(request, env)
        if (!role) return bad('口令不正确', 401)
        if (role !== 'admin') return bad('只有管理员可以调整游客权限', 403)

        if (request.method === 'GET') {
          return json({ ok: true, config: await readGuestConfig(env), min: LIMIT_MIN, max: LIMIT_MAX })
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
        return json({ ok: true, config, min: LIMIT_MIN, max: LIMIT_MAX })
      }

      if (path === '/api/remove') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const role = accessRole(request, env)
        if (!role) return bad('口令不正确', 401)
        if (role !== 'admin') return bad('只有管理员可以删除账号', 403)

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

      if (path === '/api/accounts') {
        if (!accessRole(request, env)) return bad('口令不正确', 401)
        const state = await readState(env)
        let run = null
        let runError = null
        try {
          run = await latestRun({ token: env.GH_PAT, repo: env.GH_REPO, workflow: env.ADD_WORKFLOW || '快捷添加账号.yml' })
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
        return json({
          ok: true,
          ...state,
          latestRun: run,
          runError,
          hasPat: Boolean(env.GH_PAT),
          cronLast,
          quota: await readAddQuota(env, clientIp(request), accessRole(request, env)),
        })
      }

      if (path === '/internal/sync') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
        const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
        if (!env.SYNC_TOKEN || !timingSafeEqual(token, env.SYNC_TOKEN)) return bad('forbidden', 403)

        const body = await request.json().catch(() => null)
        if (!body || !Array.isArray(body.accounts)) return bad('accounts 必须是数组')

        const state = await mergeAccounts(env, body.accounts, { touch: true, source: body.source })
        return json({ ok: true, total: state.accounts.length, updatedAt: state.updatedAt })
      }

      if (path === '/internal/remove') {
        if (request.method !== 'POST') return bad('method not allowed', 405)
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
