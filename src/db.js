'use strict';

/**
 * 数据库层：基于 Node.js 内置 node:sqlite，零第三方依赖。
 * 所有表结构在此集中定义，启动时自动建表（幂等）。
 */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'manufacturing.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA journal_mode = WAL');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  spec        TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS materials (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  spec         TEXT NOT NULL DEFAULT '',
  unit         TEXT NOT NULL DEFAULT 'pcs',
  safety_stock INTEGER NOT NULL DEFAULT 0 CHECK(safety_stock >= 0),
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS bom (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  usage_qty   REAL NOT NULL CHECK(usage_qty > 0),
  scrap_rate  REAL NOT NULL DEFAULT 0 CHECK(scrap_rate >= 0 AND scrap_rate < 1),
  UNIQUE(product_id, material_id)
);

CREATE TABLE IF NOT EXISTS inventory (
  material_id INTEGER PRIMARY KEY REFERENCES materials(id) ON DELETE CASCADE,
  on_hand     INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS inventory_transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  tx_type     TEXT NOT NULL CHECK(tx_type IN ('in','out','adjust')),
  qty         INTEGER NOT NULL,
  ref_type    TEXT NOT NULL DEFAULT '',
  ref_id      TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no    TEXT NOT NULL UNIQUE,
  customer    TEXT NOT NULL,
  product_id  INTEGER NOT NULL REFERENCES products(id),
  quantity    INTEGER NOT NULL CHECK(quantity > 0),
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK(status IN ('draft','confirmed','in_progress','completed','cancelled')),
  order_date  TEXT NOT NULL,
  due_date    TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  -- 乐观锁版本号：写操作携带版本，过期版本拒绝，避免覆盖他人修改
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS delivery_plans (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id     INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  plan_date    TEXT NOT NULL,
  owner        TEXT NOT NULL DEFAULT '',
  progress     INTEGER NOT NULL DEFAULT 0 CHECK(progress >= 0 AND progress <= 100),
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK(status IN ('pending','in_progress','done','delayed')),
  delay_reason TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 派生表：订单物料占用。任何订单/BOM/库存变更后全量重算，禁止手工直接写入。
CREATE TABLE IF NOT EXISTS allocations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  material_id   INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  required_qty  INTEGER NOT NULL,
  allocated_qty INTEGER NOT NULL,
  shortage_qty  INTEGER NOT NULL,
  UNIQUE(order_id, material_id)
);

-- 订单操作审计：记录创建/编辑/状态流转/进度更新等关键动作
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  action     TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 幂等结果：同一 Idempotency-Key + 相同请求指纹直接返回原结果，防止重复提交
CREATE TABLE IF NOT EXISTS idempotency (
  key         TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_bom_product   ON bom(product_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_alloc_order   ON allocations(order_id);
CREATE INDEX IF NOT EXISTS idx_tx_material   ON inventory_transactions(material_id);
`;

db.exec(SCHEMA);

// 存量数据库迁移：v1.0 初始表没有 version 列，此处幂等补齐，保证升级不丢数据。
const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
if (!orderColumns.includes('version')) {
  db.exec('ALTER TABLE orders ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_events_order ON events(order_id)');

/** 使用事务执行一组操作，异常时回滚。 */
function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** 确保物料存在库存行（新增物料时调用）。 */
function ensureInventoryRow(materialId) {
  db.prepare('INSERT OR IGNORE INTO inventory (material_id, on_hand) VALUES (?, 0)').run(materialId);
}

module.exports = { db, DB_PATH, transaction, ensureInventoryRow };
