// 酷狗概念版「每日领取 VIP」的服务端实现（Cloudflare Workers 版）。
//
// 对齐 Actions 里那套流程（main.js + api/module/*）：
//   1. 周日先用 token 换一次新 token（login_by_token）——失败不影响当天领取；
//   2. 听歌领取：POST /youth/v2/report/listen_song（每天一次，重复调用回 130012「今日已领取」）；
//   3. 看广告领取：POST /youth/v1/ad/play_report，每天最多 8 次，
//      原实现每次之间 sleep 30 秒，这里改成由 Cron 每隔几分钟跑一次（每次最多领 n 次）；
//   4. 查 VIP 到期：GET kugouvip.kugou.com/v1/get_union_vip?busi_type=concept。
//
// 签名与 api/util/request.js 的 createRequest() 完全一致：
//   md5(secret + 排序后的 key=value 串 + body + secret)，secret 用主站那串
//   （Actions 侧启动的 api 服务没有 --platform=lite，所以是主站 appid 1005 / clientver 20489）。
import { md5 } from './md5.js'
import { rsaEncryptNoPadding, getMyUserInfo } from './kugou.js'

export const APPID = 1005
export const CLIENTVER = 20489
const SECRET = 'OIlwieks28dk2k092lksi2UIkp'
const UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'

const DFID = '-'
const MID = md5(DFID) + md5(DFID).slice(0, 7)
const UUID = md5(DFID + MID)

const GATEWAY = 'https://gateway.kugou.com'

/* ---------------- 小工具 ---------------- */

const enc = new TextEncoder()

function bytesToHex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

function bytesToB64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

function randomString(len = 16) {
  const chars = '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  // 拒绝采样，避免 256 % 36 的模偏差
  const limit = Math.floor(256 / chars.length) * chars.length // 252
  let out = ''
  while (out.length < len) {
    const rnd = crypto.getRandomValues(new Uint8Array(len - out.length))
    for (let i = 0; i < rnd.length && out.length < len; i++) {
      if (rnd[i] < limit) out += chars[rnd[i] % chars.length]
    }
  }
  return out
}

/** AES-256-CBC（key / iv 都按 utf8 字符串取字节），返回 hex —— 对齐 node 的 createCipheriv */
async function aesCbcEncryptHex(text, keyStr, ivStr) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), 'AES-CBC', false, ['encrypt'])
  const buf = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: enc.encode(ivStr) }, key, enc.encode(text))
  return bytesToHex(new Uint8Array(buf))
}

async function aesCbcDecryptHex(hex, keyStr, ivStr) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), 'AES-CBC', false, ['decrypt'])
  const buf = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: enc.encode(ivStr) },
    key,
    hexToBytes(hex)
  )
  const text = new TextDecoder().decode(buf)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** 对齐 signatureAndroidParams() */
export function androidSignature(params, body = '') {
  const paramsString = Object.keys(params)
    .sort()
    .map((key) => `${key}=${typeof params[key] === 'object' ? JSON.stringify(params[key]) : params[key]}`)
    .join('')
  return md5(`${SECRET}${paramsString}${body}${SECRET}`)
}

/**
 * 一次酷狗网关请求（参数走 query，body 走 JSON，签名带上 body）。
 * @param {{path:string, method?:string, params?:object, data?:object, headers?:object,
 *          cookie?:{token:string,userid:string|number}, baseURL?:string, timeoutMs?:number}} opts
 */
export async function kugouRequest(opts) {
  const { path, method = 'GET', params: extra = {}, data, headers = {}, cookie = {}, baseURL = GATEWAY } = opts
  const clienttime = Math.floor(Date.now() / 1000)
  const params = {
    dfid: DFID,
    mid: MID,
    uuid: UUID,
    appid: APPID,
    clientver: CLIENTVER,
    userid: cookie.userid ? Number(cookie.userid) : 0,
    clienttime,
    ...extra,
  }
  if (cookie.token) params.token = cookie.token

  const body = data === undefined ? '' : JSON.stringify(data)
  params.signature = androidSignature(params, body)

  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) qs.set(k, String(v))

  const init = {
    method,
    headers: {
      'User-Agent': UA,
      dfid: DFID,
      clienttime: String(clienttime),
      mid: MID,
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      ...(cookie.token ? { Cookie: `token=${cookie.token}; userid=${cookie.userid || 0}` } : {}),
      ...headers,
    },
    body: body || undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 8000),
  }

  const resp = await fetch(`${baseURL}${path}?${qs.toString()}`, init)
  const text = await resp.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`酷狗接口返回非 JSON（HTTP ${resp.status}）：${text.slice(0, 120)}`)
  }
}

/* ---------------- 具体步骤 ---------------- */

/**
 * 刷新 token（周日跑一次；失败就当没有，老 token 继续用）。
 * 对齐 api/module/login_token.js。
 */
export async function refreshLoginToken({ token, userid }) {
  const KEY = '90b8382a1bb4ccdcf063102053fd75b8'
  const IV = 'f063102053fd75b8'
  const clienttime = Math.floor(Date.now() / 1000)
  const clienttimeMs = Date.now()

  const p3 = await aesCbcEncryptHex(JSON.stringify({ clienttime, token }), KEY, IV)

  // 随机 key → md5 派生 32 位明文 k / 后 16 位当 iv，与 node 版 cryptoAesEncrypt 一致
  const tempKey = randomString(16).toLowerCase()
  const k = md5(tempKey).slice(0, 32)
  const iv = k.slice(k.length - 16)
  const paramsStr = await aesCbcEncryptHex('{}', k, iv)
  const pk = rsaEncryptNoPadding(JSON.stringify({ clienttime_ms: clienttimeMs, key: tempKey })).toLowerCase()

  const res = await kugouRequest({
    baseURL: 'https://login.user.kugou.com',
    path: '/v5/login_by_token',
    method: 'POST',
    cookie: { token, userid },
    headers: { 'x-router': 'login.user.kugou.com' },
    data: {
      dfid: DFID,
      p3,
      plat: 1,
      t1: 0,
      t2: 0,
      t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
      pk,
      params: paramsStr,
      userid: Number(userid),
      clienttime_ms: clienttimeMs,
    },
  })

  if (Number(res?.status) !== 1) {
    return { ok: false, error: `status=${res?.status} error_code=${res?.error_code ?? '-'}` }
  }
  const data = res.data || {}
  let next = data.token || ''
  if (!next && data.secu_params) {
    const kb = md5(tempKey).slice(0, 32)
    const ivb = kb.slice(kb.length - 16)
    const plain = await aesCbcDecryptHex(data.secu_params, kb, ivb)
    next = typeof plain === 'object' ? plain.token || '' : String(plain || '')
  }
  if (!next) return { ok: false, error: '接口没返回新 token' }
  return { ok: true, token: String(next) }
}

/** 听歌领取（每天一次）：status=1 成功；error_code=130012 表示今天早已领过 */
export async function listenSong({ token, userid }) {
  return kugouRequest({
    path: '/youth/v2/report/listen_song',
    method: 'POST',
    cookie: { token, userid },
    params: { clientver: 10566 },
    data: { mixsongid: 666075191 },
    headers: {
      'User-Agent': 'Android13-1070-10566-201-0-ReportPlaySongToServerProtocol-wifi',
      'Content-Type': 'application/json; charset=utf-8',
    },
  })
}

/** 看广告领 VIP（每天最多 8 次）：status=1 成功；error_code=30002 表示今天次数用光 */
export async function claimVip({ token, userid }) {
  const now = Date.now()
  return kugouRequest({
    path: '/youth/v1/ad/play_report',
    method: 'POST',
    cookie: { token, userid },
    data: { ad_id: 12307537187, play_end: now, play_start: now - 30000 },
  })
}

/** VIP 到期时间：busi_vip[0].vip_end_time */
export async function vipDetail({ token, userid }) {
  const res = await kugouRequest({
    baseURL: 'https://kugouvip.kugou.com',
    path: '/v1/get_union_vip',
    method: 'GET',
    cookie: { token, userid },
    params: { busi_type: 'concept' },
  })
  const list = res?.data?.busi_vip
  if (Number(res?.status) === 1 && Array.isArray(list) && list.length) {
    return { ok: true, vipExpiry: String(list[0].vip_end_time || '') }
  }
  return { ok: false, error: `status=${res?.status} error_code=${res?.error_code ?? '-'}` }
}

/** 凭证是否还有效（顺便取昵称）：走已经验证过的 get_my_userinfo */
export async function checkAccount({ token, userid }) {
  try {
    const res = await getMyUserInfo({ token, userid })
    if (Number(res?.status) !== 1 || !res?.data) {
      // parsed 只表示拿到了酷狗的结构化响应；authInvalid 才表示"这个凭证确实无效"。
      // 只有响应里明确出现凭证失效/账号不存在之类的信息才判无效，
      // 临时错误、参数错误（如 20010）、限流等不能据此把账号标成「需重新扫码」。
      const msg = `${res?.error_msg || ''} ${res?.msg || ''} ${res?.message || ''} ${res?.error || ''}`
      const authInvalid = /token\s*过期|token\s*失效|登录(凭证)?已?失效|凭证已失效|invalid\s*token|账号不存在|重新登录/i.test(msg)
      return {
        ok: false,
        parsed: true,
        authInvalid,
        error: `status=${res?.status} error_code=${res?.error_code ?? '-'}`,
      }
    }
    return { ok: true, parsed: true, authInvalid: false, nickname: res.data.nickname || '' }
  } catch (e) {
    return { ok: false, parsed: false, error: (e && e.message) || String(e) }
  }
}
