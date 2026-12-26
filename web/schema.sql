-- kgcheckin 混合状态层 D1 表结构（与 src/index.js 里的 D1_SCHEMA_SQL 保持一致）
-- 首次部署前可执行：npx wrangler d1 execute kgcheckin-state --remote --file=schema.sql
-- 不手动执行也可以：Worker 首次访问 D1 时会自动 CREATE TABLE IF NOT EXISTS 并从 KV 迁移旧 accounts/oplog/心跳。
--
-- 留在 Workers KV（STATE）里的：身份会话 gsess:/gsessrev:、一次性扫码凭证 sess:、
-- 管理员口令记录 adminauth、管理员失败锁定 authfail:/authlock:、访客配置 guestcfg、
-- 加号/扫码配额 addday:/addacct:/claimday:、公告 announcements 与 ann:lock。

-- 账号表：一个账号一行，data 是完整账号 JSON（含加密 token、签到/金币进度等）
CREATE TABLE IF NOT EXISTS accounts (
  userid TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  added_at TEXT
);

-- 元数据表：accounts:updatedAt / accounts:source / accounts:lock / cron:lock / cron:beat
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 运行日志表：一行一条，读取时按 id 倒序取最近 120 条，写入时顺手裁剪旧行
CREATE TABLE IF NOT EXISTS oplog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  level TEXT,
  kind TEXT,
  text TEXT,
  meta TEXT
);

INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:updatedAt', '');
INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:source', '');
INSERT OR IGNORE INTO meta(key, value) VALUES ('accounts:lock', '0');
INSERT OR IGNORE INTO meta(key, value) VALUES ('cron:lock', '0');
INSERT OR IGNORE INTO meta(key, value) VALUES ('migrate:kv', '0');