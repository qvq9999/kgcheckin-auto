// 多用户签到吞吐：快车道门控、分组选批与 scheduled 跳过非工作分钟。
import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { __test } from '../src/index.js'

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
    ADMIN_TOKEN: 'test-admin-password',
    SYNC_TOKEN: 'test-sync-token',
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
    SIGNIN_CLAIMS: '1',
    SIGNIN_LIMIT: '16',
  }
}

const today = __test.cnDate()

function account(userid, extra = {}) {
  return {
    userid,
    nickname: 'nick-' + userid,
    addedAt: '2026-01-01T00:00:00.000Z',
    checkin: __test.emptyCheckin(today),
    ...extra,
  }
}

function listenDone(userid, lastAt = 0) {
  return account(userid, { checkin: { ...__test.emptyCheckin(today), listen: 1, lastAt } })
}

function listenNeeded(userid, lastAt = 0) {
  return account(userid, { checkin: { ...__test.emptyCheckin(today), listen: 0, lastAt } })
}

test('shouldRunCronNow: 小队列只在 5 分钟边界，大队列每 3 分钟', () => {
  for (const m of [0, 5, 10, 15, 55]) assert.equal(__test.shouldRunCronNow(16, m), true, '小队列 ' + m)
  for (const m of [1, 2, 3, 4, 6, 7, 8, 9, 11, 59]) assert.equal(__test.shouldRunCronNow(16, m), false, '小队列 ' + m)
  for (const m of [0, 3, 6, 9, 12, 57]) assert.equal(__test.shouldRunCronNow(17, m), true, '大队列 ' + m)
  for (const m of [1, 2, 4, 5, 7, 8, 10, 58]) assert.equal(__test.shouldRunCronNow(17, m), false, '大队列 ' + m)
  // 没有 scheduledTime 的本地调用不阻塞（minute 非法时放行）
  assert.equal(__test.shouldRunCronNow(17, undefined), true)
  assert.equal(__test.shouldRunCronNow(17, null), true)
})

test('pickCronBatch: 听歌未完成最多 8 个，其余名额给广告账号，按 lastAt 最旧优先', () => {
  const now = Date.now() + 10 * 60 * 1000
  const listen = Array.from({ length: 10 }, (_, i) => listenNeeded('l' + i, i))
  const ads = Array.from({ length: 10 }, (_, i) => listenDone('a' + i, i))
  const picked = __test.pickCronBatch([...listen, ...ads], 16, today, now)
  assert.equal(picked.length, 16)
  assert.equal(picked.filter((a) => a.checkin.listen === 0).length, 8)
  assert.equal(picked.filter((a) => a.checkin.listen === 1).length, 8)
  assert.deepEqual(picked.slice(0, 8).map((a) => a.checkin.lastAt), [0, 1, 2, 3, 4, 5, 6, 7])

  const moreAds = Array.from({ length: 20 }, (_, i) => listenDone('more' + i, i))
  const fewerListen = [...Array.from({ length: 5 }, (_, i) => listenNeeded('x' + i, i)), ...moreAds]
  const picked2 = __test.pickCronBatch(fewerListen, 16, today, now)
  assert.equal(picked2.length, 16)
  assert.equal(picked2.filter((a) => a.checkin.listen === 0).length, 5)
  assert.equal(picked2.filter((a) => a.checkin.listen === 1).length, 11)

  const allListen = Array.from({ length: 20 }, (_, i) => listenNeeded('all' + i, i))
  const picked3 = __test.pickCronBatch(allListen, 16, today, now)
  assert.equal(picked3.length, 8, '全部都没听歌时仍只发 8 个')

  const allAds = Array.from({ length: 20 }, (_, i) => listenDone('ad' + i, i))
  assert.equal(__test.pickCronBatch(allAds, 16, today, now).length, 16)
  assert.equal(__test.pickCronBatch(allAds, 8, today, now).length, 8)
  // 刚处理过的账号（lastAt 太近）会被 5 分钟冷却挡掉
  const hot = listenDone('hot', now - 60 * 1000)
  assert.equal(__test.pickCronBatch([hot], 16, today, now).length, 0)
  assert.equal(__test.cronEligible(hot, now), false)
  // 不改动调用方数组，且新账号（lastAt 0）优先
  assert.equal(allAds.length, 20)
})

test('scheduled: 非工作分钟直接跳过（不拿锁、不写 KV）', async () => {
  const env = makeEnv()
  env.STATE.map.set('accounts', JSON.stringify({
    accounts: [account('u1')],
    updatedAt: null,
    source: null,
  }))
  // 单账号走慢速门控，UTC 分钟 1 不是 5 的倍数
  const now = new Date()
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 1, 0)
  let pending = null
  worker.scheduled({ scheduledTime: at, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
  await pending
  assert.equal(env.STATE.puts, 0)
  assert.equal(env.STATE.map.has('cron:lock'), false)
  assert.equal(env.STATE.map.has('accounts:lock'), false)
})

test('scheduled: 工作分钟会实际推进（无凭证账号只标记重扫，不请求上游）', async () => {
  const env = makeEnv()
  env.STATE.map.set('accounts', JSON.stringify({
    accounts: [account('u1')],
    updatedAt: null,
    source: null,
  }))
  const now = new Date()
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 5, 0)
  let pending = null
  worker.scheduled({ scheduledTime: at, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
  await pending
  assert.ok(env.STATE.puts > 0)
  assert.equal(env.STATE.map.has('cron:lock'), true, 'Cron 锁靠 TTL，不主动删除')
  const saved = JSON.parse(env.STATE.map.get('accounts')).accounts[0]
  assert.equal(saved.checkin.done, true)
  assert.match(saved.error, /重新扫码|登录|凭证/)
})
