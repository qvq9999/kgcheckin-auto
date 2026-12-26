// 回归测试：Node 内置 test runner（cd web && node --test test/），不引入新依赖。
// 覆盖 2026-12-20 复审修复的关键点：状态谓词、风控、账号锁、响应可见范围、损坏保护等。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import worker, { __test } from '../src/index.js'
import { md5 } from '../src/md5.js'
import { pickAvatar, getMyUserInfo } from '../src/kugou.js'

class MemKV {
  constructor(init = {}) {
    this.map = new Map(Object.entries(init))
    this.puts = 0
    this.gets = 0
    this.deletes = 0
  }
  async get(k) { this.gets++; return this.map.has(k) ? this.map.get(k) : null }
  async put(k, v) { this.puts++; this.map.set(k, String(v)) }
  async delete(k) { this.deletes++; this.map.delete(k) }
}

function makeEnv() {
  return {
    STATE: new MemKV(),
    ADMIN_TOKEN: 'local-test-admin-token-0001',
    SYNC_TOKEN: 'local-test-sync-token-0001',
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
  }
}

function seedSession(kv, id, userids) {
  kv.map.set(`gsess:${id}`, JSON.stringify({
    userids,
    nicks: {},
    profiles: {},
    last: userids[0] || '',
    createdAt: Date.now(),
    exp: Date.now() + 30 * 86400 * 1000,
  }))
}

function makeReq(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = new Headers(headers)
  if (cookie) h.set('Cookie', `kg_sess=${cookie}`)
  if (body !== undefined) h.set('Content-Type', 'application/json')
  return new Request('https://example.test' + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function account(userid, today, extra = {}) {
  return {
    userid,
    nickname: 'nick-' + userid,
    addedAt: '2026-01-01T00:00:00.000Z',
    checkin: __test.emptyCheckin(today),
    ...extra,
  }
}

function seedAccounts(env, accounts) {
  env.STATE.map.set('accounts', JSON.stringify({ accounts, updatedAt: null, source: null }))
}

function readAccounts(env) {
  return JSON.parse(env.STATE.map.get('accounts')).accounts
}

test('md5 标准向量', () => {
  const cases = ['', 'a', 'abc', 'message digest', 'abcdefghijklmnopqrstuvwxyz',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
    '12345678901234567890123456789012345678901234567890123456789012345678901234567890', '中文测试']
  for (const s of cases) {
    assert.equal(md5(s), crypto.createHash('md5').update(s, 'utf8').digest('hex'))
  }
})

test('pickAvatar: 只接受酷狗图床域名（https）', () => {
  assert.equal(pickAvatar({ pic: 'https://c1.kgimg.com/abc.jpg' }), 'https://c1.kgimg.com/abc.jpg')
  assert.equal(pickAvatar({ pic: 'http://c1.kgimg.com/abc.jpg' }), 'https://c1.kgimg.com/abc.jpg')
  assert.equal(pickAvatar({ pic: 'https://evil.example.com/x.jpg' }), '')
  assert.equal(pickAvatar({ pic: 'abc.jpg' }), 'https://c1.kgimg.com/v2/kugouicon/abc.jpg')
  assert.equal(pickAvatar({ pic: 'https://kgimg.com.evil.com/x.jpg' }), '')
})

test('getMyUserInfo: https 失败时不回退明文 http', async () => {
  const realFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (u) => { urls.push(String(u)); throw new Error('net down') }
  try {
    await assert.rejects(() => getMyUserInfo({ token: 'tok', userid: '1' }))
    assert.equal(urls.length, 1)
    assert.ok(urls[0].startsWith('https://'))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('isPending: done / 风控冷却 / 到点 的判断', () => {
  const today = __test.cnDate()
  assert.equal(__test.isPending({ userid: 'u1' }, today, 0, Date.now()), true)
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: true } }, today, 0), false)
  const future = Date.now() + 3600000
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: false, risk: true, nextRetryAt: future } }, today, 0), false)
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: false, risk: true, nextRetryAt: Date.now() - 1 } }, today, 0), true)
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59' }, today, 0), false)
  // 今天已经领到过部分次数（手动或之前自动领过）→ 视为进行中，继续自动补满，不受随机时段限制
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59', checkin: { date: today, done: false, claims: 2 } }, today, 0), true)
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59', checkin: { date: today, done: false, claims: 0 } }, today, 0), false)
})

test('publicStats: 只领了部分广告次数不算已完成', () => {
  const today = __test.cnDate()
  const s = __test.publicStats({
    accounts: [
      { userid: 'a', ok: true, lastCheckin: today, checkin: { date: today, claims: 8, adTotal: 8, quota: true, done: true } },
      { userid: 'b', ok: true, lastCheckin: today, checkin: { date: today, claims: 2, adTotal: 8, quota: false, done: false } },
      { userid: 'c', ok: true, lastCheckin: today, checkin: { date: today, claims: 1, adTotal: 8, quota: false, done: false, risk: true } },
      { userid: 'd', ok: true, lastCheckin: today, checkin: { date: today, claims: 0, adTotal: 8, quota: true, done: true } },
      { userid: 'e', ok: false, error: '风控/需验证（51002）', checkin: { date: today, claims: 0, adTotal: 8, done: false } },
    ],
  })
  assert.equal(s.total, 5)
  assert.equal(s.done, 2)
  assert.equal(s.wait, 1)
  assert.equal(s.err, 2)
})

test('scheduled: 只有风控冷却中的账号时不写任何 KV（不拿锁）', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.risk = true
  acc.checkin.nextRetryAt = Date.now() + 3600000
  seedAccounts(env, [acc])
  env.STATE.map.set('cron:beat', JSON.stringify({ at: Date.now(), work: null }))

  let pending = null
  worker.scheduled({}, env, { waitUntil: (p) => { pending = p } })
  assert.ok(pending)
  await pending

  assert.equal(env.STATE.map.has('cron:lock'), false)
  assert.equal(env.STATE.puts, 0)
})

test('/api/schedule: 普通扫码用户只能拿回自己那一行（不泄漏全站账号）', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  seedAccounts(env, [account('u1', today), account('u2', today)])
  seedSession(env.STATE, 's1', ['u1'])

  const res = await worker.fetch(makeReq('/api/schedule', {
    method: 'POST', cookie: 's1', body: { userid: 'u1', mode: 'default' },
  }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.accounts.map((a) => a.userid), ['u1'])
  assert.ok(!JSON.stringify(body).includes('nick-u2'))
})

test('/api/accounts: 今天有失败账号时 latestRun.conclusion 为 failed', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.lastCheckin = today
  acc.ok = false
  acc.error = 'x'
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  const res = await worker.fetch(makeReq('/api/accounts', { cookie: 's1' }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.latestRun.conclusion, 'failed')
})

test('readState 损坏时返回 500 且带明确错误，而不是空列表', async () => {
  const env = makeEnv()
  env.STATE.map.set('accounts', '{broken json')
  const res = await worker.fetch(makeReq('/api/session'), env)
  assert.equal(res.status, 500)
  const body = await res.json()
  assert.match(String(body.error), /账号数据解析失败/)
})

test('signinStep: 广告领取返回 51002 也进入风控状态（不按普通失败收尾）', async () => {
  const env = makeEnv()
  const realNow = Date.now
  const fixed = Date.parse('2026-12-19T12:00:00+08:00') // 周六，避开周日 token 刷新分支
  Date.now = () => fixed
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    calls++
    const u = String(url)
    if (u.includes('listen_song')) return new Response(JSON.stringify({ status: 1, data: {} }), { status: 200 })
    if (u.includes('play_report')) return new Response(JSON.stringify({ status: 0, error_code: 51002, error_msg: 'risk' }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    const tokenEnc = await __test.sealToken(env, 'tok-1')
    const acc = { userid: 'u1', tokenEnc, checkin: __test.emptyCheckin('2026-12-19') }
    const r = await __test.signinStep(env, acc, { maxClaims: 1 })
    assert.equal(r.checkin.risk, true)
    assert.equal(r.checkin.done, false)
    assert.equal(r.checkin.listen, 1)
    assert.ok(r.checkin.nextRetryAt > fixed)
    assert.equal(r.patch.error, '风控/需验证（51002）')
    assert.equal(calls, 2)
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

test('/api/resign: 用 lastManualAt 防连点，lastAt 不再误伤；30 秒内第二次 429', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.lastAt = Date.now() // Cron 刚刚刷过 lastAt，但用户没点过
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  let res = await worker.fetch(makeReq('/api/resign', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
  assert.equal(res.status, 200)
  let body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.ticked, 1)

  res = await worker.fetch(makeReq('/api/resign', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
  assert.equal(res.status, 429)
  body = await res.json()
  assert.match(String(body.error), /刚刚才尝试过/)
})

test('/api/resign: 风控冷却期内非管理员直接 429，不打上游', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.risk = true
  acc.checkin.nextRetryAt = Date.now() + 30 * 60000
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  const res = await worker.fetch(makeReq('/api/resign', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.match(String(body.error), /风控冷却中/)
})

test('mutateAccounts: 并发写不丢更新（账号锁生效）', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  seedAccounts(env, [account('u1', today), account('u2', today)])

  await Promise.all([
    __test.mutateAccounts(env, (s) => ({
      ...s,
      accounts: s.accounts.map((a) => (a.userid === 'u1' ? { ...a, checkinAt: '01:00' } : a)),
    })),
    __test.mutateAccounts(env, (s) => ({
      ...s,
      accounts: s.accounts.map((a) => (a.userid === 'u2' ? { ...a, checkinAt: '02:00' } : a)),
    })),
  ])

  const after = readAccounts(env)
  assert.equal(after.find((a) => a.userid === 'u1').checkinAt, '01:00')
  assert.equal(after.find((a) => a.userid === 'u2').checkinAt, '02:00')
})

test('timingSafeEqual 改成 async 后 /api/auth 与 /internal/sign 仍正常', async () => {
  const env = makeEnv()
  let res = await worker.fetch(makeReq('/api/auth', {
    method: 'POST', headers: { 'X-Auth': 'local-test-admin-token-0001' },
  }), env)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).role, 'admin')

  res = await worker.fetch(makeReq('/api/auth', { method: 'POST', headers: { 'X-Auth': 'wrong' } }), env)
  assert.equal(res.status, 401)

  // 正确 SYNC_TOKEN 通过鉴权（账号为空所以 404），错误 token 必须 403
  res = await worker.fetch(makeReq('/internal/sign', {
    method: 'POST', headers: { Authorization: 'Bearer local-test-sync-token-0001' }, body: {},
  }), env)
  assert.equal(res.status, 404)
  res = await worker.fetch(makeReq('/internal/sign', {
    method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: {},
  }), env)
  assert.equal(res.status, 403)
})

test('满员时已有账号仍可扫码重新登录，只有新账号会被 total_limit 拦截', async () => {
  const realFetch = globalThis.fetch
  let scanUserid = 'u1'
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('get_userinfo_qrcode')) {
      return new Response(JSON.stringify({
        status: 1,
        data: { status: 4, userid: scanUserid, token: 'tk-' + scanUserid, nickname: 'nick-' + scanUserid },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ status: 1, data: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const env = makeEnv()
    env.STATE.map.set('guestcfg', JSON.stringify({ dailyLimit: 3, acctLimit: 2, totalLimit: 1, updatedAt: null }))
    seedAccounts(env, [account('u1', __test.cnDate())])

    scanUserid = 'u1'
    let res = await worker.fetch(makeReq('/api/qr/status?key=k-existing'), env)
    let body = await res.json()
    assert.equal(res.status, 200, '已退出但仍在名单里的账号重新扫码应放行')
    assert.equal(body.ok, true)
    assert.equal(body.userid, 'u1')
    assert.equal(body.inList, true)

    scanUserid = 'u2'
    res = await worker.fetch(makeReq('/api/qr/status?key=k-new'), env)
    body = await res.json()
    assert.equal(res.status, 429)
    assert.equal(body.code, 'total_limit')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('登录页扫码入口不会按 totalFull 提前拦截（否则退出后满员无法重登回原账号）', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const m = html.match(/async function enterScan\(\)[\s\S]*?\n}/)
  assert.ok(m, '应存在 enterScan 函数')
  assert.equal(/totalFull|refreshCapacity|showLimitDialog/.test(m[0]), false, 'enterScan 不能在前端提前拦截满员')
})

test('登录页展示当前人数上限，并说明满员不影响已登录过的账号', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.match(html, /id="gateCap"/)
  assert.match(html, /function renderGateCapacity\(\)/)
  assert.match(html, /当前人数上限 \$\{limit\} 人/)
  assert.match(html, /已登录过的账号退出后仍可重新扫码登录/)
  assert.match(html, /新用户暂时无法加入/)
})
