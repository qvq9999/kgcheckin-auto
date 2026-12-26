// 金币任务本轮修复回归：签到失败提示、1105 恢复后清错误、公开进度字段、
// 双账号公平预算与免费版 KV 写间隔、VIP 冷却期间金币仍可独立推进。
import test from 'node:test'
import assert from 'node:assert/strict'
import { coinStep, emptyCoinState } from '../src/coin.js'
import { aggressiveCoinStep, emptyAggressiveState } from '../src/coin-aggressive.js'
import worker, { __test as workerTest } from '../src/index.js'

const today = '2026-12-25'
const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })

function signFailFetch() {
  return async (url) => {
    const path = new URL(url).pathname
    if (path === '/yutc/youth/v1/user/info') {
      return json({ status: 1, data: { account: { balance_coins: 1000, total_coins: 1000 } } })
    }
    if (path === '/yutc/youth/v1/task/sign_state') {
      return json({ status: 1, data: { list: [{ today: 1, state: 0, code: 'sg-code' }] } })
    }
    if (path === '/yutc/youth/v1/task/check_risk') {
      return json({ status: 1, data: { tk: 'risk-token' } })
    }
    if (path === '/yutc/youth/v1/task/signon') {
      return json({ status: 0, errcode: 40001, error: '签到通道维护中' })
    }
    return json({ status: 1, data: {} })
  }
}

test('标准版签到失败：保留 lastError 并标记 sign=fail，不被切阶段时清空', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = signFailFetch()
  try {
    const now = 1700000000000
    const acc = { userid: 'u1', coin: emptyCoinState(today) }
    const r = await coinStep({ acc, token: 'tk', today, now, budget: 4 })
    assert.equal(r.coin.sign, 'fail')
    assert.equal(r.coin.phase, 'daily')
    assert.match(r.coin.lastError, /签到：/)
    assert.match(r.coin.lastError, /签到通道维护中/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('激进版签到失败：保留 lastError，不被切阶段时清空', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = signFailFetch()
  try {
    const now = 1700000000000
    const acc = { userid: 'u2', coin: emptyAggressiveState(today) }
    const r = await aggressiveCoinStep({ acc, token: 'tk', today, now, budget: 4, delayRoundMs: 0, delayDoubleMs: 0 })
    assert.equal(r.coin.sign, 'fail')
    assert.equal(r.coin.phase, 'daily')
    assert.match(r.coin.lastError, /签到：/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('激进版 1105 查询成功后：清掉旧错误与风控标记，等待期间不再提示旧错', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === '/yutc/youth/v1/user/info') {
      return json({ status: 1, data: { account: { balance_coins: 1000 } } })
    }
    if (path === '/yutc/youth/v1/task/info') {
      const srv = Math.floor(1700000000000 / 1000) + 20
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, max_done_count: 35, award_coins: 200 },
          state: { done_count: 5, max_done_count: 35, coins: 200, server_time: srv, next_award_time: srv + 300 },
        },
      })
    }
    return json({ status: 1, data: {} })
  }
  try {
    const now = 1700000000000
    const st = emptyAggressiveState(today)
    Object.assign(st, { phase: '1105', rounds1105: 5, max1105: 35, risk: true, lastError: '旧错误' })
    const r = await aggressiveCoinStep({ acc: { userid: 'u3', coin: st }, token: 'tk', today, now, budget: 4, delayRoundMs: 0, delayDoubleMs: 0 })
    assert.equal(r.coin.lastError, '')
    assert.equal(r.coin.risk, false)
    assert.ok(r.coin.nextAt > now + 4 * 60 * 1000)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('publicCoinState：暴露当前任务、翻倍档位、失败数，并把失败任务从 done 中排除', () => {
  const coin = emptyAggressiveState(today)
  coin.taskQueue = [
    { tid: 9, name: '刷视频', show: 200, left: 45, fails: 0 },
    { tid: 45, name: '看广告', show: 200, left: 0, fails: 3, failed: true },
    { tid: 2022, name: '已完成', show: 100, left: 0, fails: 0 },
  ]
  coin.taskIdx = 0
  coin.double = { tid: 9, round: 2, type: 2, code: '9:3' }
  coin.awards = 500
  const pub = workerTest.publicCoinState(coin, 'aggressive')
  assert.equal(pub.taskTotal, 3)
  assert.equal(pub.taskDone, 1)
  assert.equal(pub.taskFailed, 1)
  assert.deepEqual(pub.taskCurrent, { tid: 9, name: '刷视频', left: 45 })
  assert.equal(pub.doubleActive, true)
  assert.equal(pub.doubleRound, 2)
  assert.equal(pub.doubleMax, 12)
})

class MemKV {
  constructor(init = {}) {
    this.map = new Map(Object.entries(init))
    this.puts = 0
    this.gets = 0
    this.deletes = 0
  }
  async get(k) { this.gets += 1; return this.map.has(k) ? this.map.get(k) : null }
  async put(k, v) { this.puts += 1; this.map.set(k, String(v)) }
  async delete(k) { this.deletes += 1; this.map.delete(k) }
}

function coinUpstream() {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const path = u.pathname
    calls.push({ path, userid: u.searchParams.get('userid') || '' })
    if (path === '/yutc/youth/v1/user/info') {
      return json({ status: 1, data: { account: { balance_coins: 1000, total_coins: 1000 } } })
    }
    if (path === '/yutc/youth/v1/task/sign_state') {
      return json({ status: 1, data: { list: [{ today: 1, state: 1, code: '' }] } })
    }
    if (path === '/yutc/youth/v1/task/check_risk') return json({ status: 1, data: { tk: 'x' } })
    if (path === '/yutc/youth/v1/system/infos') {
      const mk = (tid, coins = 100) => ({
        profile: { taskid: tid, name: 't' + tid, open: 1, show_coins: coins, award_coins: coins },
        state: { done_count: 0, max_done_count: 1 },
      })
      return json({
        status: 1,
        data: {
          ts: Math.floor(Date.now() / 1000),
          tasks: [mk(2002), mk(2003), mk(2006), mk(2008), mk(1139), mk(9, 200), mk(45, 200), mk(2022, 100)],
        },
      })
    }
    if (path === '/yutc/youth/v1/task/submit') {
      return json({ status: 1, data: { awards: { coins: 100 } } })
    }
    if (path === '/yutc/youth/v1/task/info') {
      const srv = Math.floor(Date.now() / 1000)
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, max_done_count: 35, award_coins: 200 },
          state: { done_count: 0, max_done_count: 35, coins: 200, server_time: srv, next_award_time: srv + 300 },
        },
      })
    }
    return json({ status: 1, data: {} })
  }
  return { calls, fetchImpl }
}

test('runCoinTick：标准版 + 激进版同时到点会公平分摊预算并各自推进，单跳写一次 KV', async () => {
  const realFetch = globalThis.fetch
  const { calls, fetchImpl } = coinUpstream()
  globalThis.fetch = fetchImpl
  const env = {
    STATE: new MemKV(),
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
    COIN_DELAY_MS: '0',
  }
  try {
    const now = Date.parse('2026-12-25T04:00:00Z')
    const tokenEnc = await workerTest.sealToken(env, 'tk')
    const stdCoin = {
      ...emptyCoinState(today),
      phase: 'daily',
      before: 1000,
      balance: 1000,
      updatedAt: now - 120000,
      lastRunAt: now - 120000,
    }
    const aggCoin = {
      ...emptyAggressiveState(today),
      phase: 'daily',
      before: 1000,
      balance: 1000,
      taskIdx: 0,
      tasksBuilt: true,
      taskQueue: [{ tid: 9, name: '刷视频', show: 200, left: 60, fails: 0 }],
      updatedAt: now - 60000,
      lastRunAt: now - 60000,
    }
    const state = {
      accounts: [
        { userid: 'std', nickname: '标准', addedAt: '2026-01-01T00:00:00.000Z', tokenEnc, coinEnabled: true, coinMode: 'standard', coin: stdCoin },
        { userid: 'agg', nickname: '激进', addedAt: '2026-01-02T00:00:00.000Z', tokenEnc, coinEnabled: true, coinMode: 'aggressive', coin: aggCoin },
      ],
      updatedAt: null,
      source: null,
    }
    env.STATE.map.set('accounts', JSON.stringify(state))
    const r = await workerTest.runCoinTick(env, state, { today, now, budget: 28, limit: 2 })
    assert.equal(r.processed, 2, '两个账号都应该被推进，激进版不能被标准版吃光预算饿住')
    assert.ok(r.calls <= 28, '总子请求不超过 28')
    assert.equal(env.STATE.puts, 2, '一次账号锁 + 一次合并账号写')
    const byUid = (uid) => calls.filter((x) => x.userid === uid).length
    assert.ok(byUid('std') <= 14, '标准版最多用自己那一半预算: ' + byUid('std'))
    assert.equal(byUid('agg'), 14, '激进版拿到 14 次预算并实际推进（可单跳完成一轮 1105）')
    const saved = JSON.parse(env.STATE.map.get('accounts')).accounts
    const std = saved.find((a) => a.userid === 'std')
    const agg = saved.find((a) => a.userid === 'agg')
    assert.ok(agg.coin.awards >= 1000, '激进版本轮实际领到金币')
    assert.ok(agg.coin.taskQueue[0].left < 60, '激进版任务轮次推进')
    assert.ok(std.coin.nextAt >= now + 8 * 60 * 1000, '标准版至少隔 8 分钟再自动推进，控制免费版 KV 写')
    assert.ok(agg.coin.nextAt >= now + 8 * 60 * 1000, '激进版至少隔 8 分钟再自动推进，控制免费版 KV 写')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('runCoinTick：两个激进版同时到点时并行推进，各自 14 次预算且只合并写一次', async () => {
  const realFetch = globalThis.fetch
  const { calls, fetchImpl: baseFetch } = coinUpstream()
  let active = 0
  let maxActive = 0
  globalThis.fetch = async (...args) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    try {
      await new Promise((r) => setTimeout(r, 5))
      return await baseFetch(...args)
    } finally {
      active -= 1
    }
  }
  const env = {
    STATE: new MemKV(),
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
    COIN_DELAY_MS: '0',
  }
  try {
    const now = Date.parse('2026-12-25T04:00:00Z')
    const tokenEnc = await workerTest.sealToken(env, 'tk')
    const mkAgg = (offset) => ({
      ...emptyAggressiveState(today),
      phase: 'daily',
      before: 1000,
      balance: 1000,
      taskIdx: 0,
      tasksBuilt: true,
      taskQueue: [{ tid: 9, name: '刷视频', show: 200, left: 60, fails: 0 }],
      updatedAt: now - offset,
      lastRunAt: now - offset,
    })
    const state = {
      accounts: [
        { userid: 'ag1', nickname: '激进1', addedAt: '2026-01-01T00:00:00.000Z', tokenEnc, coinEnabled: true, coinMode: 'aggressive', coin: mkAgg(60000) },
        { userid: 'ag2', nickname: '激进2', addedAt: '2026-01-02T00:00:00.000Z', tokenEnc, coinEnabled: true, coinMode: 'aggressive', coin: mkAgg(30000) },
      ],
      updatedAt: null,
      source: null,
    }
    env.STATE.map.set('accounts', JSON.stringify(state))
    const r = await workerTest.runCoinTick(env, state, { today, now, budget: 28, limit: 2 })
    assert.equal(r.processed, 2)
    assert.ok(r.calls <= 28, '总子请求不超过 28')
    assert.equal(maxActive, 2, '两个激进版账号的上游请求应发生重叠（并行）')
    assert.equal(env.STATE.puts, 2, '一次账号锁 + 一次合并账号写')
    const byUid = (uid) => calls.filter((x) => x.userid === uid).length
    assert.equal(byUid('ag1'), 14)
    assert.equal(byUid('ag2'), 14)
    const saved = JSON.parse(env.STATE.map.get('accounts')).accounts
    for (const uid of ['ag1', 'ag2']) {
      const acc = saved.find((a) => a.userid === uid)
      assert.ok(acc.coin.awards >= 1000, uid + ' 本轮应实际领到金币')
      assert.ok(acc.coin.taskQueue[0].left < 60, uid + ' 日常任务轮次应推进')
      assert.ok(acc.coin.nextAt >= now + 8 * 60 * 1000)
    }
  } finally {
    globalThis.fetch = realFetch
  }
})

test('scheduled：VIP 账号在冷却中时，到点的金币仍能独立推进且跑完释放锁', async () => {
  const realFetch = globalThis.fetch
  const { fetchImpl } = coinUpstream()
  globalThis.fetch = fetchImpl
  const kv = new MemKV()
  const env = { STATE: kv, ACCT_KEY: Buffer.alloc(32, 7).toString('base64'), COIN_DELAY_MS: '0', SIGNIN_CLAIMS: '1', SIGNIN_LIMIT: '16' }
  try {
    const now = Date.now()
    const d = workerTest.cnDate()
    const tokenEnc = await workerTest.sealToken(env, 'tk')
    const vip = {
      userid: 'vip',
      nickname: 'VIP',
      addedAt: '2026-01-01T00:00:00.000Z',
      tokenEnc,
      checkin: { ...workerTest.emptyCheckin(d), listen: 0, lastAt: now - 60 * 1000 },
    }
    const coinAcc = {
      userid: 'coin1',
      nickname: '金币',
      addedAt: '2026-01-02T00:00:00.000Z',
      tokenEnc,
      coinEnabled: true,
      coinMode: 'standard',
      checkin: { ...workerTest.emptyCheckin(d), listen: 1, done: true, lastAt: now },
      coin: { ...emptyCoinState(d), phase: 'daily', before: 1000, balance: 1000, nextAt: 0, updatedAt: 0, lastRunAt: 0 },
    }
    kv.map.set('accounts', JSON.stringify({ accounts: [vip, coinAcc], updatedAt: null, source: null }))
    const base = new Date(now + 8 * 3600 * 1000)
    const at = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), base.getUTCHours(), 1, 0)
    let pending = null
    worker.scheduled({ scheduledTime: at, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
    await pending
    const saved = JSON.parse(kv.map.get('accounts')).accounts
    const c = saved.find((a) => a.userid === 'coin1')
    const v = saved.find((a) => a.userid === 'vip')
    assert.ok(c.coin.updatedAt > 0, '冷却中的 VIP 账号不应挡住金币独立推进')
    assert.equal(v.checkin.lastAt, vip.checkin.lastAt, 'VIP 账号在非工作分钟 / 冷却期不应被推进')
    assert.equal(kv.map.has('cron:lock'), false, '金币独立拿的锁用完应释放，不能挡住下一分钟 VIP')
  } finally {
    globalThis.fetch = realFetch
  }
})