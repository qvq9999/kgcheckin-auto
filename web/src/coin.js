// 酷狗概念版「金币任务」标准版（仅管理员白名单账号使用）。
//
// 标准版范围（不刷视频/广告任务，不启用翻倍链）：
//   1. 每日签到（task/sign_state → check_risk → signon）
//   2. 日常小任务 2002 / 2003 / 2006 / 2008 / 1139（基础奖励各提交一次，不领 double_code）
//   3. 福利中心（扫描 11 个只读接口 → 领 task_report / 新人 VIP / 盲盒 / 抽奖 / 排行奖励）
//   4. 翻牌测运势（holiday_card，最多 3 轮，奖励是 VIP 秒数）
//   5. 任务 1105 定时领取（冷却到点再领，每天最多 35 次）
//   6. 收尾读余额，算今日净增金币
//
// 接口签名（对齐 2026-12 实测修正：扫码登录 token 需用主站平台参数 + 安卓盐）：
//   appid=1005 / clientver=20489，salt=OIlwieks28dk2k092lksi2UIkp，
//   signature = md5(salt + 按 key 排序的 k=v 拼接 + JSON body + salt)
//   不携带 srcappid / clienttoken（多带会被服务端判 20006）
//   三个前缀：/yutc（任务/账户）、/youth（福利/听歌上报）、/concepts（翻牌）
//
// 状态机：所有进度存在账号记录的 coin 字段里，每次调用只做预算内的一小段，
// 剩余步骤下次 Cron 继续；不会把上百个请求塞进同一次 Worker 调用。
import { md5 } from './md5.js'

export const COIN_APPID = '1005'
export const COIN_CLIENTVER = '20489'
export const COIN_SALT = 'OIlwieks28dk2k092lksi2UIkp'
export const COIN_TICKET_SALT = 't6us8yan^mEtWj7P'
const GATEWAY = 'https://gateway.kugou.com'
const UA = 'Mozilla/5.0 (Linux; Android 14; 2203121C Build/UKQ1.231003.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.0.0 Mobile Safari/537.36 KugouYouth'
// 本项目的 token 来自网页扫码登录，kugou.js 登录时固定使用 dfid='-' 这一组设备标识。
// 酷狗写接口（check_risk / task/submit）会校验 token 与登录设备绑定；用 token 另算一套
// 设备标识虽然读接口正常，但写接口一律返回 10002「系统繁忙」。金币请求必须复用同一组。
export const LOGIN_DFID = '-'
export const LOGIN_MID = md5(LOGIN_DFID) + md5(LOGIN_DFID).slice(0, 7)
export const LOGIN_UUID = md5(LOGIN_DFID + LOGIN_MID)

/** 标准版只碰这些日常小任务（视频/广告类 9、45、2022 不在此列） */
export const COIN_DAILY_ALLOW = [2002, 2003, 2006, 2008, 1139]
export const COIN_TASK_1105 = 1105
export const COIN_MAX_1105 = 35
/** 1105 冷却超过这个秒数就按当天结束处理（脚本同款上限 20 分钟） */
const WAIT_1105_MAX = 1200

const LISTEN_SONGS = [937093, 3146767]
const CONCEPTS_ACT_SIGN = 'holiday_lucky_card'
const FLIP_MAX = 3

/** 福利中心只读扫描接口（顺序与脚本一致） */
const WELFARE_READ = [
  ['/v1/invite/share_act_info', null, 'GET'],
  ['/v1/invite/award_tips', { show_box: 1 }, 'GET'],
  ['/v2/invite/award_list', { last_id: 0 }, 'GET'],
  ['/v1/invite/get_invitation_code', null, 'GET'],
  ['/v1/invite/get_user_invite_list', { last_id: 0 }, 'GET'],
  ['/v1/invite/rank_list', { is_prev: 0 }, 'GET'],
  ['/v5/user/get_account_stat', { supper_sign: 0 }, 'GET'],
  ['/v1/activity/get_listen_song_task', { source_id: 18, get_stats: 1 }, 'GET'],
  ['/v1/ad/get_ad_vip_time', null, 'GET'],
  ['/v1/free_package/get_vip_task', null, 'GET'],
  ['/v1/popup/check_popup', null, 'GET'],
]
const WELFARE_ID_KEYS = ['box_id', 'bsid']

/* ---------------- 签名 & 设备标识（纯函数，方便单测） ---------------- */

/**
 * 概念版 web 盐签名：md5(salt + 排序后的 k=v 拼接 + body + salt)
 * @param {Record<string, string|number>} params
 * @param {string} rawBody
 */
export function coinSign(params, rawBody = '') {
  const keys = Object.keys(params).sort()
  let joined = ''
  for (const k of keys) {
    const v = params[k]
    joined += `${k}=${v}`
  }
  if (rawBody) joined += rawBody
  return md5(`${COIN_SALT}${joined}${COIN_SALT}`)
}

/** 任务提交票据：md5(userid + taskid + 秒级时间戳 + 固定盐) */
export function coinTicket(userid, taskid, tsSec = Math.floor(Date.now() / 1000)) {
  return md5(`${String(userid)}${Number(taskid)}${Math.trunc(tsSec)}${COIN_TICKET_SALT}`)
}

/** 由 token 稳定派生 39 位纯数字 mid（对齐参考脚本 derive_mid(token)，同一账号不变） */
export function deriveMid(token) {
  const h = md5(`kg-mid:${String(token)}`)
  const n = BigInt('0x' + h) % (10n ** 39n)
  return n.toString().padStart(39, '0')
}

/** 由 token 稳定派生 23 位字母数字 dfid（对齐参考脚本 derive_dfid(token)：sha256 + 字母表） */
export async function deriveDfid(token) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`kg-dfid:${String(token)}`))
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
  const pool = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let out = ''
  for (let i = 0; i < 23; i++) {
    out += pool[parseInt(hex.slice(i * 2, i * 2 + 2), 16) % pool.length]
  }
  return out
}

/* ---------------- 网关请求 ---------------- */

async function coinCall({
  userid,
  token,
  prefix = '/yutc',
  path,
  method = 'GET',
  params = null,
  data,
  timeoutMs = 8000,
  fetchImpl = fetch,
}) {
  const uid = String(userid || '')
  const tk = String(token || '')
  const now = Date.now()
  const mid = LOGIN_MID
  const dfid = LOGIN_DFID
  const clienttime = String(Math.floor(now / 1000))
  const p = {
    appid: COIN_APPID,
    clientver: COIN_CLIENTVER,
    clienttime,
    mid,
    uuid: LOGIN_UUID,
    dfid,
    userid: uid,
    token: tk,
  }
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) p[k] = String(v)
    }
  }
  const raw = data === undefined ? '' : JSON.stringify(data)
  p.signature = coinSign(p, raw)

  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(p)) qs.set(k, String(v))

  const headers = {
    'User-Agent': UA,
    'Content-Type': 'application/json; charset=utf-8',
    'KG-CLIENTTIMEMS': String(now),
    clienttime,
    mid,
    dfid,
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
    // 与签到/实测脚本一致：同时带 Cookie（含 dfid）鉴权
    ...(tk ? { Cookie: `token=${tk}; userid=${uid}; dfid=${dfid}` } : {}),
  }
  const resp = await fetchImpl(`${GATEWAY}${prefix}${path}?${qs.toString()}`, {
    method,
    headers,
    body: raw || undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await resp.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`金币接口返回非 JSON（HTTP ${resp.status}）：${text.slice(0, 100)}`)
  }
}

/* ---------------- 返回判断 ---------------- */

export function coinOk(res) {
  return Number(res && res.status) === 1
}

export function coinErrText(res) {
  if (!res) return '无响应'
  const msg = res.error || res.error_msg || res.errmsg || res.message
  if (msg) return String(msg)
  return `errcode=${res.errcode ?? '-'} error_code=${res.error_code ?? '-'}`
}

function isAuthInvalidResp(res) {
  if (!res) return false
  const code = Number(res.errcode ?? res.error_code)
  if (code === 11002 || code === 20010) return true
  const msg = `${res.error || ''} ${res.error_msg || ''} ${res.errmsg || ''} ${res.message || ''}`
  return /请先登录|登录.*(失效|过期)|token.*(过期|失效)|凭证.*失效|账号不存在|重新登录/i.test(msg)
}

function isRiskResp(res) {
  if (!res) return false
  const code = Number(res.errcode ?? res.error_code)
  if (code === 51002) return true
  const msg = `${res.error || ''} ${res.error_msg || ''} ${res.errmsg || ''} ${res.message || ''}`
  return /51002|风控|需验证|验证码|安全验证/.test(msg)
}

function apiError(label, res) {
  const e = new Error(`${label}：${coinErrText(res)}`)
  e.coinCode = res && (res.errcode ?? res.error_code)
  e.coinRaw = res
  return e
}

function ensureOk(res, label) {
  if (!coinOk(res)) throw apiError(label, res)
  return res
}

function readAwardCoins(res) {
  const d = res && res.data
  const cands = [
    d && d.awards && d.awards.coins,
    d && d.coins,
    d && d.award_coins,
    d && d.coin,
    d && d.reward_coins,
  ]
  for (const v of cands) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

/** 递归收集响应里的 box_id / bsid（同脚本 find_values） */
function findWelfareIds(obj, out = { box_id: [], bsid: [] }, depth = 0) {
  if (!obj || depth > 8) return out
  if (Array.isArray(obj)) {
    for (const x of obj) findWelfareIds(x, out, depth + 1)
    return out
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (WELFARE_ID_KEYS.includes(k) && v !== null && v !== undefined && typeof v !== 'object') {
        if (!out[k].includes(v)) out[k].push(v)
      } else if (v && typeof v === 'object') {
        findWelfareIds(v, out, depth + 1)
      }
    }
  }
  return out
}

/* ---------------- 各接口 ---------------- */

const callUserInfo = (c) => coinCall({ ...c, prefix: '/yutc', path: '/youth/v1/user/info' })
const callInfos = (c) => coinCall({ ...c, prefix: '/yutc', path: '/youth/v1/system/infos' })
const callSignState = (c) => coinCall({ ...c, prefix: '/yutc', path: '/youth/v1/task/sign_state' })
const callCheckRisk = (c, taskid) => coinCall({ ...c, prefix: '/yutc', path: '/youth/v1/task/check_risk', params: { taskid } })
const callSignon = (c, code) => coinCall({
  ...c,
  prefix: '/yutc',
  path: '/youth/v1/task/signon',
  method: 'POST',
  params: { taskid: '100001', from: 'client' },
  data: { code, source: 18 },
})
const callTaskInfo = (c, taskid) => coinCall({
  ...c,
  prefix: '/yutc',
  path: '/youth/v1/task/info',
  params: { taskid, source: '18', pagename: 'taskcenter', appver: '1000' },
})
const callTaskSubmit = (c, taskid, showCoins) => coinCall({
  ...c,
  prefix: '/yutc',
  path: '/youth/v1/task/submit',
  method: 'POST',
  data: {
    appver: 1000,
    taskid: Number(taskid),
    show_coins: Number(showCoins) || 0,
    source: 18,
    clienttime_ms: Date.now(),
    user_label: {},
    ticket: coinTicket(c.userid, taskid),
  },
})
const callListenReport = (c, mixsongid) => coinCall({
  ...c,
  prefix: '/youth',
  path: '/v2/report/listen_song',
  method: 'POST',
  data: { mixsongid },
})
const callYouthApi = (c, path, { method = 'GET', params = null, data } = {}) =>
  coinCall({ ...c, prefix: '/youth', path, method, params, data })
const callHolidayInfo = (c) => coinCall({
  ...c,
  prefix: '/concepts',
  path: '/v1/holiday_card/info',
  params: { act_sign: CONCEPTS_ACT_SIGN },
})
const callHolidayDraw = (c, round) => coinCall({
  ...c,
  prefix: '/concepts',
  path: '/v1/holiday_card/draw',
  method: 'POST',
  data: { act_sign: CONCEPTS_ACT_SIGN, round: Number(round) },
})

/* ---------------- 状态机 ---------------- */

/** 当天全新的金币进度 */
export function emptyCoinState(date) {
  return {
    date,
    phase: 'sign',
    before: null,
    balance: null,
    after: null,
    gained: 0,
    awards: 0,
    rounds1105: 0,
    max1105: COIN_MAX_1105,
    vipSeconds: 0,
    sign: '',
    listen: false,
    dailyTried: {},
    scanIdx: 0,
    welfareIds: { box_id: [], bsid: [] },
    welfareQueue: [],
    flip: null,
    nextAt: 0,
    retryAt: 0,
    lastRunAt: 0,
    lastError: '',
    risk: false,
    done: false,
    updatedAt: 0,
  }
}

/** 这个账号今天是否到点该跑金币（enabled 白名单由调用方判断） */
export function coinDue(acc, today, now = Date.now()) {
  const c = acc && acc.coin
  if (!c || c.date !== today) return true
  if (c.done) return false
  if (Number(c.retryAt || 0) > now) return false
  const next = Number(c.nextAt || 0)
  return !next || next <= now
}

const PHASE_ORDER = ['sign', 'daily', 'welfare_scan', 'welfare_claim', 'flip', '1105', 'done']

function normalizeCoinState(prev, today) {
  const base = prev && prev.date === today ? { ...prev } : emptyCoinState(today)
  if (!base.welfareIds || typeof base.welfareIds !== 'object') base.welfareIds = { box_id: [], bsid: [] }
  if (!Array.isArray(base.welfareIds.box_id)) base.welfareIds.box_id = []
  if (!Array.isArray(base.welfareIds.bsid)) base.welfareIds.bsid = []
  if (!Array.isArray(base.welfareQueue)) base.welfareQueue = []
  if (!base.dailyTried || typeof base.dailyTried !== 'object') base.dailyTried = {}
  if (!Number.isFinite(Number(base.scanIdx))) base.scanIdx = 0
  if (!Number.isFinite(Number(base.rounds1105))) base.rounds1105 = 0
  if (!Number.isFinite(Number(base.max1105)) || Number(base.max1105) <= 0) base.max1105 = COIN_MAX_1105
  if (!PHASE_ORDER.includes(base.phase)) base.phase = 'sign'
  return base
}

/**
 * 推进一个账号的金币进度，最多消耗 budget 个上游请求。
 * 任何一步失败只记录 lastError / retryAt，不抛异常；成功推进的进度都会返回。
 *
 * @param {{acc:object, token:string, today:string, now?:number, budget?:number, fetchImpl?:Function}} opts
 * @returns {Promise<{coin:object, calls:number}>}
 */
export async function coinStep({ acc, token, today, now = Date.now(), budget = 24, force = false, fetchImpl = fetch }) {
  const c = normalizeCoinState(acc && acc.coin, today)
  if (c.done) return { coin: c, calls: 0 }
  if (!force && Number(c.retryAt || 0) > now) return { coin: c, calls: 0 }

  const ctx = { userid: String(acc.userid), token: String(token || ''), fetchImpl }
  let used = 0
  const left = () => budget - used
  const req = async (fn) => {
    used += 1
    return fn(ctx)
  }
  const finish = () => {
    c.updatedAt = now
    c.lastRunAt = now
    // 本轮有成功推进且没有报错时，清掉上一轮遗留的退避时间与风控标记，
    // 避免成功恢复后仍一直显示风控 / 被旧 retryAt 挡住。
    if (used > 0 && !c.lastError) {
      c.retryAt = 0
      c.risk = false
    }
    return { coin: c, calls: used }
  }

  try {
    /* 1. 余额 + 签到 */
    if (c.phase === 'sign') {
      if (c.before === null || c.before === undefined) {
        if (left() <= 0) return finish()
        const r = await req(callUserInfo)
        ensureOk(r, '读取金币余额')
        const bal = Number(r && r.data && r.data.account && r.data.account.balance_coins)
        c.before = Number.isFinite(bal) ? bal : 0
        c.balance = c.before
      }
      if (left() <= 0) return finish()
      const st = await req(callSignState)
      ensureOk(st, '读取签到状态')
      const list = Array.isArray(st && st.data && st.data.list) ? st.data.list : []
      const todayItem = list.find((x) => Number(x && x.today) === 1)
      if (!todayItem) {
        c.sign = 'none'
      } else if (Number(todayItem.state) !== 0) {
        c.sign = 'already'
      } else {
        if (left() > 0) {
          try {
            await req((x) => callCheckRisk(x, 100001))
          } catch {
            // 风控查询失败不拦签到
          }
        }
        if (left() <= 0) return finish()
        const sr = await req((x) => callSignon(x, todayItem.code))
        if (coinOk(sr)) {
          c.sign = 'ok'
          c.awards += readAwardCoins(sr)
        } else {
          c.sign = 'fail'
          c.lastError = `签到：${coinErrText(sr)}`
          if (isRiskResp(sr)) c.risk = true
        }
      }
      c.phase = 'daily'
      // 签到失败时保留 lastError 让前端能看到原因；成功 / 已签才清理旧错误
      if (c.sign !== 'fail') c.lastError = ''
      return finish()
    }

    /* 2. 日常小任务（只认白名单任务，基础奖励一次，不追 double_code） */
    if (c.phase === 'daily') {
      if (left() <= 0) return finish()
      const inf = await req(callInfos)
      ensureOk(inf, '读取任务列表')
      const tasks = Array.isArray(inf && inf.data && inf.data.tasks) ? inf.data.tasks : []
      for (const tid of COIN_DAILY_ALLOW) {
        const tried = String(c.dailyTried[tid] || '')
        // 成功/已领/关闭/不存在都跳过；失败项最多重试 3 次（临时 10002 等错误不至于丢掉当天任务）
        if (tried && !tried.startsWith('fail')) continue
        if (tried.startsWith('fail') && Number(tried.split(':')[1] || 0) >= 3) continue
        const t = tasks.find((x) => Number(x && x.profile && x.profile.taskid) === tid)
        if (!t) {
          c.dailyTried[tid] = 'absent'
          continue
        }
        const pr = t.profile || {}
        const stt = t.state || {}
        if (pr.open === 0 || pr.open === false) {
          c.dailyTried[tid] = 'closed'
          continue
        }
        const done = Number(stt.done_count) || 0
        const cap = Number(stt.max_done_count || pr.max_done_count) || 1
        if (done > 0 && done >= cap) {
          c.dailyTried[tid] = 'already'
          continue
        }
        if (tid === 2006 && !c.listen) {
          for (const sid of LISTEN_SONGS) {
            if (left() <= 0) return finish()
            try {
              await req((x) => callListenReport(x, sid))
            } catch {
              // 上报失败不影响后续任务
            }
          }
          c.listen = true
        }
        if (left() <= 0) return finish()
        const show = Number(pr.show_coins || pr.award_coins || 0) || 0
        const r = await req((x) => callTaskSubmit(x, tid, show))
        if (coinOk(r)) {
          const coins = readAwardCoins(r)
          c.awards += coins
          c.dailyTried[tid] = coins > 0 ? 'ok' : 'empty'
        } else {
          const prevN = tried.startsWith('fail') ? Number(tried.split(':')[1] || 0) : 0
          c.dailyTried[tid] = `fail:${prevN + 1}`
          c.lastError = `任务 ${tid}：${coinErrText(r)}`
          if (isRiskResp(r)) {
            c.risk = true
            c.retryAt = now + 2 * 3600 * 1000
            c.nextAt = c.retryAt
            return finish()
          }
        }
      }
      const retryLeft = COIN_DAILY_ALLOW.some((tid) => {
        const v = String(c.dailyTried[tid] || '')
        return v.startsWith('fail') && Number(v.split(':')[1] || 0) < 3
      })
      if (retryLeft) {
        // 有任务临时失败：先留在 daily，10 分钟后再试（手动执行不受此限）
        c.retryAt = now + 10 * 60 * 1000
        c.nextAt = c.retryAt
        return finish()
      }
      c.lastError = ''
      c.phase = 'welfare_scan'
      return finish()
    }

    /* 3. 福利中心扫描（逐步推进，预算不够下次接着扫） */
    if (c.phase === 'welfare_scan') {
      while (c.scanIdx < WELFARE_READ.length) {
        if (left() <= 0) return finish()
        const [path, params, method] = WELFARE_READ[c.scanIdx]
        try {
          const r = await req((x) => callYouthApi(x, path, { params, method }))
          if (coinOk(r)) {
            const found = findWelfareIds(r.data)
            for (const k of WELFARE_ID_KEYS) {
              for (const v of found[k] || []) {
                if (!c.welfareIds[k].includes(v)) c.welfareIds[k].push(v)
              }
            }
          }
        } catch {
          // 单个只读接口失败跳过
        }
        c.scanIdx += 1
      }
      const queue = [{ t: 'task_report' }, { t: 'account_stat' }]
      for (const box of c.welfareIds.box_id.slice(0, 10)) queue.push({ t: 'box', id: box })
      for (const bsid of c.welfareIds.bsid.slice(0, 10)) queue.push({ t: 'lottery', id: bsid })
      queue.push({ t: 'rank' })
      c.welfareQueue = queue
      c.phase = 'welfare_claim'
      return finish()
    }

    /* 4. 福利中心领取（队列式，预算不够下次继续） */
    if (c.phase === 'welfare_claim') {
      const q = c.welfareQueue
      while (q.length) {
        if (left() <= 0) return finish()
        const act = q.shift()
        try {
          let r = null
          if (act.t === 'task_report') {
            r = await req((x) => callYouthApi(x, '/v1/invite/task_report', { method: 'POST' }))
          } else if (act.t === 'account_stat') {
            r = await req((x) => callYouthApi(x, '/v5/user/get_account_stat', { params: { supper_sign: 0 } }))
            if (coinOk(r)) {
              const signin = Array.isArray(r.data && r.data.signin_list) ? r.data.signin_list : []
              for (const s of signin) {
                if (Number(s && s.receive_status) === 0 && s.period_id !== undefined && s.period_id !== null) {
                  q.push({ t: 'newvip', id: s.period_id })
                }
              }
            }
          } else if (act.t === 'newvip') {
            r = await req((x) => callYouthApi(x, '/v1/activity/receive_new_user_vip', { method: 'POST', data: { period_id: act.id } }))
          } else if (act.t === 'box') {
            r = await req((x) => callYouthApi(x, '/v1/invite/open_blind_box', { method: 'POST', params: { box_id: act.id } }))
          } else if (act.t === 'lottery') {
            r = await req((x) => callYouthApi(x, '/v1/lottery/draw', { method: 'POST', params: { act_id: 352 }, data: { bsid: act.id } }))
          } else if (act.t === 'rank') {
            r = await req((x) => callYouthApi(x, '/v1/invite/receive_rank_award', { method: 'POST' }))
          }
          if (r && coinOk(r)) c.awards += readAwardCoins(r)
        } catch {
          // 单条领取失败不影响其它
        }
      }
      c.phase = 'flip'
      c.flip = null
      return finish()
    }

    /* 5. 翻牌测运势（最多 3 轮，奖励 VIP 秒数） */
    if (c.phase === 'flip') {
      if (!c.flip || typeof c.flip !== 'object') {
        c.flip = { checked: false, cur: 0, top: FLIP_MAX, nextRound: 1 }
      }
      const f = c.flip
      if (!f.checked) {
        if (left() <= 0) return finish()
        const r = await req(callHolidayInfo)
        if (!coinOk(r)) {
          c.phase = '1105'
          c.flip = null
          return finish()
        }
        const d = r.data || {}
        f.checked = true
        f.cur = Number(d.current_round) || 0
        f.top = Number(d.max_round) || FLIP_MAX
        f.nextRound = f.cur + 1
        if (String(d.state || '').startsWith('FROZEN') || f.nextRound > f.top) {
          c.phase = '1105'
          c.flip = null
          return finish()
        }
      }
      while (f.nextRound <= f.top) {
        if (left() <= 0) return finish()
        const rd = await req((x) => callHolidayDraw(x, f.nextRound))
        if (!coinOk(rd)) {
          c.phase = '1105'
          c.flip = null
          return finish()
        }
        const d = rd.data || {}
        c.vipSeconds += Number(d.reward_seconds) || 0
        f.nextRound += 1
        if (d.award_handler === 'no_award') {
          if (left() <= 0) return finish()
          try {
            const r2 = await req(callHolidayInfo)
            const st2 = String(r2 && r2.data && r2.data.state)
            if (coinOk(r2) && st2.startsWith('FROZEN')) f.nextRound = f.top + 1
          } catch {
            // 忽略
          }
        }
      }
      c.phase = '1105'
      c.flip = null
      c.nextAt = 0
      return finish()
    }

    /* 6. 任务 1105：冷却到点领一次，没到点就按 next_award_time 定下次检查时间 */
    if (c.phase === '1105') {
      if (left() <= 0) return finish()
      const info = await req((x) => callTaskInfo(x, COIN_TASK_1105))
      if (!coinOk(info)) {
        if (isRiskResp(info) || isAuthInvalidResp(info)) throw apiError('1105 查询', info)
        c.lastError = `1105 查询：${coinErrText(info)}`
        c.nextAt = now + 5 * 60 * 1000
        return finish()
      }
      c.lastError = ''
      const d = info.data || {}
      const stt = d.state || {}
      const pr = d.profile || {}
      const done = Number(stt.done_count) || 0
      const cap = Number(stt.max_done_count || pr.max_done_count) || COIN_MAX_1105
      c.max1105 = cap || COIN_MAX_1105
      c.rounds1105 = done
      if (cap && done >= cap) {
        c.phase = 'done'
        return finish()
      }
      const srv = Number(stt.server_time) || Math.floor(now / 1000)
      let wait = stt.next_award_time ? Number(stt.next_award_time) - srv : 0
      if (!Number.isFinite(wait) || wait < 0) wait = 0
      if (wait > WAIT_1105_MAX) {
        c.phase = 'done'
        return finish()
      }
      if (wait > 0) {
        c.nextAt = now + (wait + 4) * 1000
        return finish()
      }
      if (left() <= 0) {
        c.nextAt = now + 60 * 1000
        return finish()
      }
      const sc = Number(stt.coins || pr.award_coins || pr.show_coins || 200) || 200
      const r = await req((x) => callTaskSubmit(x, COIN_TASK_1105, sc))
      if (!coinOk(r)) {
        if (isRiskResp(r) || isAuthInvalidResp(r)) throw apiError('1105 领取', r)
        c.lastError = `1105 领取：${coinErrText(r)}`
        c.nextAt = now + 3 * 60 * 1000
        return finish()
      }
      c.awards += readAwardCoins(r)
      c.rounds1105 = done + 1
      c.nextAt = now + 90 * 1000
      return finish()
    }

    /* 7. 收尾：读余额，算净增 */
    if (c.phase === 'done') {
      if (c.after === null || c.after === undefined) {
        if (left() > 0) {
          try {
            const r = await req(callUserInfo)
            if (coinOk(r)) {
              const bal = Number(r && r.data && r.data.account && r.data.account.balance_coins)
              if (Number.isFinite(bal)) {
                c.after = bal
                c.balance = bal
              }
            }
          } catch {
            // 余额读取失败用累计奖励兜底
          }
        }
      }
      if (c.after === null || c.after === undefined) {
        c.after = (Number(c.before) || 0) + (Number(c.awards) || 0)
        c.balance = c.after
      }
      const diff = Number(c.after) - (Number(c.before) || 0)
      c.gained = diff > 0 ? diff : (Number(c.awards) || 0)
      c.done = true
      c.nextAt = 0
      return finish()
    }

    // 未知阶段兜底
    c.phase = 'done'
    return finish()
  } catch (e) {
    const msg = (e && e.message) || String(e)
    c.lastError = msg
    if (isRiskResp(e && e.coinRaw) || /51002|风控|需验证|安全验证/.test(msg)) {
      c.risk = true
      c.retryAt = now + 2 * 3600 * 1000
    } else if (isAuthInvalidResp(e && e.coinRaw) || /11002|20010|请先登录|登录.*失效|token.*(过期|失效)/i.test(msg)) {
      c.retryAt = now + 30 * 60 * 1000
    } else {
      c.retryAt = now + 5 * 60 * 1000
    }
    c.nextAt = c.retryAt
    return finish()
  }
}