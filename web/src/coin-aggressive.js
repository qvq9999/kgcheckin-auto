// 酷狗概念版「金币任务」激进版（仅自建服务器 / 管理员白名单账号使用）。
//
// 与标准版共用同一套请求签名与返回判断（appid/clientver/salt 直接取自 coin.js），
// 差别在收益链路（对齐参考脚本「酷狗概念版跑25W金币 v3.5」）：
//   1. 每日签到、日常小任务 2002 / 2003 / 2006 / 2008 / 1139
//   2. 视频 / 广告类任务 9（最多 60 次）、45（最多 15 次）、2022（最多 4 次）、1107（最多 10 次）
//   3. 每次 task/submit 成功后继续吃「翻倍链」：double_code + double_award_type=2 + use_uni_award=1，
//      每档 +500，单轮最多 12 档（翻倍链自带节奏，每次请求间隔约 1.5 秒）
//   4. 福利中心扫描 / 领取、翻牌测运势（沿用标准版）
//   5. 任务 1105：冷却到点领一次，每次也吃满翻倍链，每天最多 35 次
//
// 状态机与标准版一致：进度存在账号的 coin 字段里，每次调用只消耗 budget 个上游请求，
// 没做完的留给下一跳继续；翻倍链中途预算用完也会停在 double 状态，下一跳接着翻。
// 所有延时都只在「还有预算、还要继续」时才 sleep，避免白白拖长一次 tick。
import {
  COIN_APPID,
  COIN_CLIENTVER,
  COIN_SALT,
  LOGIN_DFID,
  LOGIN_MID,
  LOGIN_UUID,
  coinSign,
  coinTicket,
  coinOk,
  coinErrText,
} from './coin.js'

const GATEWAY = 'https://gateway.kugou.com'
const UA = 'Mozilla/5.0 (Linux; Android 14; 2203121C Build/UKQ1.231003.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.0.0 Mobile Safari/537.36 KugouYouth'

export const AG_TASK_1105 = 1105
export const AG_MAX_1105 = 35
export const AG_MAX_DOUBLE = 12
export const AG_TASK_CAPS = { 9: 60, 45: 15, 2022: 4, 1105: 35, 1107: 10 }
/** 参考脚本里写死的展示金币数（任务 9 / 45 的 award 是 0，2022 展示 100） */
const AG_SHOW_COINS = { 9: 200, 45: 200, 2022: 100 }
/** 下载试玩任务需要广告 SDK 回传，跳过 */
const AG_SKIP_TASKS = new Set([1, 2124])
const AG_WAIT_1105_MAX = 1200
// 提前阶段（日常/福利/翻牌还没跑完）两次 1105 之间至少隔 15 分钟：
// 1105 的 next_award_time 经常直接为 0，若每跳都优先 1105 会把整跳预算吃光，
// 导致日常任务永远得不到推进（任务列表一直不建、刷视频停在最后几次）。隔一跳做日常。
const AG_EARLY_1105_GAP_MS = 15 * 60 * 1000
const AG_DELAY_ROUND_MS = 1500
const AG_DELAY_DOUBLE_MS = 1500

const LISTEN_SONGS = [937093, 3146767]
const CONCEPTS_ACT_SIGN = 'holiday_lucky_card'
const FLIP_MAX = 3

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

/* ---------------- 网关请求（与标准版 coin.js 的 coinCall 保持同一套签名/请求头） ---------------- */

async function agCall({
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
  // 与标准版一致：写接口绑定扫码登录设备，必须复用 dfid=- 那组 mid/dfid/uuid；
  // 用 token 另算设备标识读接口正常，但 task/submit 会返回 10002「系统繁忙」。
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

const callUserInfo = (c) => agCall({ ...c, prefix: '/yutc', path: '/youth/v1/user/info' })
const callInfos = (c) => agCall({ ...c, prefix: '/yutc', path: '/youth/v1/system/infos' })
const callSignState = (c) => agCall({ ...c, prefix: '/yutc', path: '/youth/v1/task/sign_state' })
const callCheckRisk = (c, taskid) => agCall({ ...c, prefix: '/yutc', path: '/youth/v1/task/check_risk', params: { taskid } })
const callSignon = (c, code) => agCall({
  ...c,
  prefix: '/yutc',
  path: '/youth/v1/task/signon',
  method: 'POST',
  params: { taskid: '100001', from: 'client' },
  data: { code, source: 18 },
})
const callTaskInfo = (c, taskid) => agCall({
  ...c,
  prefix: '/yutc',
  path: '/youth/v1/task/info',
  params: { taskid, source: '18', pagename: 'taskcenter', appver: '1000' },
})

/**
 * 满链提交（基础档 + 翻倍档用同一个接口）：
 *  - 基础：{ appver, taskid, show_coins, source, clienttime_ms, user_label, ticket }
 *  - 翻倍：额外带 double_code + double_award_type=2（每档 +500）+ use_uni_award=1（无需真实看广告）
 */
const callTaskSubmit = (c, taskid, showCoins, doubleCode = '') => {
  const data = {
    appver: 1000,
    taskid: Number(taskid),
    show_coins: Number(showCoins) || 0,
    source: 18,
    clienttime_ms: Date.now(),
    user_label: {},
    ticket: coinTicket(c.userid, taskid),
  }
  if (doubleCode) {
    data.double_code = String(doubleCode)
    data.double_award_type = 2
    data.use_uni_award = 1
  }
  return agCall({ ...c, prefix: '/yutc', path: '/youth/v1/task/submit', method: 'POST', data })
}

const callListenReport = (c, mixsongid) => agCall({
  ...c,
  prefix: '/youth',
  path: '/v2/report/listen_song',
  method: 'POST',
  data: { mixsongid },
})
const callYouthApi = (c, path, { method = 'GET', params = null, data } = {}) =>
  agCall({ ...c, prefix: '/youth', path, method, params, data })
const callHolidayInfo = (c) => agCall({
  ...c,
  prefix: '/concepts',
  path: '/v1/holiday_card/info',
  params: { act_sign: CONCEPTS_ACT_SIGN },
})
const callHolidayDraw = (c, round) => agCall({
  ...c,
  prefix: '/concepts',
  path: '/v1/holiday_card/draw',
  method: 'POST',
  data: { act_sign: CONCEPTS_ACT_SIGN, round: Number(round) },
})

/* ---------------- 状态机 ---------------- */

/** 当天全新的激进版金币进度 */
export function emptyAggressiveState(date) {
  return {
    date,
    mode: 'aggressive',
    phase: 'sign',
    before: null,
    balance: null,
    after: null,
    gained: 0,
    awards: 0,
    rounds1105: 0,
    max1105: AG_MAX_1105,
    vipSeconds: 0,
    sign: '',
    signChecked: false,
    signCode: null,
    signRiskChecked: false,
    listen: false,
    listenIdx: 0,
    tasksBuilt: false,
    taskQueue: [],
    taskIdx: 0,
    earnedByTask: {},
    double: null,
    info1105: null,
    scanIdx: 0,
    welfareIds: { box_id: [], bsid: [] },
    welfareQueue: [],
    flip: null,
    nextAt: 0,
    next1105At: 0,
    skip1105: false,
    retryAt: 0,
    lastRunAt: 0,
    lastError: '',
    risk: false,
    done: false,
    updatedAt: 0,
  }
}

const AG_PHASES = ['sign', 'daily', 'welfare_scan', 'welfare_claim', 'flip', '1105', 'done']

function normalizeAggressiveState(prev, today) {
  const base = prev && prev.date === today && prev.mode === 'aggressive'
    ? { ...prev }
    : emptyAggressiveState(today)
  if (!base.welfareIds || typeof base.welfareIds !== 'object') base.welfareIds = { box_id: [], bsid: [] }
  if (!Array.isArray(base.welfareIds.box_id)) base.welfareIds.box_id = []
  if (!Array.isArray(base.welfareIds.bsid)) base.welfareIds.bsid = []
  if (!Array.isArray(base.welfareQueue)) base.welfareQueue = []
  if (!Array.isArray(base.taskQueue)) base.taskQueue = []
  if (!base.earnedByTask || typeof base.earnedByTask !== 'object') base.earnedByTask = {}
  if (!Number.isFinite(Number(base.scanIdx))) base.scanIdx = 0
  if (!Number.isFinite(Number(base.listenIdx))) base.listenIdx = 0
  if (!Number.isFinite(Number(base.taskIdx))) base.taskIdx = 0
  if (!Number.isFinite(Number(base.rounds1105))) base.rounds1105 = 0
  if (!Number.isFinite(Number(base.max1105)) || Number(base.max1105) <= 0) base.max1105 = AG_MAX_1105
  if (!AG_PHASES.includes(base.phase)) base.phase = 'sign'
  if (base.double && (!base.double.code || !base.double.tid)) base.double = null
  if (base.info1105 && typeof base.info1105 !== 'object') base.info1105 = null
  if (!Number.isFinite(Number(base.next1105At))) base.next1105At = 0
  if (base.next1105At < 0) base.next1105At = 0
  base.skip1105 = base.skip1105 === true
  return base
}

function addEarned(c, tid, coins) {
  const n = Number(coins) || 0
  if (n <= 0) return
  const k = String(tid)
  c.earnedByTask[k] = (Number(c.earnedByTask[k]) || 0) + n
}

/**
 * 推进一个账号的激进版金币进度，最多消耗 budget 个上游请求。
 * @param {{acc:object, token:string, today:string, now?:number, budget?:number, force?:boolean, fetchImpl?:Function, sleep?:Function, delayRoundMs?:number, delayDoubleMs?:number, maxDouble?:number}} opts
 * @returns {Promise<{coin:object, calls:number}>}
 */
export async function aggressiveCoinStep({
  acc,
  token,
  today,
  now = Date.now(),
  budget = 24,
  force = false,
  fetchImpl = fetch,
  sleep = null,
  delayRoundMs = AG_DELAY_ROUND_MS,
  delayDoubleMs = AG_DELAY_DOUBLE_MS,
  maxDouble = AG_MAX_DOUBLE,
}) {
  const c = normalizeAggressiveState(acc && acc.coin, today)
  if (c.done) return { coin: c, calls: 0 }
  if (!force && Number(c.retryAt || 0) > now) return { coin: c, calls: 0 }

  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((r) => setTimeout(r, ms))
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
    if (used > 0 && !c.lastError) {
      c.retryAt = 0
      c.risk = false
    }
    return { coin: c, calls: used }
  }
  const pace = async (ms) => {
    if (left() > 0) await wait(ms)
  }

  /** 翻倍链一步：成功返回 'continue'（继续翻）或 'ended'（本轮翻完），需要暂停则返回 'pause' */
  const doubleOnce = async (is1105) => {
    const d = c.double
    const dr = await req((x) => callTaskSubmit(x, d.tid, d.show, d.code))
    if (!coinOk(dr)) {
      if (isRiskResp(dr) || isAuthInvalidResp(dr)) throw apiError(`任务 ${d.tid} 翻倍`, dr)
      d.fails = (Number(d.fails) || 0) + 1
      c.lastError = `任务 ${d.tid} 翻倍：${coinErrText(dr)}`
      if (d.fails >= 3) {
        c.double = null
        if (is1105) c.nextAt = now + 60 * 1000
        else {
          const item = c.taskQueue[c.taskIdx]
          if (item) item.left = Math.max(0, (Number(item.left) || 0) - 1)
        }
        await pace(delayRoundMs)
        return 'ended'
      }
      c.nextAt = now + 60 * 1000
      return 'pause'
    }
    c.lastError = ''
    const coins = readAwardCoins(dr)
    if (coins > 0) {
      c.awards += coins
      addEarned(c, d.tid, coins)
    }
    const nextCode = dr && dr.data && dr.data.double_code
    d.round = (Number(d.round) || 0) + 1
    if (!nextCode || coins <= 0 || d.round >= maxDouble) {
      c.double = null
      if (is1105) {
        c.nextAt = now + 90 * 1000
      } else {
        const item = c.taskQueue[c.taskIdx]
        if (item) item.left = Math.max(0, (Number(item.left) || 0) - 1)
      }
      await pace(delayRoundMs)
      return 'ended'
    }
    d.code = String(nextCode)
    d.fails = 0
    await pace(delayDoubleMs)
    return 'continue'
  }

  try {
    /* 1. 余额 + 签到（拆成可持久化的子步骤，预算再小也能续上） */
    if (c.phase === 'sign') {
      if (c.before === null || c.before === undefined) {
        if (left() <= 0) return finish()
        const r = await req(callUserInfo)
        ensureOk(r, '读取金币余额')
        const bal = Number(r && r.data && r.data.account && r.data.account.balance_coins)
        c.before = Number.isFinite(bal) ? bal : 0
        c.balance = c.before
      }
      if (!c.signChecked) {
        if (left() <= 0) return finish()
        const st = await req(callSignState)
        ensureOk(st, '读取签到状态')
        const list = Array.isArray(st && st.data && st.data.list) ? st.data.list : []
        const todayItem = list.find((x) => Number(x && x.today) === 1)
        c.signChecked = true
        if (!todayItem) c.sign = 'none'
        else if (Number(todayItem.state) !== 0) c.sign = 'already'
        else c.signCode = String(todayItem.code ?? '')
      }
      if (c.signChecked && !c.sign && c.signCode !== null && c.signCode !== undefined) {
        if (!c.signRiskChecked && left() > 0) {
          c.signRiskChecked = true
          try {
            await req((x) => callCheckRisk(x, 100001))
          } catch {
            // 风控查询失败不拦签到
          }
        }
        if (left() <= 0) return finish()
        const sr = await req((x) => callSignon(x, c.signCode))
        if (coinOk(sr)) {
          c.sign = 'ok'
          c.awards += readAwardCoins(sr)
        } else {
          c.sign = 'fail'
          c.lastError = `签到：${coinErrText(sr)}`
          if (isRiskResp(sr)) c.risk = true
        }
        c.signCode = ''
      }
      c.phase = 'daily'
      // 签到失败时保留 lastError 让前端能看到原因；成功 / 已签才清理旧错误
      if (c.sign !== 'fail') c.lastError = ''
      return finish()
    }

    const dayEndMs = (() => {
      const t = Date.parse(`${today}T23:59:59.999+08:00`)
      return Number.isFinite(t) ? t : now + 24 * 3600 * 1000
    })()

    /**
     * 1105 的单步推进（提前阶段与收尾阶段共用）：
     * 负责续完翻倍链、查询 task/info、领取并吃满翻倍。
     * early=true 表示主阶段还没走完，遇到冷却只记录 next1105At，
     * 不把 1105 标成结束，也不能把整跳预算都耗在等待上。
     */
    const step1105 = async ({ early = false } = {}) => {
      while (c.double && c.double.tid === AG_TASK_1105 && left() > 0) {
        const dr = await doubleOnce(true)
        if (dr === 'pause') return 'paused'
      }
      if (c.double && c.double.tid === AG_TASK_1105) return 'paused'
      if (c.skip1105 || (Number(c.rounds1105) || 0) >= (Number(c.max1105) || AG_MAX_1105)) {
        c.skip1105 = true
        c.info1105 = null
        if (!early) c.phase = 'done'
        return 'done'
      }
      let meta = c.info1105 && c.info1105.date === today ? c.info1105 : null
      if (!meta) {
        if (left() <= 0) return 'paused'
        const info = await req((x) => callTaskInfo(x, AG_TASK_1105))
        if (!coinOk(info)) {
          if (isRiskResp(info) || isAuthInvalidResp(info)) throw apiError('1105 查询', info)
          c.lastError = `1105 查询：${coinErrText(info)}`
          const waitNext = now + 5 * 60 * 1000
          if (early) {
            c.next1105At = waitNext
            if (waitNext > dayEndMs) c.skip1105 = true
          } else {
            c.nextAt = waitNext
          }
          return 'paused'
        }
        c.lastError = ''
        const d = info.data || {}
        const stt = d.state || {}
        const pr = d.profile || {}
        const done = Number(stt.done_count) || 0
        const cap = Number(stt.max_done_count || pr.max_done_count) || AG_MAX_1105
        c.max1105 = cap || AG_MAX_1105
        c.rounds1105 = done
        if (cap && done >= cap) {
          c.skip1105 = true
          c.info1105 = null
          if (!early) c.phase = 'done'
          return 'done'
        }
        const srv = Number(stt.server_time) || Math.floor(now / 1000)
        let waitSec = stt.next_award_time ? Number(stt.next_award_time) - srv : 0
        if (!Number.isFinite(waitSec) || waitSec < 0) waitSec = 0
        if (waitSec > AG_WAIT_1105_MAX) {
          if (early) {
            const next = Math.max(now + (waitSec + 4) * 1000, now + AG_EARLY_1105_GAP_MS)
            if (next > dayEndMs) {
              c.skip1105 = true
              return 'done'
            }
            c.next1105At = next
            return 'waiting'
          }
          c.phase = 'done'
          c.skip1105 = true
          c.info1105 = null
          return 'done'
        }
        if (waitSec > 0) {
          if (early) {
            const next = Math.max(now + (waitSec + 4) * 1000, now + AG_EARLY_1105_GAP_MS)
            if (next > dayEndMs) {
              c.skip1105 = true
              return 'done'
            }
            c.next1105At = next
          } else {
            c.nextAt = now + (waitSec + 4) * 1000
          }
          return 'waiting'
        }
        const sc = Number(stt.coins || pr.award_coins || pr.show_coins || 200) || 200
        meta = { date: today, done, cap, sc }
        c.info1105 = meta
      }
      if (left() <= 0) return 'waiting'
      const sc = Number(meta.sc) || 200
      const r = await req((x) => callTaskSubmit(x, AG_TASK_1105, sc))
      if (!coinOk(r)) {
        c.info1105 = null
        if (isRiskResp(r) || isAuthInvalidResp(r)) throw apiError('1105 领取', r)
        c.lastError = `1105 领取：${coinErrText(r)}`
        const waitNext = now + 3 * 60 * 1000
        if (early) {
          c.next1105At = waitNext
          if (waitNext > dayEndMs) c.skip1105 = true
        } else {
          c.nextAt = waitNext
        }
        return 'paused'
      }
      c.lastError = ''
      c.info1105 = null
      const coins = readAwardCoins(r)
      if (coins > 0) {
        c.awards += coins
        addEarned(c, AG_TASK_1105, coins)
      }
      c.rounds1105 = (Number(meta.done) || 0) + 1
      // 提前阶段隔开 15 分钟，让下一跳留给日常任务；收尾阶段仍按 Worker 最小 8 分钟间隔推进。
      const doneAt = now + (early ? AG_EARLY_1105_GAP_MS : 90 * 1000)
      c.next1105At = doneAt
      const code = r && r.data && r.data.double_code
      if (code) {
        c.double = { tid: AG_TASK_1105, show: sc, code: String(code), round: 0, fails: 0 }
        await pace(delayDoubleMs)
        while (c.double && left() > 0) {
          const dr = await doubleOnce(true)
          if (dr === 'pause') return 'paused'
        }
        if (c.double) return 'paused'
        c.next1105At = doneAt
        return 'ran'
      }
      if (!early) c.nextAt = doneAt
      return 'ran'
    }

    /* 1.5 1105 优先：签到完成后先推进 1105，冷却期间再跑日常/福利/翻牌
     * 旧顺序把 1105 放在最后，50 人竞争轮次时等轮到就只剩很少轮次。
     * 注意：不能沿用 wait > AG_WAIT_1105_MAX 就直接结束的旧判断，
     * 提前阶段只记录 next1105At；只有跨出当天或达到上限才跳过 1105。 */
    if (c.phase === 'daily' || c.phase === 'welfare_scan' || c.phase === 'welfare_claim' || c.phase === 'flip') {
      const has1105Double = c.double && c.double.tid === AG_TASK_1105
      const otherDouble = c.double && c.double.tid !== AG_TASK_1105
      // 本轮 1105 刚提交完时 rounds1105 已 +1，可能刚好达标，但翻倍链必须继续续完
      const capDone = !has1105Double
        && (c.skip1105 || (Number(c.rounds1105) || 0) >= (Number(c.max1105) || AG_MAX_1105))
      if (!otherDouble && !capDone) {
        const dueAt = Number(c.next1105At) || 0
        const due = has1105Double || !dueAt || now >= dueAt
        if (due) {
          if (left() > 0) {
            const st = await step1105({ early: true })
            if (st === 'ran' || st === 'paused') return finish()
          }
        } else if (dueAt > dayEndMs) {
          c.skip1105 = true
        }
      }
    }

    /* 2. 日常 + 视频/广告全量任务（满链翻倍） */
    if (c.phase === 'daily') {
      if (!c.tasksBuilt) {
        if (left() <= 0) return finish()
        const inf = await req(callInfos)
        ensureOk(inf, '读取任务列表')
        const tasks = Array.isArray(inf && inf.data && inf.data.tasks) ? inf.data.tasks : []
        const queue = []
        for (const t of tasks) {
          const pr = (t && t.profile) || {}
          const stt = (t && t.state) || {}
          const tid = Number(pr.taskid)
          if (!Number.isFinite(tid) || AG_SKIP_TASKS.has(tid) || tid === AG_TASK_1105) continue
          if (pr.open === 0 || pr.open === false) continue
          const done = Number(stt.done_count) || 0
          const cap = Number(stt.max_done_count || pr.max_done_count) || 0
          if (cap && done >= cap) continue
          if (tid === 1107) {
            const ch = Number((stt.lottery && stt.lottery.chances) || 0)
            if (!(ch > 0)) continue
          }
          const rest = cap ? Math.max(0, cap - done) : 1
          const limit = Number(AG_TASK_CAPS[tid]) || rest
          const rounds = Math.min(rest, limit)
          if (rounds <= 0) continue
          const show = Number(AG_SHOW_COINS[tid] || pr.show_coins || pr.award_coins || 0) || 0
          queue.push({ tid, name: String(pr.name || ''), show, left: rounds, fails: 0 })
        }
        // 高展示收益任务优先；不删除任何任务，只调整顺序，保证功能完整
        queue.sort((a, b) => (Number(b.show) || 0) - (Number(a.show) || 0))
        c.taskQueue = queue
        c.taskIdx = 0
        c.tasksBuilt = true
      }

      while (true) {
        while (c.taskIdx < c.taskQueue.length && !((Number(c.taskQueue[c.taskIdx].left) || 0) > 0)) c.taskIdx += 1
        if (c.taskIdx >= c.taskQueue.length) {
          c.double = null
          c.phase = 'welfare_scan'
          c.lastError = ''
          return finish()
        }
        if (left() <= 0) return finish()
        const item = c.taskQueue[c.taskIdx]

        if (c.double) {
          const r = await doubleOnce(false)
          if (r === 'pause') return finish()
          continue
        }

        const tid = item.tid
        let show = Number(item.show) || 0
        if (tid === 2006 && !c.listen) {
          // 逐首记录已上报位置，预算很小时也能跨 tick 续上，不会每次从第一首重来
          while ((Number(c.listenIdx) || 0) < LISTEN_SONGS.length) {
            if (left() <= 0) return finish()
            const sid = LISTEN_SONGS[Number(c.listenIdx) || 0]
            try {
              await req((x) => callListenReport(x, sid))
            } catch {
              // 上报失败不影响后续任务
            }
            c.listenIdx = (Number(c.listenIdx) || 0) + 1
          }
          c.listen = true
          if (left() <= 0) return finish()
        }

        const r = await req((x) => callTaskSubmit(x, tid, show))
        if (!coinOk(r)) {
          if (isRiskResp(r) || isAuthInvalidResp(r)) throw apiError(`任务 ${tid}`, r)
          const code = Number(r && (r.error_code ?? r.errcode)) || 0
          const errMsg = coinErrText(r)
          // 服务端明确返回当日上限/已领完：直接视为该任务做满，不再反复重试占跳、也不在界面留红字错误。
          if ([50003, 50053, 50048, 50054, 11005].includes(code) || /到达领取上限|已达.*上限|领取上限|次数已用完|已领完/.test(errMsg)) {
            item.left = 0
            c.lastError = ''
            await pace(delayRoundMs)
            continue
          }
          item.fails = (Number(item.fails) || 0) + 1
          c.lastError = `任务 ${tid}：${errMsg}`
          if (item.fails >= 3) {
            item.left = 0
            item.failed = true
            await pace(delayRoundMs)
            continue
          }
          c.nextAt = now + 60 * 1000
          return finish()
        }
        c.lastError = ''
        const coins = readAwardCoins(r)
        if (coins > 0) {
          c.awards += coins
          addEarned(c, tid, coins)
        }
        const code = r && r.data && r.data.double_code
        if (coins <= 0) {
          item.left = 0
          await pace(delayRoundMs)
          continue
        }
        if (code) {
          c.double = { tid, show, code: String(code), round: 0, fails: 0 }
          await pace(delayDoubleMs)
          continue
        }
        item.left = Math.max(0, (Number(item.left) || 0) - 1)
        await pace(delayRoundMs)
      }
    }

    /* 3. 福利中心扫描 */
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
      // 听歌上报（2006 判定通道），参考脚本在领任务前先报
      if (!c.listen) {
        while ((Number(c.listenIdx) || 0) < LISTEN_SONGS.length) {
          if (left() <= 0) return finish()
          const sid = LISTEN_SONGS[Number(c.listenIdx) || 0]
          try {
            await req((x) => callListenReport(x, sid))
          } catch {
            // 忽略
          }
          c.listenIdx = (Number(c.listenIdx) || 0) + 1
        }
        c.listen = true
        if (left() <= 0) return finish()
      }
      const queue = [{ t: 'task_report' }, { t: 'account_stat' }]
      for (const box of c.welfareIds.box_id.slice(0, 10)) queue.push({ t: 'box', id: box })
      for (const bsid of c.welfareIds.bsid.slice(0, 10)) queue.push({ t: 'lottery', id: bsid })
      queue.push({ t: 'rank' })
      c.welfareQueue = queue
      c.phase = 'welfare_claim'
      return finish()
    }

    /* 4. 福利中心领取 */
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

    /* 6. 任务 1105 收尾阶段：提前阶段没跑完时继续推进 */
    if (c.phase === '1105') {
      if (c.skip1105 || (Number(c.rounds1105) || 0) >= (Number(c.max1105) || AG_MAX_1105)) {
        c.skip1105 = true
        c.info1105 = null
        c.phase = 'done'
        // 不直接 return：同一次调用继续走收尾读余额，避免出现 0 请求的空转 tick
      } else {
        const pending1105Double = c.double && c.double.tid === AG_TASK_1105
        const dueAt = Number(c.next1105At) || 0
        if (!pending1105Double && dueAt > now) {
          if (dueAt > dayEndMs) {
            c.skip1105 = true
            c.info1105 = null
            c.phase = 'done'
          } else {
            c.nextAt = dueAt
            return finish()
          }
        } else {
          await step1105({ early: false })
          return finish()
        }
      }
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