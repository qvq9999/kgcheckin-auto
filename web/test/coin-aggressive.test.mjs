import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { aggressiveCoinStep, emptyAggressiveState, AG_MAX_DOUBLE } from '../src/coin-aggressive.js'
import { COIN_SALT, COIN_APPID, COIN_CLIENTVER } from '../src/coin.js'

const md5Ref = (s) => crypto.createHash('md5').update(s).digest('hex')

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

/**
 * 模拟上游：2002 基础 100 + 翻倍链 2 档；9 剩 2 轮（每轮链 1 档）；1105 可领 1 次（链 3 档）；
 * 45 / 2022 已满；1107 无抽奖机会；2124 需跳过；翻牌冻结；福利接口都成功但没有金币。
 */
function makeUpstream() {
  const st = {
    balance: 1000,
    submits: [], // { tid, show, doubleCode, doubleType, uni, coins }
    done1105: 0,
    infosCalls: 0,
    calls: 0,
    riskOnce: false,
  }
  const chains = { 2002: 2, 9: 1, 1105: 3 }
  const baseCoins = { 2002: 100, 9: 288, 1105: 200 }

  async function fetchImpl(url, init = {}) {
    st.calls += 1
    const u = new URL(url)
    const path = u.pathname
    const raw = init.body ? String(init.body) : ''
    const params = {}
    for (const [k, v] of u.searchParams) if (k !== 'signature') params[k] = v
    const expect = md5Ref(COIN_SALT + Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('') + raw + COIN_SALT)
    assert.equal(u.searchParams.get('signature'), expect, '签名不一致: ' + path)
    assert.equal(params.appid, COIN_APPID)
    assert.equal(params.clientver, COIN_CLIENTVER)
    assert.equal(params.dfid, '-', '写接口必须绑定扫码登录设备 dfid=-')
    const expectMid = md5Ref('-') + md5Ref('-').slice(0, 7)
    assert.equal(params.mid, expectMid)
    assert.equal(params.uuid, md5Ref('-' + expectMid))
    assert.equal(init.headers.dfid, '-')
    assert.equal(init.headers.mid, expectMid)
    assert.match(init.headers.Cookie || '', /dfid=-/)

    if (path === '/yutc/youth/v1/user/info') {
      return json({ status: 1, data: { account: { balance_coins: st.balance } } })
    }
    if (path === '/yutc/youth/v1/task/sign_state') {
      return json({ status: 1, data: { list: [{ today: 1, state: 0, code: 'abc' }] } })
    }
    if (path === '/yutc/youth/v1/task/check_risk') {
      return json({ status: 1, data: { tk: 'x' } })
    }
    if (path === '/yutc/youth/v1/task/signon') {
      st.balance += 150
      return json({ status: 1, data: { awards: { coins: 150 } } })
    }
    if (path === '/yutc/youth/v1/system/infos') {
      st.infosCalls += 1
      const mk = (tid, show, done, cap, extra = {}) => ({
        profile: { taskid: tid, name: 't' + tid, open: 1, show_coins: show, max_done_count: cap, ...extra },
        state: { done_count: done, max_done_count: cap },
      })
      return json({
        status: 1,
        data: {
          ts: 1700000000,
          tasks: [
            mk(2002, 100, 0, 1),
            mk(9, 0, 58, 60),
            mk(45, 0, 15, 15),
            mk(2022, 100, 4, 4),
            mk(1105, 200, st.done1105, 1),
            mk(1107, 50, 0, 10, { lottery: { chances: 0 } }),
            mk(2124, 50, 0, 10),
            mk(100001, 100, 1, 1),
          ],
        },
      })
    }
    if (path === '/yutc/youth/v1/task/info') {
      const tid = Number(u.searchParams.get('taskid'))
      assert.equal(tid, 1105)
      const srv = 1700000000
      // 可领：next_award_time 落后于 server_time；领完后冷却超过上限 → 当天收尾
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, max_done_count: 1, award_coins: 200 },
          state: {
            done_count: st.done1105,
            max_done_count: 1,
            coins: 200,
            server_time: srv,
            next_award_time: st.done1105 > 0 ? srv + 5000 : srv - 10,
          },
        },
      })
    }
    if (path === '/yutc/youth/v1/task/submit') {
      if (st.riskOnce) {
        st.riskOnce = false
        return json({ status: 0, errcode: 51002, error: '风控验证' })
      }
      const b = JSON.parse(raw)
      const tid = Number(b.taskid)
      let coins = 0
      let dc = ''
      if (b.double_code) {
        assert.equal(b.double_award_type, 2, '翻倍档位必须是 type=2')
        assert.equal(b.use_uni_award, 1, '翻倍必须走 use_uni_award=1')
        const k = Number(String(b.double_code).split(':')[1])
        coins = 500
        if (k < chains[tid]) dc = `${tid}:${k + 1}`
      } else {
        coins = baseCoins[tid] || 0
        if (coins > 0 && chains[tid]) dc = `${tid}:1`
        if (tid === 1105) st.done1105 += 1
      }
      st.submits.push({ tid, show: b.show_coins, doubleCode: b.double_code || '', doubleType: b.double_award_type, uni: b.use_uni_award, coins })
      st.balance += coins
      return json({ status: 1, data: { awards: { coins }, double_code: dc } })
    }
    if (path.startsWith('/youth/')) return json({ status: 1, data: {} })
    if (path.startsWith('/concepts/')) return json({ status: 1, data: { state: 'FROZEN_X' } })
    throw new Error('unexpected ' + path)
  }
  return { st, fetchImpl }
}

async function runToDone({ budget }) {
  const { st, fetchImpl } = makeUpstream()
  let acc = { userid: '777', coin: emptyAggressiveState('2026-12-25') }
  let now = 1700000000000
  let calls = 0
  let guard = 0
  let maxPerTick = 0
  while (!acc.coin.done && guard++ < 400) {
    const r = await aggressiveCoinStep({
      acc,
      token: 'tok-abc',
      today: '2026-12-25',
      now,
      budget,
      fetchImpl,
      sleep: async () => {},
    })
    maxPerTick = Math.max(maxPerTick, r.calls)
    assert.ok(r.calls <= budget, `单次调用请求数 ${r.calls} 超出预算 ${budget}`)
    calls += r.calls
    acc = { ...acc, coin: r.coin }
    now += 2 * 60 * 1000
  }
  return { acc, st, calls, maxPerTick, guard }
}

test('激进版：完整跑完一轮（签到 + 全量任务满链翻倍 + 福利 + 1105 满链 + 收尾）', async () => {
  const { acc, st, calls } = await runToDone({ budget: 24 })
  const c = acc.coin
  assert.equal(c.done, true)
  assert.equal(c.phase, 'done')
  assert.equal(st.infosCalls, 1, '任务列表只拉一次（状态机持久化）')
  // 2002：基础 100 + 2 档翻倍 1000 = 1100；9：2 轮 ×（288 + 500）= 1576；1105：200 + 3×500 = 1700
  assert.equal(Number(c.earnedByTask['2002']), 1100)
  assert.equal(Number(c.earnedByTask['9']), 1576)
  assert.equal(Number(c.earnedByTask['1105']), 1700)
  // 不应提交已满/跳过/无抽奖机会的任务
  for (const tid of [45, 2022, 1107, 2124, 100001]) {
    assert.equal(st.submits.some((s) => s.tid === tid), false, `不应提交任务 ${tid}`)
  }
  // 翻倍链：每条链的档数不超过上限
  const chainCount = st.submits.filter((s) => s.doubleCode).length
  assert.ok(chainCount >= 2 + 2 + 3, '应吃到翻倍链')
  assert.ok(st.submits.filter((s) => s.tid === 2002).every((s, i) => i === 0 || s.doubleCode))
  assert.equal(c.gained, 150 + 1100 + 1576 + 1700)
  assert.equal(c.balance, 1000 + 150 + 1100 + 1576 + 1700)
  assert.equal(c.sign, 'ok')
  assert.ok(calls < 100, `总请求数应远低于 100，实际 ${calls}`)
})

test('激进版：签到后优先跑 1105，首个提交是 1105 而不是日常任务', async () => {
  const { st, fetchImpl } = makeUpstream()
  const now = 1700000000000
  const acc = { userid: '777', coin: emptyAggressiveState('2026-12-25') }
  let coin = acc.coin
  for (let i = 0; i < 3; i += 1) {
    const r = await aggressiveCoinStep({
      acc: { ...acc, coin }, token: 't', today: '2026-12-25', now: now + i * 120000, budget: 24, fetchImpl, sleep: async () => {},
    })
    coin = r.coin
  }
  assert.equal(st.submits[0].tid, 1105, '首轮奖励应来自 1105')
  assert.equal(Number(coin.rounds1105), 1)
})

test('激进版：1105 无冷却时提前阶段也不会霸占每一跳，下一跳会推进日常任务', async () => {
  const submits = []
  let done1105 = 0
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const path = u.pathname
    if (path === '/yutc/youth/v1/task/info') {
      const srv = 1700000000
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, max_done_count: 35, award_coins: 200 },
          state: { done_count: done1105, max_done_count: 35, coins: 200, server_time: srv, next_award_time: srv - 10 },
        },
      })
    }
    if (path === '/yutc/youth/v1/system/infos') {
      return json({
        status: 1,
        data: { tasks: [{ profile: { taskid: 2002, name: '收藏', open: 1, show_coins: 100, max_done_count: 1 }, state: { done_count: 0, max_done_count: 1 } }] },
      })
    }
    if (path === '/yutc/youth/v1/task/submit') {
      const b = JSON.parse(String(init.body || '{}'))
      const tid = Number(b.taskid)
      submits.push(tid)
      if (tid === 1105) done1105 += 1
      return json({ status: 1, data: { awards: { coins: tid === 1105 ? 200 : 100 }, double_code: '' } })
    }
    return json({ status: 1, data: {} })
  }
  const today = '2023-11-15'
  const now = 1700000000000
  let coin = { ...emptyAggressiveState(today), sign: 'ok', signChecked: true, signRiskChecked: true, listen: true, phase: 'daily' }
  let r = await aggressiveCoinStep({
    acc: { userid: 'u1', coin }, token: 't', today, now, budget: 14, fetchImpl, sleep: async () => {},
  })
  coin = r.coin
  assert.deepEqual(submits, [1105], '第一跳优先做 1105')
  assert.ok(coin.next1105At >= now + 15 * 60 * 1000 - 1000, '提前阶段 1105 后应留出 15 分钟给日常任务')
  r = await aggressiveCoinStep({
    acc: { userid: 'u1', coin }, token: 't', today, now: now + 8 * 60 * 1000, budget: 14, fetchImpl, sleep: async () => {},
  })
  coin = r.coin
  assert.equal(coin.tasksBuilt, true, '下一跳应该建立并推进日常任务')
  assert.deepEqual(submits, [1105, 2002], '下一跳不应再次被 1105 占满')
})

test('激进版：服务端返回「已到达领取上限」时直接跳过该任务，不再连续失败拖跳', async () => {
  const submits = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    if (u.pathname === '/yutc/youth/v1/system/infos') {
      return json({
        status: 1,
        data: {
          tasks: [
            { profile: { taskid: 2002, name: '收藏', open: 1, show_coins: 100, max_done_count: 1 }, state: { done_count: 0, max_done_count: 1 } },
            { profile: { taskid: 2003, name: '分享', open: 1, show_coins: 50, max_done_count: 1 }, state: { done_count: 0, max_done_count: 1 } },
          ],
        },
      })
    }
    if (u.pathname === '/yutc/youth/v1/task/submit') {
      const b = JSON.parse(String(init.body || '{}'))
      const tid = Number(b.taskid)
      submits.push(tid)
      if (tid === 2002) return json({ status: 0, errcode: 50003, error: '抱歉，您已到达领取上限' })
      return json({ status: 1, data: { awards: { coins: 50 }, double_code: '' } })
    }
    return json({ status: 1, data: {} })
  }
  const today = '2023-11-15'
  const now = 1700000000000
  const coin = {
    ...emptyAggressiveState(today),
    sign: 'ok', signChecked: true, signRiskChecked: true, listen: true,
    phase: 'daily', skip1105: true, tasksBuilt: false,
  }
  const r = await aggressiveCoinStep({
    acc: { userid: 'u1', coin }, token: 't', today, now, budget: 10, fetchImpl, sleep: async () => {},
  })
  assert.deepEqual(submits, [2002, 2003], '2002 命中上限后应立刻跳过并继续 2003')
  assert.equal(r.coin.lastError, '', '不应留下红字错误')
  assert.equal(Number(r.coin.awards), 50)
  assert.equal(r.coin.taskQueue[0].left, 0)
  assert.ok(!r.coin.taskQueue[0].failed, '已到上限算做满，不标记失败')
})

test('激进版：1105 冷却超过旧上限时提前阶段只记 next1105At，不直接结束 1105，并继续做日常', async () => {
  const realFetch = globalThis.fetch
  const paths = []
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname
    paths.push(path)
    if (path === '/yutc/youth/v1/user/info') return json({ status: 1, data: { account: { balance_coins: 1000 } } })
    if (path === '/yutc/youth/v1/task/sign_state') return json({ status: 1, data: { list: [{ today: 1, state: 0, code: 'abc' }] } })
    if (path === '/yutc/youth/v1/task/check_risk') return json({ status: 1, data: { tk: 'x' } })
    if (path === '/yutc/youth/v1/task/signon') return json({ status: 1, data: { awards: { coins: 50 } } })
    if (path === '/yutc/youth/v1/task/info') {
      const srv = 1700000000
      return json({
        status: 1,
        data: {
          profile: { taskid: 1105, max_done_count: 35, award_coins: 200 },
          state: { done_count: 0, max_done_count: 35, coins: 200, server_time: srv, next_award_time: srv + 5000 },
        },
      })
    }
    if (path === '/yutc/youth/v1/system/infos') return json({ status: 1, data: { tasks: [] } })
    return json({ status: 1, data: {} })
  }
  try {
    const now = 1700000000000
    const today = '2023-11-15'
    let coin = emptyAggressiveState(today)
    let r = await aggressiveCoinStep({
      acc: { userid: 'u1', coin }, token: 't', today, now, budget: 6, delayRoundMs: 0, delayDoubleMs: 0,
    })
    coin = r.coin
    assert.equal(coin.phase, 'daily')
    r = await aggressiveCoinStep({
      acc: { userid: 'u1', coin }, token: 't', today, now: now + 60000, budget: 6, delayRoundMs: 0, delayDoubleMs: 0,
    })
    coin = r.coin
    assert.equal(coin.skip1105, false, '长冷却不能把 1105 标成当天结束')
    assert.ok(coin.next1105At > now + 1200 * 1000, '应记录 1105 冷却时间')
    assert.notEqual(coin.phase, 'done')
    assert.ok(paths.includes('/yutc/youth/v1/system/infos'), '等待 1105 冷却时同跳继续推进日常阶段')
    assert.ok(r.calls <= 6)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('激进版：预算 1 时分片续跑，翻倍链可跨 tick 恢复且结果一致', async () => {
  const { acc, st } = await runToDone({ budget: 1 })
  const c = acc.coin
  assert.equal(c.done, true)
  assert.equal(Number(c.earnedByTask['2002']), 1100)
  assert.equal(Number(c.earnedByTask['9']), 1576)
  assert.equal(Number(c.earnedByTask['1105']), 1700)
  assert.equal(c.gained, 150 + 1100 + 1576 + 1700)
  // 单次 budget=1 时不会出现一次请求之外的调用
  assert.ok(st.submits.length > 10)
})

test('激进版：翻倍档超过上限会截断，不会无限翻', async () => {
  const { fetchImpl } = makeUpstream()
  // 覆写：让所有翻倍都继续给 double_code
  const loopingFetch = async (url, init) => {
    const r = await fetchImpl(url, init)
    if (String(url).includes('/task/submit')) {
      const body = JSON.parse(init.body)
      if (body.double_code) {
        const j = await r.json()
        j.data.double_code = '999:999'
        return json(j)
      }
    }
    return r
  }
  let acc = { userid: '777', coin: emptyAggressiveState('2026-12-25') }
  const now = 1700000000000
  let doubleSubmits = 0
  for (let i = 0; i < 400 && !acc.coin.done; i++) {
    const before = acc.coin.awards
    const r = await aggressiveCoinStep({
      acc, token: 't', today: '2026-12-25', now: now + i * 120000, budget: 24, fetchImpl: loopingFetch, sleep: async () => {},
    })
    acc = { ...acc, coin: r.coin }
    if (r.calls === 0) break
    void before
  }
  doubleSubmits = acc.coin.done ? 1 : 0
  assert.equal(acc.coin.done, true)
  // 2002 单轮基础 100 + 12 档上限 ×500 = 6100，不会无限翻
  assert.equal(Number(acc.coin.earnedByTask['2002']), 100 + AG_MAX_DOUBLE * 500)
})

test('激进版：51002 风控会退避 2 小时且不抛异常', async () => {
  const { st, fetchImpl } = makeUpstream()
  st.riskOnce = true
  let acc = { userid: '777', coin: emptyAggressiveState('2026-12-25') }
  const t1 = 1700000000000
  let r = await aggressiveCoinStep({ acc, token: 't', today: '2026-12-25', now: t1, budget: 24, fetchImpl, sleep: async () => {} })
  acc = { ...acc, coin: r.coin }
  // 第一跳完成签到进入 daily；第二跳的日常提交命中 51002 风控
  for (let i = 1; i < 5 && !acc.coin.risk; i++) {
    r = await aggressiveCoinStep({ acc, token: 't', today: '2026-12-25', now: t1 + i * 60000, budget: 24, fetchImpl, sleep: async () => {} })
    acc = { ...acc, coin: r.coin }
  }
  assert.equal(acc.coin.risk, true)
  assert.ok(acc.coin.retryAt >= t1 + 2 * 3600 * 1000)
  // 退避期内不再请求
  const before = st.calls
  r = await aggressiveCoinStep({ acc, token: 't', today: '2026-12-25', now: t1 + 3 * 60000, budget: 24, fetchImpl, sleep: async () => {} })
  assert.equal(r.calls, 0)
  assert.equal(st.calls, before)
})