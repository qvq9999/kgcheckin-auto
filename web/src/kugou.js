// 酷狗 web 登录接口客户端（Worker 版）。
// 签名规则对齐 api/util/helper.js 的 signatureWebParams()：
//   md5(secret + 排序后的 key=value 串 + secret)
// 参数集合对齐 api/util/request.js 的 createRequest() 默认参数。
import { md5 } from './md5.js'

const APPID = 1005
const SRCAPPID = 2919
const CLIENTVER = 20489
const WEB_SECRET = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
const UA = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi'
const BASE = 'https://login-user.kugou.com'

// 设备标识：原实现 dfid 固定为 '-'，mid/uuid 由其派生，因此每次都一样。
const DFID = '-'
const MID = md5(DFID) + md5(DFID).slice(0, 7)
const UUID = md5(DFID + MID)

/**
 * @param {string} path
 * @param {Record<string, string|number>} moduleParams
 */
async function request(path, moduleParams) {
  const clienttime = Math.floor(Date.now() / 1000)
  const params = {
    dfid: DFID,
    mid: MID,
    uuid: UUID,
    appid: APPID,
    clientver: CLIENTVER,
    userid: 0,
    clienttime,
    ...moduleParams,
  }

  const paramsString = Object.keys(params)
    .map((key) => `${key}=${params[key]}`)
    .sort()
    .join('')
  params.signature = md5(`${WEB_SECRET}${paramsString}${WEB_SECRET}`)

  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) qs.set(k, String(v))

  const resp = await fetch(`${BASE}${path}?${qs.toString()}`, {
    headers: {
      'User-Agent': UA,
      dfid: DFID,
      clienttime: String(clienttime),
      mid: MID,
    },
  })

  const text = await resp.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`酷狗接口返回非 JSON（HTTP ${resp.status}）：${text.slice(0, 200)}`)
  }
}

/**
 * 生成扫码登录 key
 * @returns {Promise<{key: string, url: string}>}
 */
export async function createQrKey() {
  const res = await request('/v2/qrcode', {
    // 与原实现一致：非 web 类型走 appid 1001
    appid: 1001,
    type: 1,
    plat: 4,
    qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${APPID}&`,
    srcappid: SRCAPPID,
  })

  const key = res?.data?.qrcode
  if (res?.status !== 1 || !key) {
    throw new Error(`获取二维码失败：status=${res?.status} msg=${res?.error_msg || res?.msg || '未知'}`)
  }
  return { key, url: `https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=${key}` }
}

/**
 * 查询扫码状态
 * 0 过期 / 1 待扫描 / 2 已扫描待确认 / 4 成功（含 userid、token）
 * @param {string} key
 */
export async function checkQrKey(key) {
  const res = await request('/v2/get_userinfo_qrcode', {
    plat: 4,
    appid: APPID,
    srcappid: SRCAPPID,
    qrcode: key,
  })

  if (!res || typeof res !== 'object' || Number(res.status) !== 1) {
    throw new Error(`查询扫码状态失败：status=${res?.status} msg=${res?.error_msg || res?.msg || '未知'}`)
  }
  const data = res?.data || {}
  const { token, ...raw } = data
  const status = data.status
  return {
    // 0 过期 / 1 待扫描 / 2 已扫描待确认 / 4 成功；其它值按未知处理（前端会继续轮询而不是误判过期）
    status: Number.isInteger(Number(status)) ? Number(status) : -1,
    rawStatus: status,
    userid: data.userid,
    token,
    nickname: data.nickname,
    // 原始返回（已剥掉 token）：扫码成功时可能带头像等额外字段
    raw,
  }
}

/* =====================================================================
 * 资料类接口：头像 / 听歌等级 / 听歌时长
 * 实现对齐 KuGouMusicApi（MakcRe/KuGouMusicApi）：
 *   - module/user_info.js        → relation.user.kugou.com/v1/get_my_userinfo
 *   - module/user_grade_info.js  → userinfo.user.kugou.com/v2/get_grade_info（lite v2 协议）
 * 两者都需要 RSA/ECB/NOPADDING 加密的 p 字段，签名算法与 api/util/helper.js 一致。
 * ===================================================================== */

const ANDROID_SECRET = 'OIlwieks28dk2k092lksi2UIkp'
const RSA_KEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB'
// 概念版（lite）公钥，get_grade_info 用
const RSA_LITE_KEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB'

const LITE_APPID = '3116'
const LITE_APPKEY = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'
const LITE_CLIENTVER = '10597'

const keyCache = new Map()

/* ---------- 头像字段解析（资料接口 / 扫码返回共用） ---------- */

const AVATAR_KEYS = ['pic', 'photo', 'headimg', 'head_img', 'avatar', 'avatar_url', 'logo', 'user_pic']

/** 只认酷狗自己的图床域名；上游数据被污染时不能把任意 https 地址当头像 */
const AVATAR_HOST_RE = /(^|\.)(kgimg\.com|kugou\.com)$/i

/**
 * 从资料对象里取头像地址：可能是完整 URL，也可能只是图床文件名。
 * @param {object} obj
 * @returns {string} https 头像地址；没有/非法时返回空串
 */
export function pickAvatar(obj) {
  let raw = ''
  for (const k of AVATAR_KEYS) {
    const v = obj && obj[k]
    if (typeof v === 'string' && v.trim()) {
      raw = v.trim()
      break
    }
  }
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) {
    let u
    try {
      u = new URL(raw.startsWith('//') ? `https:${raw}` : raw.replace(/^http:\/\//i, 'https://'))
    } catch {
      return ''
    }
    if (u.protocol !== 'https:') return ''
    if (!AVATAR_HOST_RE.test(u.hostname)) return ''
    return u.toString()
  }
  if (/[\s/]/.test(raw)) return ''
  return 'https://c1.kgimg.com/v2/kugouicon/' + raw
}

function b64ToBytes(b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToHex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

/** 极简 DER 读取：返回 {tag, start, end}，start/end 是内容区间 */
function readTlv(buf, pos) {
  const tag = buf[pos]
  let len = buf[pos + 1]
  let head = 2
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + 2 + i]
    head = 2 + n
  }
  return { tag, start: pos + head, end: pos + head + len }
}

/** 从 SubjectPublicKeyInfo 里取出模数 n 和指数 e */
function loadPublicKey(b64) {
  if (keyCache.has(b64)) return keyCache.get(b64)
  const der = b64ToBytes(b64)
  const outer = readTlv(der, 0) // SEQUENCE
  const alg = readTlv(der, outer.start) // AlgorithmIdentifier
  const bit = readTlv(der, alg.end) // BIT STRING
  const inner = readTlv(der, bit.start + 1) // SEQUENCE { INTEGER n, INTEGER e }
  const nTlv = readTlv(der, inner.start)
  const eTlv = readTlv(der, nTlv.end)
  const toBig = (start, end) => BigInt('0x' + bytesToHex(der.subarray(start, end)))
  const key = { n: toBig(nTlv.start, nTlv.end), e: toBig(eTlv.start, eTlv.end) }
  keyCache.set(b64, key)
  return key
}

function modPow(base, exp, mod) {
  let result = 1n
  let b = base % mod
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod
    b = (b * b) % mod
    e >>= 1n
  }
  return result
}

/**
 * 与 api/util/crypto.js 的 cryptoRSAEncrypt 完全一致：
 * 明文补零到 128 字节后做 RSA NO_PADDING 加密，输出大写 hex（256 位）。
 * Workers 的 WebCrypto 不支持 RSA NO_PADDING，所以用 BigInt 直接算。
 */
export function rsaEncryptNoPadding(text, keyB64 = RSA_KEY) {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length > 128) throw new Error('待加密内容超过 128 字节')
  const buf = new Uint8Array(128)
  buf.set(bytes)
  const { n, e } = loadPublicKey(keyB64)
  const m = BigInt('0x' + bytesToHex(buf))
  if (m >= n) throw new Error('明文超出模数范围')
  return modPow(m, e, n).toString(16).padStart(256, '0').toUpperCase()
}

/** 对齐 signatureAndroidParams() */
export function androidSignature(params, body = '') {
  const paramsString = Object.keys(params)
    .sort()
    .map((key) => `${key}=${typeof params[key] === 'object' ? JSON.stringify(params[key]) : params[key]}`)
    .join('')
  return md5(`${ANDROID_SECRET}${paramsString}${body}${ANDROID_SECRET}`)
}

/** 对齐 signParamsKey() */
function signParamsKey(clienttime, appid = APPID, clientver = CLIENTVER) {
  return md5(`${appid}${ANDROID_SECRET}${clientver}${clienttime}`)
}

/**
 * 带超时的 JSON 请求。
 * 凭证在 query / Cookie 里，只走 https；失败直接报错，不再回退到明文 http。
 */
async function fetchJson(url, init, timeoutMs = 4000) {
  const resp = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await resp.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`酷狗接口返回非 JSON（HTTP ${resp.status}）：${text.slice(0, 120)}`)
  }
}

/**
 * 获取我的详细信息（头像、昵称、性别、签名、地区、关注/粉丝等）。
 * @param {{token:string, userid:string|number}} cred
 */
export async function getMyUserInfo({ token, userid }) {
  const clienttimeMs = Date.now()
  const p = rsaEncryptNoPadding(JSON.stringify({ clienttime: clienttimeMs, token }), RSA_KEY)
  const body = JSON.stringify({
    p,
    appid: APPID,
    // mid 不能为空：实测留空时服务端直接回 error_code 20010「请求参数错误」
    mid: MID,
    clientver: CLIENTVER,
    source: 0,
    clienttime: clienttimeMs,
    uuid: '-',
    userid: Number(userid),
    key: signParamsKey(clienttimeMs),
  })
  const params = {
    dfid: DFID,
    mid: MID,
    uuid: UUID,
    appid: APPID,
    clientver: CLIENTVER,
    userid: Number(userid),
    clienttime: Math.floor(Date.now() / 1000),
    token,
  }
  params.signature = androidSignature(params, body)

  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) qs.set(k, String(v))

  return fetchJson(`https://relation.user.kugou.com/v1/get_my_userinfo?${qs.toString()}`, {
    method: 'POST',
    body,
    headers: {
      'User-Agent': UA,
      dfid: DFID,
      clienttime: String(params.clienttime),
      mid: MID,
      'Content-Type': 'application/json',
      Cookie: `token=${token}; userid=${userid}`,
    },
  })
}

/**
 * 听歌等级与累计听歌时长（lite v2 协议）。
 * 返回示例：{status:1, data:{d_sec, duration, p_grade, p_current_point, p_grade_point, p_next_grade, p_next_grade_point, servertime}}
 * @param {{token:string, userid:string|number}} cred
 */
export async function getGradeInfo({ token, userid }) {
  const clienttime = Math.floor(Date.now() / 1000)
  const key = md5(`${LITE_APPID}${LITE_APPKEY}${LITE_CLIENTVER}${clienttime}`)
  const p = rsaEncryptNoPadding(JSON.stringify({ clienttime, userid: Number(userid) }), RSA_LITE_KEY)
  const body = JSON.stringify({
    // mid 同样不能为空（留空回 20010「请求参数错误」）
    mid: MID,
    type: 1,
    uuid: '-',
    userid: Number(userid),
    p,
    appid: LITE_APPID,
    clientver: LITE_CLIENTVER,
    clienttime,
    key,
  })

  return fetchJson(`https://userinfo.user.kugou.com/v2/get_grade_info?dfid=${DFID}`, {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'text/plain; charset=ISO-8859-1',
      'User-Agent': `Android15-1070-${LITE_CLIENTVER}-201-0-get_user_grade_info-wifi`,
      'KG-THash': Math.floor(Math.random() * 0xfffffff)
        .toString(16)
        .padStart(7, '0'),
      'KG-Rec': '1',
      'KG-RC': '1',
      Cookie: `token=${token}; userid=${userid}`,
    },
  })
}
