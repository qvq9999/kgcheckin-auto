// 公告：公开读取、管理员写/发/撤回/再次推送/删除、输入校验、损坏保护与并发写入。
import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.js'

const ADMIN = 'test-admin-password-for-announcements'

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
    ADMIN_TOKEN: ADMIN,
    SYNC_TOKEN: 'test-sync-token',
    ACCT_KEY: Buffer.alloc(32, 9).toString('base64'),
  }
}

function req(path, { method = 'GET', body, admin = false, headers = {} } = {}) {
  const h = new Headers(headers)
  if (admin) h.set('X-Auth', ADMIN)
  if (body !== undefined) h.set('Content-Type', 'application/json')
  return new Request('https://example.test' + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function adminPost(env, body) {
  const res = await worker.fetch(req('/api/admin/announcements', { method: 'POST', body, admin: true }), env)
  return { res, data: await res.json() }
}

async function adminGet(env) {
  const res = await worker.fetch(req('/api/admin/announcements', { admin: true }), env)
  return { res, data: await res.json() }
}

async function publicGet(env) {
  const res = await worker.fetch(req('/api/announcements'), env)
  return { res, data: await res.json() }
}

const base = {
  title: '签到规则更新',
  content: '第一行\n第二行：请留意新的签到时间。',
  link: 'https://example.com/share/page?from=kg',
  waitSeconds: 5,
  frequency: 'once',
}

async function createDraft(env, overrides = {}) {
  const { res, data } = await adminPost(env, { action: 'create', ...base, ...overrides })
  assert.equal(res.status, 200, JSON.stringify(data))
  return data.item
}

test('公告：未登录可读取公开列表，默认是空数组；管理接口拒绝未授权访问', async () => {
  const env = makeEnv()
  const pub = await publicGet(env)
  assert.equal(pub.res.status, 200)
  assert.equal(pub.data.ok, true)
  assert.deepEqual(pub.data.items, [])
  assert.equal(pub.res.headers.get('Cache-Control'), 'no-store')

  const res = await worker.fetch(req('/api/admin/announcements'), env)
  assert.equal(res.status, 403)
  const res2 = await worker.fetch(req('/api/admin/announcements', { method: 'POST', body: { action: 'create', ...base } }), env)
  assert.equal(res2.status, 403)
  assert.equal((await adminGet(env)).data.items.length, 0)
})

test('公告：草稿不公开；发布后公开，带发布时间与版本，且不泄漏管理字段', async () => {
  const env = makeEnv()
  const draft = await createDraft(env)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.publishedAt, null)
  assert.equal(draft.rev, 0)
  assert.equal((await publicGet(env)).data.items.length, 0)
  assert.equal((await adminGet(env)).data.items.length, 1)

  const { res, data } = await adminPost(env, { action: 'publish', id: draft.id })
  assert.equal(res.status, 200, JSON.stringify(data))
  assert.equal(data.item.status, 'published')
  assert.equal(data.item.rev, 1)
  assert.ok(!Number.isNaN(Date.parse(data.item.publishedAt)))

  const pub = await publicGet(env)
  assert.equal(pub.data.items.length, 1)
  const item = pub.data.items[0]
  assert.equal(item.title, base.title)
  assert.equal(item.content, base.content)
  assert.equal(item.link, 'https://example.com/share/page?from=kg')
  assert.equal(item.waitSeconds, 5)
  assert.equal(item.frequency, 'once')
  assert.equal(item.rev, 1)
  assert.equal(item.publishedAt, data.item.publishedAt)
  for (const hidden of ['status', 'createdAt', 'updatedAt']) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, hidden), false)
  }

  const logs = JSON.parse(env.STATE.map.get('oplog'))
  assert.match(logs[0].text, /管理员发布公告/)
})

test('公告：标题/正文/链接/阅读时间/频率的服务端校验', async () => {
  const env = makeEnv()
  const bads = [
    [{ ...base, title: '   ' }, /请填写公告标题/],
    [{ ...base, title: '标'.repeat(81) }, /标题最长 80/],
    [{ ...base, content: '  \n ' }, /请填写公告正文/],
    [{ ...base, content: '文'.repeat(4001) }, /正文最长 4000/],
    [{ ...base, waitSeconds: -1 }, /0–60/],
    [{ ...base, waitSeconds: 61 }, /0–60/],
    [{ ...base, waitSeconds: 1.5 }, /0–60/],
    [{ ...base, waitSeconds: 'abc' }, /0–60/],
    [{ ...base, frequency: 'sometimes' }, /展示频率/],
    [{ ...base, link: 'javascript:alert(1)' }, /http:\/\/ 或 https:\/\//],
    [{ ...base, link: 'ftp://example.com/a' }, /http:\/\/ 或 https:\/\//],
    [{ ...base, link: 'https://user:pass@example.com/' }, /账号或口令/],
    [{ ...base, link: 'https://example.com/a b' }, /空格或控制字符/],
    [{ ...base, link: 'not-a-url' }, /格式不正确/],
    [{ ...base, link: 'https://example.com/' + 'a'.repeat(1001) }, /最长 1000/],
  ]
  for (const [body, pattern] of bads) {
    const { res, data } = await adminPost(env, { action: 'create', ...body })
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.match(data.error, pattern)
  }
  assert.equal((await adminGet(env)).data.items.length, 0)

  // 边界值可以保存：80/4000 字、0/60 秒、http 链接；首尾空白被清理，CRLF 归一
  const { res, data } = await adminPost(env, {
    action: 'create',
    title: '  ' + '标'.repeat(80) + '  ',
    content: '  ' + '文'.repeat(4000) + '  ',
    link: 'http://example.com/a',
    waitSeconds: 60,
    frequency: 'always',
  })
  assert.equal(res.status, 200, JSON.stringify(data))
  assert.equal(data.item.title.length, 80)
  assert.equal(data.item.content.length, 4000)
  assert.equal(data.item.link, 'http://example.com/a')
  assert.equal(data.item.waitSeconds, 60)
  assert.equal(data.item.frequency, 'always')
})

test('公告：默认值、空链接、更新已发布公告不改发布时间和版本', async () => {
  const env = makeEnv()
  const { res, data } = await adminPost(env, {
    action: 'create', title: '  只有标题  ', content: '内容\r\n第二行', publish: true,
  })
  assert.equal(res.status, 200, JSON.stringify(data))
  const item = data.item
  assert.equal(item.title, '只有标题')
  assert.equal(item.content, '内容\n第二行')
  assert.equal(item.link, '')
  assert.equal(item.waitSeconds, 5)
  assert.equal(item.frequency, 'once')
  assert.equal(item.status, 'published')
  assert.equal(item.rev, 1)

  const up = await adminPost(env, {
    action: 'update', id: item.id, title: '改后的标题', content: '改后的正文', link: '', waitSeconds: 8, frequency: 'always',
  })
  assert.equal(up.res.status, 200, JSON.stringify(up.data))
  assert.equal(up.data.item.status, 'published')
  assert.equal(up.data.item.rev, 1)
  assert.equal(up.data.item.publishedAt, item.publishedAt)
  assert.equal(up.data.item.waitSeconds, 8)
  assert.equal(up.data.item.frequency, 'always')

  const pub = await publicGet(env)
  assert.equal(pub.data.items.length, 1)
  assert.equal(pub.data.items[0].title, '改后的标题')
  assert.equal(pub.data.items[0].rev, 1)

  // 更新时缺省字段沿用旧值
  const partial = await adminPost(env, { action: 'update', id: item.id, title: '只改标题' })
  assert.equal(partial.res.status, 200, JSON.stringify(partial.data))
  assert.equal(partial.data.item.content, '改后的正文')
  assert.equal(partial.data.item.waitSeconds, 8)
  assert.equal(partial.data.item.frequency, 'always')
})

test('公告：分享链接支持自定义链接介绍，公开接口返回并校验', async () => {
  const env = makeEnv()
  const { res, data } = await adminPost(env, {
    action: 'create', ...base, publish: true, linkIntro: '  点击前往酷安评论区看大家的讨论  ',
  })
  assert.equal(res.status, 200, JSON.stringify(data))
  assert.equal(data.item.linkIntro, '点击前往酷安评论区看大家的讨论')
  let pub = await publicGet(env)
  assert.equal(pub.data.items[0].linkIntro, '点击前往酷安评论区看大家的讨论')
  const adm = await adminGet(env)
  assert.equal(adm.data.limits.linkIntroMax, 100)

  // 没填分享链接却填了链接介绍：服务端拒绝
  for (const body of [
    { action: 'create', title: '无链接', content: '正文', linkIntro: '介绍文字' },
    { action: 'update', id: data.item.id, link: '', linkIntro: '介绍文字' },
    { action: 'create', ...base, linkIntro: '介'.repeat(101) },
  ]) {
    const r = await adminPost(env, body)
    assert.equal(r.res.status, 400, JSON.stringify(r.data))
  }
  const noLink = await adminPost(env, { action: 'create', title: '无链接', content: '正文', linkIntro: '介绍文字' })
  assert.match(noLink.data.error, /填写链接介绍前请先填写分享链接/)
  const tooLong = await adminPost(env, { action: 'create', ...base, linkIntro: '介'.repeat(101) })
  assert.match(tooLong.data.error, /链接介绍最长 100/)

  // 清空链接时自动清掉旧介绍；只清空介绍保留链接也可行
  const clearLink = await adminPost(env, { action: 'update', id: data.item.id, link: '' })
  assert.equal(clearLink.res.status, 200, JSON.stringify(clearLink.data))
  assert.equal(clearLink.data.item.link, '')
  assert.equal(clearLink.data.item.linkIntro, '')
  const relink = await adminPost(env, { action: 'update', id: data.item.id, link: 'https://example.com/a', linkIntro: '新的介绍' })
  assert.equal(relink.data.item.linkIntro, '新的介绍')
  const clearIntro = await adminPost(env, { action: 'update', id: data.item.id, linkIntro: '' })
  assert.equal(clearIntro.res.status, 200, JSON.stringify(clearIntro.data))
  assert.equal(clearIntro.data.item.link, 'https://example.com/a')
  assert.equal(clearIntro.data.item.linkIntro, '')
  pub = await publicGet(env)
  assert.equal(pub.data.items[0].linkIntro, '')
})

test('公告：再次推送递增版本并刷新发布时间；撤回后不再公开，重新发布继续递增版本', async () => {
  const env = makeEnv()
  const item = await createDraft(env, { publish: true, waitSeconds: 0 })
  const first = item.publishedAt
  assert.equal(item.rev, 1)

  await new Promise((r) => setTimeout(r, 5))
  const again = await adminPost(env, { action: 'repush', id: item.id })
  assert.equal(again.res.status, 200)
  assert.equal(again.data.item.rev, 2)
  assert.ok(Date.parse(again.data.item.publishedAt) >= Date.parse(first))
  assert.equal(again.data.item.status, 'published')

  const dup = await adminPost(env, { action: 'publish', id: item.id })
  assert.equal(dup.res.status, 409)
  assert.equal(dup.data.code, 'ann_already_published')

  const off = await adminPost(env, { action: 'unpublish', id: item.id })
  assert.equal(off.res.status, 200)
  assert.equal(off.data.item.status, 'withdrawn')
  assert.equal((await publicGet(env)).data.items.length, 0)
  const noRepush = await adminPost(env, { action: 'repush', id: item.id })
  assert.equal(noRepush.res.status, 400)
  const noUnpub = await adminPost(env, { action: 'unpublish', id: item.id })
  assert.equal(noUnpub.res.status, 400)

  const on = await adminPost(env, { action: 'publish', id: item.id, title: '重新发布并改标题' })
  assert.equal(on.res.status, 200, JSON.stringify(on.data))
  assert.equal(on.data.item.rev, 3)
  assert.equal(on.data.item.title, '重新发布并改标题')
  assert.equal((await publicGet(env)).data.items[0].rev, 3)

  const del = await adminPost(env, { action: 'delete', id: item.id })
  assert.equal(del.res.status, 200)
  assert.equal(del.data.items.length, 0)
  assert.equal((await publicGet(env)).data.items.length, 0)
  assert.equal((await adminPost(env, { action: 'delete', id: item.id })).res.status, 404)
  assert.equal((await adminPost(env, { action: 'update', id: item.id, title: 'x' })).res.status, 404)
  assert.equal((await adminPost(env, { action: 'publish', id: item.id })).res.status, 404)
  assert.equal((await adminPost(env, { action: 'what', id: item.id })).res.status, 400)
  assert.equal((await adminPost(env, { action: 'update' })).res.status, 400)
})

test('公告：公开列表只含已发布，按发布时间倒序，并兼容脏条目', async () => {
  const env = makeEnv()
  const a = await createDraft(env, { title: '较早', publish: true })
  await new Promise((r) => setTimeout(r, 5))
  const b = await createDraft(env, { title: '较新', publish: true })
  const c = await createDraft(env, { title: '草稿不出现' })
  const stored = JSON.parse(env.STATE.map.get('announcements'))
  stored.items.push(null, { id: 'broken' }, { id: 'weird', title: '旧数据', content: 'x', link: 'javascript:alert(1)', status: 'published', publishedAt: new Date().toISOString(), waitSeconds: 999, frequency: 'other', rev: 'x' })
  env.STATE.map.set('announcements', JSON.stringify(stored))
  const pub = await publicGet(env)
  assert.equal(pub.res.status, 200)
  const ids = pub.data.items.map((x) => x.id)
  assert.deepEqual(ids, ['weird', b.id, a.id])
  assert.equal(pub.data.items[0].waitSeconds, 60)
  assert.equal(pub.data.items[0].frequency, 'once')
  assert.equal(pub.data.items[0].link, '', '服务端也要剔除不安全的旧链接')
  assert.ok(!ids.includes(c.id))
  const adm = (await adminGet(env)).data
  assert.ok(adm.items.every((x) => x && typeof x === 'object'), '管理列表不返回 null 脏条目')
})

test('公告：KV 损坏时公开读取返回明确 500，管理写入不会覆盖损坏数据', async () => {
  const env = makeEnv()
  env.STATE.map.set('announcements', '{broken json')
  const pub = await publicGet(env)
  assert.equal(pub.res.status, 500)
  assert.match(pub.data.error, /公告数据解析失败/)
  const adm = await adminGet(env)
  assert.equal(adm.res.status, 500)
  assert.match(adm.data.error, /公告数据解析失败/)

  const write = await adminPost(env, { action: 'create', ...base })
  assert.equal(write.res.status, 500)
  assert.match(write.data.error, /公告数据解析失败/)
  assert.equal(env.STATE.map.get('announcements'), '{broken json')

  env.STATE.map.set('announcements', JSON.stringify({ items: 'not-array' }))
  const shape = await publicGet(env)
  assert.equal(shape.res.status, 500)
  assert.match(shape.data.error, /公告数据格式异常/)
})

test('公告：最多 50 条；超过后创建返回 409 且不写入', async () => {
  const env = makeEnv()
  const items = Array.from({ length: 50 }, (_, i) => ({
    id: 'ann_' + i, ...base, title: '公告 ' + i, status: 'draft', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), publishedAt: null, rev: 0,
  }))
  env.STATE.map.set('announcements', JSON.stringify({ items, updatedAt: null }))
  const { res, data } = await adminPost(env, { action: 'create', ...base })
  assert.equal(res.status, 409)
  assert.equal(data.code, 'ann_limit')
  assert.equal(JSON.parse(env.STATE.map.get('announcements')).items.length, 50)
  // 已有条目仍可更新/删除
  assert.equal((await adminPost(env, { action: 'update', id: 'ann_0', title: '可更新' })).res.status, 200)
  assert.equal((await adminPost(env, { action: 'delete', id: 'ann_0' })).res.status, 200)
})

test('公告：并发创建由独立锁串行化，不会丢更新，锁会被释放', async () => {
  const env = makeEnv()
  const [a, b] = await Promise.all([
    adminPost(env, { action: 'create', ...base, title: '并发 A' }),
    adminPost(env, { action: 'create', ...base, title: '并发 B' }),
  ])
  assert.equal(a.res.status, 200, JSON.stringify(a.data))
  assert.equal(b.res.status, 200, JSON.stringify(b.data))
  const list = (await adminGet(env)).data.items
  assert.deepEqual(list.map((x) => x.title).sort(), ['并发 A', '并发 B'])
  assert.equal(env.STATE.map.has('ann:lock'), false)
})

test('公告：管理接口只接受 GET/POST，公开接口只接受 GET；坏 JSON 请求体返回 400', async () => {
  const env = makeEnv()
  const del = await worker.fetch(req('/api/admin/announcements', { method: 'DELETE', admin: true }), env)
  assert.equal(del.status, 405)
  const post = await worker.fetch(req('/api/announcements', { method: 'POST', body: {} }), env)
  assert.equal(post.status, 405)
  const raw = new Request('https://example.test/api/admin/announcements', {
    method: 'POST',
    headers: { 'X-Auth': ADMIN, 'Content-Type': 'application/json' },
    body: '{oops',
  })
  const res = await worker.fetch(raw, env)
  assert.equal(res.status, 400)
})
