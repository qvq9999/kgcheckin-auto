// 测试用的 D1 替身：用 Node 内置 node:sqlite（SQLite 方言与 D1 一致）执行真实 SQL，
// 这样混合存储里的 SQL（建表、ON CONFLICT、条件抢锁、batch 事务）都能在本地被测到。
import { DatabaseSync } from 'node:sqlite'

export class MockD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:')
    this.queries = 0
    this.rowWrites = 0
    this.batches = 0
    this.ddl = 0
  }
  prepare(sql) {
    return new MockStmt(this, sql, [])
  }
  async exec(sql) {
    this.queries += 1
    this.db.exec(sql)
    return { count: 0, duration: 0 }
  }
  async batch(stmts) {
    this.queries += 1
    this.batches += 1
    const out = []
    this.db.exec('BEGIN')
    try {
      for (const s of stmts) out.push(s._exec())
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return out
  }
  // 测试辅助：直接查库
  rows(sql, ...params) {
    return this.db.prepare(sql).all(...params).map((r) => ({ ...r }))
  }
  meta(key) {
    const r = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)
    return r ? r.value : null
  }
}

class MockStmt {
  constructor(d1, sql, params) {
    this.d1 = d1
    this.sql = sql
    this.params = params
  }
  bind(...params) {
    return new MockStmt(this.d1, this.sql, params)
  }
  _exec() {
    if (/^\s*CREATE\s+(TABLE|INDEX)/i.test(this.sql)) this.d1.ddl += 1
    const s = this.d1.db.prepare(this.sql)
    if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(this.sql)) {
      const results = s.all(...this.params).map((r) => ({ ...r }))
      return { success: true, results, meta: { changes: 0, rows_read: results.length } }
    }
    const r = s.run(...this.params)
    const changes = Number(r.changes) || 0
    this.d1.rowWrites += changes
    return { success: true, results: [], meta: { changes, last_row_id: Number(r.lastInsertRowid) || 0 } }
  }
  async first(col) {
    const s = this.d1.db.prepare(this.sql)
    const row = s.get(...this.params)
    if (!row) return null
    if (col !== undefined) return row[col] ?? null
    return { ...row }
  }
  async all() {
    return this._exec()
  }
  async run() {
    return this._exec()
  }
}