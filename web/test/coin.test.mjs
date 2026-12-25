// 金币任务（标准版）：签名与 Node crypto 对齐、状态机全流程、预算拆分、风险隔离。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { coinSign, coinTicket, deriveMid, deriveDfid, coinDue, coinStep, emptyCoinState } from '../src/coin.js'
import worker, { __test as workerTest } from '../src/index.js'

test('coinEnabledFor：默认关闭，账号开关或 COIN_USERIDS 白名单才生效', () => {
  assert.equal(workerTest.coinEnabledFor({}, { userid: '10001' }), false)
  assert.equal(workerTest.coinEnabledFor({}, { userid: '10001', coinEnabled: true }), true)
  assert.equal(workerTest.coinEnabledFor({ COIN_USERIDS: '10002, 10003' }, { userid: '10001', coinEnabled: true }), false)
  assert.equal(workerTest.coinEnabledFor({ COIN_USERIDS: '10002, 10003' }, { userid: '10003' }), true)
})

const md5Ref = (s) => crypto.createHash('md5').update(s).digest('hex')
const SALT = 'OIlwieks28dk2k092lksi2UIkp'

test('coinSign / coinTicket 与独立 MD5 实现一致', () => {
  const params = {
    appid: '1005',
    clientver: '20489',
    clienttime: '1700000000',
    mid: '1',
    uuid: '-',
    dfid: 'abc',
    userid: '123',
    token: 'tk',
  }
  assert.equal(coinSign(params, '{"a":1}'), '35b8f4a2db6f55fc8f15c485445d5d8e')
  assert.equal(coinSign(params), md5Ref(SALT + Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('') + SALT))
  assert.equal(coinTicket('123', 1105, 1700000500), '2e8753d9929393002cad49675d1372a0')
})

test('deriveMid / deriveDfid 与参考脚本算法一致（由 token 派生）', async () => {
  const mid = deriveMid('123456')
  assert.match(mid, /^\d{39}$/)
  assert.equal(mid, (BigInt('0x' + md5Ref('kg-mid:123456')) % (10n ** 39n)).toString().padStart(39, '0'))
  assert.equal(mid, deriveMid('123456'))
  assert.notEqual(mid, deriveMid('123457'))
  const dfid = await deriveDfid('123456')
  const h = crypto.createHash('sha256').update('kg-dfid:123456').digest('hex')
  const pool = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const expect = Array.from({ length: 23 }, (_, i) => pool[parseInt(h.slice(i * 2, i * 2 + 2), 16) % pool.length]).join('')
  assert.match(dfid, /^[A-Za-z0-9]{23}$/)
  assert.equal(dfid, expect)
  assert.equal(dfid, await deriveDfid('123456'))
  assert.notEqual(dfid, await deriveDfid('123457'))
})

test('coinDue：新的一天到点，完成后不再跑，未到 nextAt / retryAt 不跑', () => {
  const now = 1700000000000
  const today = '2026-12-25'
  assert.equal(coinDue({ coin: null }, today, now), true)
  assert.equal(coinDue({ coin: { ...emptyCoinState(today), done: true } }, today, now), false)
  assert.equal(coinDue({ coin: { ...emptyCoinState(today), nextAt: now + 1000 } }, today, now), false)
  assert.equal(coinDue({ coin: { ...emptyCoinState(today), nextAt: now - 1 } }, today, now), true)
  assert.equal(coinDue({ coin: { ...emptyCoinState(today), retryAt: now + 1000 } }, today, now), false)
  assert.equal(coinDue({ coin: { ...emptyCoinState('2026-12-24'), done: true } }, today, now), true)
})

function makeMock(clock) {
  const state = {
    balance: 1000,
    signed: false,
    rounds1105: 0,
    next1105At: null,
    flipRound: 0,
    submits: [],
    bodies: [],
    paths: [],
    doubleUsed: false,
  }
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })

  async function fetchImpl(url, init = {}) {
    const u = new URL(url)
    const path = u.pathname
    const raw = init.body ? String(init.body) : ''
    state.paths.push(path)
    state.bodies.push(raw)

    // 独立校验签名：和 Node crypto 的 md5 对齐
    const sig = u.searchParams.get('signature')
    assert.ok(sig, '缺少 signature: ' + path)
    const params = {}
    for (const [k, v] of u.searchParams) if (k !== 'signature') params[k] = v
    const expect = md5Ref(SALT + Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('') + raw + SALT)
    assert.equal(sig, expect, '签名不一致: ' + path)
    assert.equal(params.appid, '1005')
    assert.equal(params.clientver, '20489')
    assert.equal(params.srcappid, undefined)
    assert.equal(params.clienttoken, undefined)
    assert.equal(params.dfid, '-')
    assert.equal(params.mid, md5Ref('-') + md5Ref('-').slice(0, 7))
    assert.equal(params.uuid, md5Ref('-' + params.mid))
    assert.equal(init.headers.dfid, '-')
    assert.equal(init.headers.mid, params.mid)
    assert.match(init.headers.Cookie || '', /dfid=-/)

    if (path === '/yutc/youth/v1/user/info') {
      return json({ status: 1, data: { account: { balance_coins: state.balance, total_coins: state.balance, cash: state.balance / 10000 } } })
    }
    if (path === '/yutc/youth/v1/task/sign_state') {
      return json({ status: 1, data: { list: [{ today: 1, state: state.signed ? 1 : 0, code: 'sgcode' }] } })
    }
    if (path === '/yutc/youth/v1/task/check_risk') {
      return json({ status: 1, data: {} })
    }
    if (path === '/yutc/youth/v1/task/signon') {
      assert.equal(init.method, 'POST')
      state.signed = true
      state.balance += 200
      return json({ status: 1, data: { awards: { coins: 200 } } })
    }
    if (path === '/yutc/youth/v1/system/infos') {
      const mk = (taskid, coins = 100) => ({
        profile: { taskid, name: 'task' + taskid, open: 1, show_coins: coins, award_coins: coins },
        state: { done_count: 0, max_done_count: 1 },
      })
      return json({
        status: 1,
        data: { ts: Math.floor(clock.now / 1000), tasks: [mk(2002), mk(2003), mk(2006), mk(2008), mk(1139), mk(9, 200), mk(45, 200), mk(2022, 100)] },
      })
    }
    if (path === '/yutc/youth/v1/task/info') {
      const srv = Math.floor(clock.now / 1000)
      if (state.rounds1105 === 0) {
        if (state.next1105At === null) state.next1105At = srv + 300
        return json({
          status: 1,
          data: {
            profile: { taskid: 1105, award_coins: 200 },
            state: { done_count: 0, max_done_count: 35, next_award_time: state.next1105At, server_time: srv, coins: 200 },
          },
        })
      }
      if (state.rounds1105 === 1) {
        return json({
          status: 1,
          data: {
            profile: { taskid: 1105, award_coins: 200 },
            state: { done_count: 1, max_done_count: 35, next_award_time: srv - 1, server_time: srv, coins: 200 },
          },
        })
      }
      // 模拟剩余轮次冷却超过 20 分钟上限：按当天结束处理（脚本同款逻辑）
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, award_coins: 200 },
          state: { done_count: 2, max_done_count: 35, next_award_time: srv + 5000, server_time: srv, coins: 200 },
        },
      })
    }
    if (path === '/yutc/youth/v1/task/submit') {
      assert.equal(init.method, 'POST')
      const b = JSON.parse(raw)
      state.submits.push(b.taskid)
      if ('double_code' in b || 'use_uni_award' in b || 'double_award_type' in b) state.doubleUsed = true
      let coins = Number(b.show_coins) || 0
      if (b.taskid === 1105) {
        coins = 200
        state.rounds1105 += 1
      }
      state.balance += coins
      // 故意返回 double_code：标准版必须忽略它，不能继续翻倍
      return json({ status: 1, data: { awards: { coins }, double_code: 'dc-ignored' } })
    }
    if (path === '/youth/v2/report/listen_song') {
      return json({ status: 1, data: {} })
    }
    if (path === '/youth/v1/invite/award_tips') {
      return json({ status: 1, data: { box_list: [{ box_id: 'box1' }] } })
    }
    if (path === '/youth/v5/user/get_account_stat') {
      return json({ status: 1, data: { signin_list: [{ receive_status: 0, period_id: 14 }] } })
    }
    if (path === '/concepts/v1/holiday_card/info') {
      return json({ status: 1, data: { state: 'NORMAL', current_round: state.flipRound, max_round: 3 } })
    }
    if (path === '/concepts/v1/holiday_card/draw') {
      const b = JSON.parse(raw)
      state.flipRound = b.round
      return json({ status: 1, data: { reward_seconds: 3600, prize_name: '翻牌奖励', award_handler: 'award' } })
    }
    return json({ status: 1, data: {} })
  }
  return { fetchImpl, state }
}

test('coinStep 标准版：小预算多次推进直至完成，且只提交白名单任务、不翻倍', async () => {
  const clock = { now: Date.UTC(2026, 11, 25, 2, 0, 0) } // 北京时间 2026-12-25 10:00
  const today = '2026-12-25'
  const acc = { userid: '123456', coinEnabled: true }
  const mock = makeMock(clock)
  let totalCalls = 0
  let guard = 0

  for (; guard < 80 && !(acc.coin && acc.coin.done); guard++) {
    const budget = 6
    const r = await coinStep({ acc, token: 'tk', today, now: clock.now, budget, fetchImpl: mock.fetchImpl })
    assert.ok(r.calls <= budget, `单次调用 ${r.calls} 应 ≤ 预算 ${budget}`)
    assert.equal(r.coin.lastError, '', '不应出现错误：' + r.coin.lastError)
    totalCalls += r.calls
    acc.coin = r.coin
    if (!r.coin.done && r.coin.nextAt > clock.now) clock.now = r.coin.nextAt
  }

  assert.equal(acc.coin.done, true, '应在 80 次内完成，实际循环 ' + guard)
  assert.equal(acc.coin.gained, 1100) // 签到 200 + 5 个日常 500 + 1105 两轮 400
  assert.equal(acc.coin.balance, 2100)
  assert.equal(acc.coin.rounds1105, 2)
  assert.equal(acc.coin.vipSeconds, 10800)

  const submitted = mock.state.submits
  for (const tid of [2002, 2003, 2006, 2008, 1139]) {
    assert.ok(submitted.includes(tid), '应提交日常任务 ' + tid)
  }
  assert.equal(submitted.filter((t) => t === 1105).length, 2)
  for (const bad of [9, 45, 2022, 1107]) {
    assert.ok(!submitted.includes(bad), '标准版不应提交任务 ' + bad)
  }
  assert.equal(mock.state.doubleUsed, false, '不得带任何翻倍参数')
  assert.ok(mock.state.paths.some((p) => p.endsWith('/v1/invite/open_blind_box')))
  assert.ok(mock.state.paths.some((p) => p.endsWith('/v1/activity/receive_new_user_vip')))
  assert.equal(mock.state.paths.filter((p) => p.endsWith('/v1/holiday_card/draw')).length, 3)
  assert.ok(totalCalls > 25)
})

test('coinStep：51002 风控只标记该账号并退避，不抛异常', async () => {
  const today = '2026-12-25'
  const now = 1700000000000
  const acc = {
    userid: '999',
    coin: { ...emptyCoinState(today), phase: 'daily' },
  }
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname
    if (p.endsWith('/system/infos')) {
      return new Response(JSON.stringify({
        status: 1,
        data: { tasks: [{ profile: { taskid: 2002, open: 1, show_coins: 100 }, state: { done_count: 0, max_done_count: 1 } }] },
      }))
    }
    if (p.endsWith('/task/submit')) {
      return new Response(JSON.stringify({ status: 0, errcode: 51002, error: '账号存在风险，请完成安全验证' }))
    }
    return new Response(JSON.stringify({ status: 1, data: {} }))
  }
  const r = await coinStep({ acc, token: 'tk', today, now, budget: 6, fetchImpl })
  assert.equal(r.coin.risk, true)
  assert.ok(r.coin.retryAt >= now + 2 * 3600 * 1000)
  assert.match(r.coin.lastError, /51002|风控|验证/)
  assert.equal(r.coin.done, false)
  assert.equal(r.coin.phase, 'daily')
  // 退避期间不再发起任何请求
  const r2 = await coinStep({ acc: { userid: '999', coin: r.coin }, token: 'tk', today, now: now + 1000, budget: 6, fetchImpl })
  assert.equal(r2.calls, 0)
})

test('publicCoinState：只暴露前端展示字段并计算任务进度', () => {
  const raw = {
    date: '2026-12-25',
    phase: 'welfare_claim',
    before: 240,
    balance: 1428,
    gained: 0,
    awards: 1188,
    rounds1105: 2,
    max1105: 35,
    dailyTried: { 2002: 'ok', 2003: 'ok', 2006: 'fail:1' },
    scanIdx: 11,
    welfareIds: { box_id: ['secret-box'], bsid: ['secret-bsid'] },
    welfareQueue: [{ t: 'box', id: 'secret-box' }, { t: 'rank' }],
    lastError: '',
    updatedAt: 123,
  }
  const pub = workerTest.publicCoinState(raw)
  assert.equal(pub.balance, 1428)
  assert.equal(pub.phase, 'welfare_claim')
  assert.equal(pub.dailyOk, 2)
  assert.equal(pub.dailyFail, 1)
  assert.equal(pub.scanIdx, 11)
  assert.equal(pub.welfareRemaining, 2)
  assert.equal(pub.welfareIds, undefined)
  assert.equal(pub.welfareQueue, undefined)
  assert.equal(workerTest.publicCoinState(null), null)
})

test('stripAdminFields：扫码用户保留本人金币开关与金币状态，隐藏管理字段', () => {
  const env = { COIN_USERIDS: '' }
  const acc = {
    userid: 'u1',
    nickname: 'nick',
    tokenEnc: 'secret-token',
    addedBy: 'admin',
    claims: 3,
    lastClaimAt: 456,
    coinEnabled: true,
    coin: { ...emptyCoinState('2026-12-25'), balance: 999, awards: 100 },
  }
  const out = workerTest.stripAdminFields(acc, env)
  assert.equal(out.tokenEnc, undefined)
  assert.equal(out.addedBy, undefined)
  assert.equal(out.claims, undefined)
  assert.equal(out.lastClaimAt, undefined)
  assert.equal(out.coinEnabled, true)
  assert.equal(out.coin.balance, 999)
  assert.equal(out.coin.awards, 100)
  assert.equal(out.coin.welfareQueue, undefined)
  // COIN_USERIDS 白名单优先于账号自身开关，下发时也按真实生效值展示
  const out2 = workerTest.stripAdminFields({ ...acc, coinEnabled: false }, { COIN_USERIDS: 'u1' })
  assert.equal(out2.coinEnabled, true)
})

test('用户端金币接口：只能查看/执行自己已开启金币的账号', async () => {
  class MemKV {
    constructor(init = {}) { this.map = new Map(Object.entries(init)) }
    async get(k) { return this.map.has(k) ? this.map.get(k) : null }
    async put(k, v) { this.map.set(k, String(v)) }
    async delete(k) { this.map.delete(k) }
  }
  const env = { STATE: new MemKV(), ADMIN_TOKEN: 'test-admin-token-0001', ACCT_KEY: Buffer.alloc(32, 7).toString('base64') }
  const today = workerTest.cnDate()
  const coinOn = { ...emptyCoinState(today), balance: 300, awards: 60, phase: 'daily' }
  const seed = [
    { userid: 'u1', nickname: 'n1', coinEnabled: true, coin: coinOn, tokenEnc: '' },
    { userid: 'u2', nickname: 'n2', coinEnabled: true, coin: coinOn, tokenEnc: '' },
    { userid: 'u3', nickname: 'n3', coinEnabled: false, coin: null },
  ]
  env.STATE.map.set('accounts', JSON.stringify({ accounts: seed, updatedAt: 1, source: null }))
  env.STATE.map.set('gsess:s1', JSON.stringify({ userids: ['u1', 'u3'], last: 'u1', createdAt: Date.now(), exp: Date.now() + 86400000 }))
  const req = (path, { method = 'GET', cookie, body, headers = {} } = {}) => {
    const h = new Headers(headers)
    if (cookie) h.set('Cookie', 'kg_sess=' + cookie)
    if (body !== undefined) h.set('Content-Type', 'application/json')
    return new Request('https://example.test' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  const sessionOf = (res) => res.json()

  // 未登录
  assert.equal((await worker.fetch(req('/api/coin/status?userid=u1'), env)).status, 401)
  // 查看他人账号：403
  const otherSt = await worker.fetch(req('/api/coin/status?userid=u2', { cookie: 's1' }), env)
  assert.equal(otherSt.status, 403)
  assert.match((await sessionOf(otherSt)).error, /无权/)
  // 查看自己已开启金币账号：200 且带精简金币状态
  const stRes = await worker.fetch(req('/api/coin/status?userid=u1', { cookie: 's1' }), env)
  assert.equal(stRes.status, 200)
  const st = await sessionOf(stRes)
  assert.equal(st.coinEnabled, true)
  assert.equal(st.coin.balance, 300)
  assert.equal(st.coin.phase, 'daily')
  assert.equal(st.coin.welfareQueue, undefined)
  // 管理员可查看任意账号
  const admRes = await worker.fetch(req('/api/coin/status?userid=u2', { headers: { 'X-Auth': 'test-admin-token-0001' } }), env)
  assert.equal(admRes.status, 200)
  // 执行他人账号：403；自己未开启金币账号：400；自己已开启账号：200（无凭证只记录错误，不请求上游）
  assert.equal((await worker.fetch(req('/api/coin/run', { method: 'POST', cookie: 's1', body: { userid: 'u2' } }), env)).status, 403)
  assert.equal((await worker.fetch(req('/api/coin/run', { method: 'POST', cookie: 's1', body: { userid: 'u3' } }), env)).status, 400)
  const runRes = await worker.fetch(req('/api/coin/run', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
  assert.equal(runRes.status, 200)
  const runBody = await sessionOf(runRes)
  assert.equal(runBody.coin.balance, 300)
  assert.equal(runBody.coin.welfareQueue, undefined)
  assert.match(runBody.coin.lastError, /凭证/)
})

test('金币版本按账号选择：coinModeFor / publicCoinState / stripAdminFields', () => {
  assert.equal(workerTest.coinModeFor({}, {}), 'standard')
  assert.equal(workerTest.coinModeFor({ COIN_MODE: 'aggressive' }, {}), 'aggressive')
  assert.equal(workerTest.coinModeFor({ COIN_MODE: 'aggressive' }, { coinMode: 'standard' }), 'standard')
  assert.equal(workerTest.coinModeFor({}, { coinMode: 'aggressive' }), 'aggressive')
  const pubAgg = workerTest.publicCoinState(
    {
      date: '2026-12-25',
      mode: 'aggressive',
      phase: 'daily',
      taskQueue: [{ tid: 2002, left: 0 }, { tid: 9, left: 3 }],
      double: { tid: 9, code: '9:1' },
    },
    'aggressive'
  )
  assert.equal(pubAgg.mode, 'aggressive')
  assert.equal(pubAgg.taskTotal, 2)
  assert.equal(pubAgg.taskDone, 1)
  assert.equal(pubAgg.doubleActive, true)
  const out = workerTest.stripAdminFields(
    { userid: 'u1', coinEnabled: true, coinMode: 'aggressive', coin: { date: '2026-12-25', mode: 'aggressive' } },
    {}
  )
  assert.equal(out.coinMode, 'aggressive')
  assert.equal(out.coin.mode, 'aggressive')
})

test('管理端金币配置：可给指定账号选标准版/激进版并立即生效，互不影响', async () => {
  class MemKV {
    constructor(init = {}) { this.map = new Map(Object.entries(init)) }
    async get(k) { return this.map.has(k) ? this.map.get(k) : null }
    async put(k, v) { this.map.set(k, String(v)) }
    async delete(k) { this.map.delete(k) }
  }
  const env = { STATE: new MemKV(), ADMIN_TOKEN: 'test-admin-token-0001', ACCT_KEY: Buffer.alloc(32, 7).toString('base64') }
  const today = workerTest.cnDate()
  const seed = [
    { userid: 'u1', nickname: 'n1', coinEnabled: true, coinMode: 'standard', coin: { ...emptyCoinState(today), balance: 888, phase: '1105' }, tokenEnc: '' },
    { userid: 'u2', nickname: 'n2', coinEnabled: true, coinMode: 'standard', coin: { ...emptyCoinState(today), balance: 444, phase: 'daily' }, tokenEnc: '' },
  ]
  env.STATE.map.set('accounts', JSON.stringify({ accounts: seed, updatedAt: 1, source: null }))
  const req = (path, { method = 'GET', body, headers = {} } = {}) => {
    const h = new Headers({ 'X-Auth': 'test-admin-token-0001', ...headers })
    if (body !== undefined) h.set('Content-Type', 'application/json')
    return new Request('https://example.test' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  const saved = () => JSON.parse(env.STATE.map.get('accounts')).accounts

  // 给 u1 切到激进版：清空当天旧状态，u2 保持标准版不动
  const res = await worker.fetch(req('/api/coin/config', { method: 'POST', body: { userid: 'u1', enabled: true, mode: 'aggressive', runNow: false } }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.coinMode, 'aggressive')
  const after1 = saved()
  assert.equal(after1.find((a) => a.userid === 'u1').coinMode, 'aggressive')
  assert.equal(after1.find((a) => a.userid === 'u1').coin, null)
  assert.equal(after1.find((a) => a.userid === 'u2').coinMode, 'standard')
  assert.equal(after1.find((a) => a.userid === 'u2').coin.balance, 444)

  // 状态接口回传该账号自己的版本
  const stAgg = await (await worker.fetch(req('/api/coin/status?userid=u1'), env)).json()
  assert.equal(stAgg.coinMode, 'aggressive')
  const stStd = await (await worker.fetch(req('/api/coin/status?userid=u2'), env)).json()
  assert.equal(stStd.coinMode, 'standard')

  // 只切模式不改开关：u1 从激进版切回标准版，再次清空当天状态
  const res2 = await worker.fetch(req('/api/coin/config', { method: 'POST', body: { userid: 'u1', enabled: true, mode: 'standard' } }), env)
  assert.equal(res2.status, 200)
  assert.equal((await res2.json()).coinMode, 'standard')
  assert.equal(saved().find((a) => a.userid === 'u1').coinMode, 'standard')
  assert.equal(saved().find((a) => a.userid === 'u1').coin, null)
})