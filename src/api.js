'use strict';

/**
 * 业务 API 层：路由解析、参数校验、状态流转、看板聚合与导出。
 * 所有写操作在事务中完成，并在必要时触发占用全量重算。
 */

const crypto = require('node:crypto');
const { db, transaction, ensureInventoryRow } = require('./db');
const { recalculateAllocations } = require('./allocation');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

const ORDER_STATUS_LABEL = {
  draft: '草稿',
  confirmed: '已确认',
  in_progress: '生产中',
  completed: '已完成',
  cancelled: '已取消',
};
const ALLOWED_TRANSITION = {
  draft: ['confirmed', 'cancelled'],
  confirmed: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || String(body[f]).trim() === '') {
      fail(400, `缺少必填字段：${f}`);
    }
  }
}
function positiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(400, `${name} 必须为正整数`);
  return n;
}
function nonNegativeInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) fail(400, `${name} 必须为非负整数`);
  return n;
}
function validDate(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || Number.isNaN(Date.parse(value))) {
    fail(400, `${name} 格式应为 YYYY-MM-DD`);
  }
  return String(value);
}
function exists(table, id) {
  return !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
}
function obj(row) {
  return row ? { ...row } : null;
}

/* ------------------------------------------------------------------ */
/* 工程能力：审计 / 乐观锁 / 幂等                                       */
/* ------------------------------------------------------------------ */

/** 记录订单关键操作，detail 为对象时自动序列化为 JSON 文本。 */
function logEvent(orderId, action, detail = '') {
  db.prepare('INSERT INTO events (order_id,action,detail) VALUES (?,?,?)').run(
    orderId,
    action,
    typeof detail === 'string' ? detail : JSON.stringify(detail)
  );
}

/** 若调用方携带 version，则校验是否为最新；不携带则跳过（兼容内部脚本）。 */
function checkVersion(orderId, body) {
  if (body.version === undefined || body.version === null || body.version === '') return;
  const expected = Number(body.version);
  if (!Number.isInteger(expected) || expected < 1) fail(400, 'version 必须为正整数');
  const current = db.prepare('SELECT version FROM orders WHERE id=?').get(orderId);
  if (!current) fail(404, '订单不存在');
  if (expected !== current.version)
    fail(409, `订单已被修改（当前 v${current.version}，你持有 v${expected}），请刷新后重试`);
}
function bumpVersion(orderId) {
  db.prepare('UPDATE orders SET version = version + 1 WHERE id=?').run(orderId);
}

/** 稳定序列化，保证同一请求的指纹与对象键顺序无关。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
function requestFingerprint(method, pathname, body) {
  return crypto
    .createHash('sha256')
    .update(`${method}|${pathname}|${stableStringify(body || {})}`)
    .digest('hex');
}

/** 写操作幂等包装：同键同内容复用结果；同键不同内容拒绝。 */
function withIdempotency(headers, method, pathname, body, executor) {
  const key = headers && (headers['idempotency-key'] || headers['Idempotency-Key']);
  if (!key) return executor();
  const fingerprint = requestFingerprint(method, pathname, body);
  const hit = db.prepare('SELECT fingerprint,response FROM idempotency WHERE key=?').get(key);
  if (hit) {
    if (hit.fingerprint !== fingerprint) fail(409, '幂等键冲突：相同键对应了不同的请求内容');
    return JSON.parse(hit.response);
  }
  const result = executor();
  db.prepare('INSERT OR IGNORE INTO idempotency (key,fingerprint,response) VALUES (?,?,?)')
    .run(String(key), fingerprint, JSON.stringify(result));
  return JSON.parse(db.prepare('SELECT response FROM idempotency WHERE key=?').get(String(key)).response);
}

function listEvents(query) {
  const where = query.order_id ? 'WHERE order_id=?' : '';
  const args = query.order_id ? [query.order_id] : [];
  return db
    .prepare(
      `SELECT e.*, o.order_no FROM events e LEFT JOIN orders o ON o.id=e.order_id
       ${where} ORDER BY e.id DESC LIMIT 300`
    )
    .all(...args)
    .map(obj);
}

/* ------------------------------------------------------------------ */
/* 基础资料：产品 / 物料 / BOM                                          */
/* ------------------------------------------------------------------ */

function listProducts() {
  return db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM bom b WHERE b.product_id=p.id) AS bom_lines
         FROM products p ORDER BY p.code`
    )
    .all()
    .map(obj);
}
function createProduct(body) {
  requireFields(body, ['code', 'name']);
  if (db.prepare('SELECT 1 FROM products WHERE code=?').get(body.code)) fail(409, '产品编码已存在');
  const info = db
    .prepare('INSERT INTO products (code,name,spec,description) VALUES (?,?,?,?)')
    .run(body.code, body.name, body.spec || '', body.description || '');
  return obj(db.prepare('SELECT * FROM products WHERE id=?').get(info.lastInsertRowid));
}
function updateProduct(id, body) {
  if (!exists('products', id)) fail(404, '产品不存在');
  requireFields(body, ['code', 'name']);
  const dup = db.prepare('SELECT 1 FROM products WHERE code=? AND id<>?').get(body.code, id);
  if (dup) fail(409, '产品编码已存在');
  db.prepare('UPDATE products SET code=?,name=?,spec=?,description=? WHERE id=?').run(
    body.code, body.name, body.spec || '', body.description || '', id
  );
  return obj(db.prepare('SELECT * FROM products WHERE id=?').get(id));
}
function deleteProduct(id) {
  if (!exists('products', id)) fail(404, '产品不存在');
  if (db.prepare('SELECT 1 FROM orders WHERE product_id=? LIMIT 1').get(id))
    fail(400, '该产品已被订单引用，不可删除');
  transaction(() => {
    db.prepare('DELETE FROM bom WHERE product_id=?').run(id);
    db.prepare('DELETE FROM products WHERE id=?').run(id);
    recalculateAllocations(db);
  });
  return { deleted: id };
}

function listMaterials() {
  return db.prepare('SELECT * FROM materials ORDER BY code').all().map(obj);
}
function createMaterial(body) {
  requireFields(body, ['code', 'name']);
  if (db.prepare('SELECT 1 FROM materials WHERE code=?').get(body.code)) fail(409, '物料编码已存在');
  const info = transaction(() => {
    const r = db
      .prepare('INSERT INTO materials (code,name,spec,unit,safety_stock) VALUES (?,?,?,?,?)')
      .run(body.code, body.name, body.spec || '', body.unit || 'pcs',
        nonNegativeInt(body.safety_stock ?? 0, '安全库存'));
    const id = Number(r.lastInsertRowid);
    ensureInventoryRow(id);
    return id;
  });
  return obj(db.prepare('SELECT * FROM materials WHERE id=?').get(info));
}
function updateMaterial(id, body) {
  if (!exists('materials', id)) fail(404, '物料不存在');
  requireFields(body, ['code', 'name']);
  const dup = db.prepare('SELECT 1 FROM materials WHERE code=? AND id<>?').get(body.code, id);
  if (dup) fail(409, '物料编码已存在');
  db.prepare('UPDATE materials SET code=?,name=?,spec=?,unit=?,safety_stock=? WHERE id=?').run(
    body.code, body.name, body.spec || '', body.unit || 'pcs',
    nonNegativeInt(body.safety_stock ?? 0, '安全库存'), id
  );
  return obj(db.prepare('SELECT * FROM materials WHERE id=?').get(id));
}
function deleteMaterial(id) {
  if (!exists('materials', id)) fail(404, '物料不存在');
  if (db.prepare('SELECT 1 FROM bom WHERE material_id=? LIMIT 1').get(id))
    fail(400, '该物料已被 BOM 引用，不可删除');
  if (db.prepare('SELECT 1 FROM inventory_transactions WHERE material_id=? LIMIT 1').get(id))
    fail(400, '该物料存在出入库流水，不可删除（审计留痕）');
  transaction(() => {
    db.prepare('DELETE FROM inventory WHERE material_id=?').run(id);
    db.prepare('DELETE FROM materials WHERE id=?').run(id);
    recalculateAllocations(db);
  });
  return { deleted: id };
}

function listBom(query) {
  const where = query.product_id ? 'WHERE b.product_id=?' : '';
  const args = query.product_id ? [query.product_id] : [];
  return db
    .prepare(
      `SELECT b.*, p.name AS product_name, p.code AS product_code,
              m.name AS material_name, m.code AS material_code, m.unit
         FROM bom b
         JOIN products p ON p.id=b.product_id
         JOIN materials m ON m.id=b.material_id
         ${where} ORDER BY p.code, m.code`
    )
    .all(...args)
    .map(obj);
}
function createBom(body) {
  requireFields(body, ['product_id', 'material_id', 'usage_qty']);
  const productId = positiveInt(body.product_id, '产品');
  const materialId = positiveInt(body.material_id, '物料');
  if (!exists('products', productId)) fail(400, '产品不存在');
  if (!exists('materials', materialId)) fail(400, '物料不存在');
  const usage = Number(body.usage_qty);
  if (!(usage > 0)) fail(400, '单位用量必须大于 0');
  const scrap = Number(body.scrap_rate ?? 0);
  if (scrap < 0 || scrap >= 1) fail(400, '损耗率需满足 0 ≤ 损耗率 < 1');
  if (db.prepare('SELECT 1 FROM bom WHERE product_id=? AND material_id=?').get(productId, materialId))
    fail(409, '该产品的 BOM 中已包含此物料');
  const info = transaction(() => {
    const r = db
      .prepare('INSERT INTO bom (product_id,material_id,usage_qty,scrap_rate) VALUES (?,?,?,?)')
      .run(productId, materialId, usage, scrap);
    recalculateAllocations(db);
    return r.lastInsertRowid;
  });
  return obj(db.prepare('SELECT * FROM bom WHERE id=?').get(info));
}
function updateBom(id, body) {
  if (!exists('bom', id)) fail(404, 'BOM 行不存在');
  const usage = Number(body.usage_qty);
  if (!(usage > 0)) fail(400, '单位用量必须大于 0');
  const scrap = Number(body.scrap_rate ?? 0);
  if (scrap < 0 || scrap >= 1) fail(400, '损耗率需满足 0 ≤ 损耗率 < 1');
  transaction(() => {
    db.prepare('UPDATE bom SET usage_qty=?,scrap_rate=? WHERE id=?').run(usage, scrap, id);
    recalculateAllocations(db);
  });
  return obj(db.prepare('SELECT * FROM bom WHERE id=?').get(id));
}
function deleteBom(id) {
  if (!exists('bom', id)) fail(404, 'BOM 行不存在');
  transaction(() => {
    db.prepare('DELETE FROM bom WHERE id=?').run(id);
    recalculateAllocations(db);
  });
  return { deleted: id };
}

/* ------------------------------------------------------------------ */
/* 订单                                                                */
/* ------------------------------------------------------------------ */

function ordersView(whereSql = '', args = []) {
  return db
    .prepare(
      `SELECT o.*, p.name AS product_name, p.code AS product_code,
              pl.owner AS plan_owner, pl.plan_date, pl.progress, pl.status AS plan_status,
              pl.delay_reason,
              (SELECT COALESCE(SUM(shortage_qty),0) FROM allocations a WHERE a.order_id=o.id) AS shortage_qty,
              (SELECT COUNT(*) FROM allocations a WHERE a.order_id=o.id AND a.shortage_qty>0) AS shortage_lines
         FROM orders o
         JOIN products p ON p.id=o.product_id
         LEFT JOIN delivery_plans pl ON pl.order_id=o.id
         ${whereSql}
         ORDER BY o.due_date, o.order_no`
    )
    .all(...args)
    .map(obj);
}
function listOrders(query) {
  const clauses = [];
  const args = [];
  if (query.status) { clauses.push('o.status=?'); args.push(query.status); }
  if (query.customer) { clauses.push('o.customer LIKE ?'); args.push(`%${query.customer}%`); }
  if (query.keyword) {
    clauses.push('(o.order_no LIKE ? OR p.name LIKE ? OR p.code LIKE ?)');
    const k = `%${query.keyword}%`;
    args.push(k, k, k);
  }
  return ordersView(clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', args);
}
function getOrder(id) {
  const rows = ordersView('WHERE o.id=?', [id]);
  if (!rows.length) fail(404, '订单不存在');
  return rows[0];
}
function createOrder(body) {
  requireFields(body, ['order_no', 'customer', 'product_id', 'quantity', 'order_date', 'due_date']);
  const productId = positiveInt(body.product_id, '产品');
  if (!exists('products', productId)) fail(400, '产品不存在');
  const quantity = positiveInt(body.quantity, '订单数量');
  const orderDate = validDate(body.order_date, '下单日期');
  const dueDate = validDate(body.due_date, '交期');
  if (dueDate < orderDate) fail(400, '交期不能早于下单日期');
  if (db.prepare('SELECT 1 FROM orders WHERE order_no=?').get(body.order_no))
    fail(409, `订单号 ${body.order_no} 已存在，请勿重复提交`);

  const id = transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO orders (order_no,customer,product_id,quantity,status,order_date,due_date,note)
         VALUES (?,?,?,?,?,?,?,?)`
      )
      .run(body.order_no, body.customer, productId, quantity, 'draft', orderDate, dueDate, body.note || '');
    const newId = Number(r.lastInsertRowid);
    // 订单创建即生成默认交付计划，便于后续跟踪
    db.prepare(
      `INSERT INTO delivery_plans (order_id,plan_date,owner,progress,status,note)
       VALUES (?,?,?,0,'pending','')`
    ).run(newId, dueDate, body.owner || '');
    logEvent(newId, 'create', { order_no: body.order_no, customer: body.customer, quantity });
    recalculateAllocations(db);
    return newId;
  });
  return getOrder(id);
}
function updateOrder(id, body) {
  const current = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  if (!current) fail(404, '订单不存在');
  checkVersion(id, body);
  if (['completed', 'cancelled'].includes(current.status))
    fail(400, '已完成或已取消的订单不可修改');
  requireFields(body, ['customer', 'product_id', 'quantity', 'order_date', 'due_date']);
  const productId = positiveInt(body.product_id, '产品');
  if (!exists('products', productId)) fail(400, '产品不存在');
  const quantity = positiveInt(body.quantity, '订单数量');
  const orderDate = validDate(body.order_date, '下单日期');
  const dueDate = validDate(body.due_date, '交期');
  if (dueDate < orderDate) fail(400, '交期不能早于下单日期');

  transaction(() => {
    db.prepare(
      `UPDATE orders SET customer=?,product_id=?,quantity=?,order_date=?,due_date=?,note=?,
              updated_at=datetime('now','localtime') WHERE id=?`
    ).run(body.customer, productId, quantity, orderDate, dueDate, body.note || '', id);
    bumpVersion(id);
    logEvent(id, 'edit', {
      数量: `${current.quantity} → ${quantity}`,
      产品: `${current.product_id} → ${productId}`,
      交期: `${current.due_date} → ${dueDate}`,
    });
    recalculateAllocations(db);
  });
  return getOrder(id);
}
function changeOrderStatus(id, body) {
  const target = body.status;
  if (!ORDER_STATUS_LABEL[target]) fail(400, '未知的目标状态');
  const current = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  if (!current) fail(404, '订单不存在');
  checkVersion(id, body);
  if (!ALLOWED_TRANSITION[current.status].includes(target))
    fail(400, `不允许从「${ORDER_STATUS_LABEL[current.status]}」变更为「${ORDER_STATUS_LABEL[target]}」`);

  transaction(() => {
    if (target === 'completed') {
      // 按实际占用量出库：缺料部分不会被凭空消耗
      const allocs = db
        .prepare('SELECT material_id,allocated_qty FROM allocations WHERE order_id=?')
        .all(id);
      const dec = db.prepare(
        `UPDATE inventory SET on_hand=?,updated_at=datetime('now','localtime') WHERE material_id=?`
      );
      const log = db.prepare(
        `INSERT INTO inventory_transactions (material_id,tx_type,qty,ref_type,ref_id,note)
         VALUES (?,'out',?,'order',?,'订单完成出库')`
      );
      for (const a of allocs) {
        if (a.allocated_qty <= 0) continue;
        const inv = db.prepare('SELECT on_hand FROM inventory WHERE material_id=?').get(a.material_id);
        const next = Math.max(0, Number(inv?.on_hand || 0) - a.allocated_qty);
        dec.run(next, a.material_id);
        log.run(a.material_id, a.allocated_qty, String(id));
      }
      db.prepare(
        `UPDATE delivery_plans SET progress=100,status='done',updated_at=datetime('now','localtime')
         WHERE order_id=?`
      ).run(id);
    }
    db.prepare(
      `UPDATE orders SET status=?,updated_at=datetime('now','localtime') WHERE id=?`
    ).run(target, id);
    bumpVersion(id);
    logEvent(id, `status:${target}`,
      `${ORDER_STATUS_LABEL[current.status]} → ${ORDER_STATUS_LABEL[target]}`);
    recalculateAllocations(db);
  });
  return getOrder(id);
}
function deleteOrder(id) {
  if (!exists('orders', id)) fail(404, '订单不存在');
  const s = db.prepare('SELECT status FROM orders WHERE id=?').get(id).status;
  if (s !== 'draft') fail(400, '仅草稿订单可删除；其他状态请使用取消');
  transaction(() => {
    db.prepare('DELETE FROM orders WHERE id=?').run(id);
    recalculateAllocations(db);
  });
  return { deleted: id };
}

/* ------------------------------------------------------------------ */
/* 库存与流水                                                          */
/* ------------------------------------------------------------------ */

function listInventory() {
  return db
    .prepare(
      `SELECT m.id, m.code, m.name, m.spec, m.unit, m.safety_stock,
              COALESCE(i.on_hand,0) AS on_hand,
              COALESCE(a.allocated,0) AS allocated,
              COALESCE(i.on_hand,0) - COALESCE(a.allocated,0) AS available
         FROM materials m
         LEFT JOIN inventory i ON i.material_id=m.id
         LEFT JOIN (SELECT material_id,SUM(allocated_qty) AS allocated FROM allocations GROUP BY material_id) a
                ON a.material_id=m.id
        ORDER BY m.code`
    )
    .all()
    .map((r) => ({ ...r, low_stock: r.safety_stock > 0 && r.available < r.safety_stock }));
}
function listTransactions(query) {
  const clauses = [];
  const args = [];
  if (query.material_id) { clauses.push('t.material_id=?'); args.push(query.material_id); }
  if (query.tx_type) { clauses.push('t.tx_type=?'); args.push(query.tx_type); }
  if (query.ref_id) { clauses.push('t.ref_id=?'); args.push(query.ref_id); }
  return db
    .prepare(
      `SELECT t.*, m.code AS material_code, m.name AS material_name, m.unit
         FROM inventory_transactions t JOIN materials m ON m.id=t.material_id
         ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
        ORDER BY t.id DESC LIMIT 500`
    )
    .all(...args)
    .map(obj);
}
function createTransaction(body) {
  requireFields(body, ['material_id', 'tx_type', 'qty']);
  const materialId = positiveInt(body.material_id, '物料');
  if (!exists('materials', materialId)) fail(400, '物料不存在');
  const type = body.tx_type;
  if (!['in', 'out', 'adjust'].includes(type)) fail(400, '流水类型应为 in / out / adjust');
  const qty = nonNegativeInt(body.qty, '数量');
  if ((type === 'in' || type === 'out') && qty === 0) fail(400, '入库/出库数量必须大于 0');

  transaction(() => {
    ensureInventoryRow(materialId);
    const inv = db.prepare('SELECT on_hand FROM inventory WHERE material_id=?').get(materialId);
    const current = Number(inv.on_hand);
    let next;
    if (type === 'in') next = current + qty;
    else if (type === 'out') {
      if (qty > current)
        fail(400, `实物库存不足：当前 ${current}，无法出库 ${qty}`);
      next = current - qty;
    } else next = qty; // adjust：盘点后设为绝对值

    db.prepare(
      `UPDATE inventory SET on_hand=?,updated_at=datetime('now','localtime') WHERE material_id=?`
    ).run(next, materialId);
    db.prepare(
      `INSERT INTO inventory_transactions (material_id,tx_type,qty,ref_type,ref_id,note)
       VALUES (?,?,?,?,?,?)`
    ).run(materialId, type, qty, body.ref_type || '', String(body.ref_id || ''), body.note || '');
    recalculateAllocations(db);
  });
  return listTransactions({ material_id: String(materialId) })[0];
}

/* ------------------------------------------------------------------ */
/* 需求、占用与缺料                                                    */
/* ------------------------------------------------------------------ */

function listRequirements(query) {
  const where = query.order_id ? 'WHERE a.order_id=?' : '';
  const args = query.order_id ? [query.order_id] : [];
  return db
    .prepare(
      `SELECT a.*, o.order_no, o.customer, o.due_date, o.status AS order_status,
              p.name AS product_name, p.code AS product_code,
              m.code AS material_code, m.name AS material_name, m.unit, m.safety_stock,
              COALESCE(i.on_hand,0) AS on_hand
         FROM allocations a
         JOIN orders o ON o.id=a.order_id
         JOIN products p ON p.id=o.product_id
         JOIN materials m ON m.id=a.material_id
         LEFT JOIN inventory i ON i.material_id=a.material_id
         ${where}
        ORDER BY o.due_date, o.order_no, m.code`
    )
    .all(...args)
    .map(obj);
}
function listShortages() {
  return listRequirements({}).filter((r) => r.shortage_qty > 0);
}
function mrpSummary() {
  const byMaterial = db
    .prepare(
      `SELECT a.material_id, m.code, m.name, m.unit,
              SUM(a.required_qty) AS required_qty,
              SUM(a.allocated_qty) AS allocated_qty,
              SUM(a.shortage_qty) AS shortage_qty
         FROM allocations a JOIN materials m ON m.id=a.material_id
        GROUP BY a.material_id ORDER BY shortage_qty DESC, m.code`
    )
    .all()
    .map(obj);
  return {
    byMaterial,
    totalShortageQty: byMaterial.reduce((s, r) => s + r.shortage_qty, 0),
    shortageMaterials: byMaterial.filter((r) => r.shortage_qty > 0).length,
  };
}

/* ------------------------------------------------------------------ */
/* 交付计划                                                            */
/* ------------------------------------------------------------------ */

function listPlans() {
  return db
    .prepare(
      `SELECT pl.*, o.order_no, o.customer, o.due_date, o.status AS order_status,
              o.quantity, p.name AS product_name
         FROM delivery_plans pl
         JOIN orders o ON o.id=pl.order_id
         JOIN products p ON p.id=o.product_id
        ORDER BY pl.plan_date, o.order_no`
    )
    .all()
    .map(obj);
}
function updatePlan(orderId, body) {
  if (!exists('orders', orderId)) fail(404, '订单不存在');
  checkVersion(orderId, body);
  const planDate = validDate(body.plan_date, '计划交付日期');
  const progress = nonNegativeInt(body.progress, '进度');
  if (progress > 100) fail(400, '进度不能超过 100');
  const delayReason = body.delay_reason || '';

  // 状态由进度与日期自动判定，避免人工填错
  let status;
  if (progress >= 100) status = 'done';
  else if (delayReason.trim()) status = 'delayed';
  else if (planDate < new Date().toISOString().slice(0, 10)) status = 'delayed';
  else if (progress > 0) status = 'in_progress';
  else status = 'pending';

  transaction(() => {
    db.prepare(
      `UPDATE delivery_plans SET plan_date=?,owner=?,progress=?,delay_reason=?,note=?,status=?,
              updated_at=datetime('now','localtime') WHERE order_id=?`
    ).run(planDate, body.owner || '', progress, delayReason, body.note || '', status, orderId);
    bumpVersion(orderId);
    logEvent(orderId, 'progress', { 进度: `${progress}%`, 延期原因: delayReason || '无' });
  });
  return listPlans().find((p) => p.order_id === orderId);
}

/* ------------------------------------------------------------------ */
/* 看板                                                                */
/* ------------------------------------------------------------------ */

function dashboard() {
  const orders = db.prepare('SELECT * FROM orders').all();
  const plans = listPlans();
  const inv = listInventory();
  const shortages = listShortages();
  const summary = mrpSummary();

  const ordersByStatus = {};
  for (const key of Object.keys(ORDER_STATUS_LABEL)) ordersByStatus[key] = 0;
  for (const o of orders) ordersByStatus[o.status]++;

  const plansByStatus = { pending: 0, in_progress: 0, done: 0, delayed: 0 };
  for (const p of plans) plansByStatus[p.status]++;

  const donePlans = plans.filter((p) => p.status === 'done');
  const onTimeDone = donePlans.filter((p) => p.plan_date <= p.due_date).length;
  const avgProgress = plans.length
    ? Math.round(plans.reduce((s, p) => s + p.progress, 0) / plans.length)
    : 0;

  const delayReasonMap = {};
  for (const p of plans) {
    if (p.status === 'delayed' && p.delay_reason.trim()) {
      delayReasonMap[p.delay_reason.trim()] = (delayReasonMap[p.delay_reason.trim()] || 0) + 1;
    }
  }
  const delayReasons = Object.entries(delayReasonMap)
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);

  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const alerts = [];

  const shortByOrder = {};
  for (const s of shortages) {
    if (!shortByOrder[s.order_id])
      shortByOrder[s.order_id] = { order_no: s.order_no, lines: 0, qty: 0 };
    shortByOrder[s.order_id].lines++;
    shortByOrder[s.order_id].qty += s.shortage_qty;
  }
  for (const item of Object.values(shortByOrder))
    alerts.push({ level: 'high', text: `订单 ${item.order_no} 存在 ${item.lines} 项缺料，合计缺 ${item.qty} 件` });

  for (const p of plans) {
    if (p.status === 'delayed')
      alerts.push({ level: 'high', text: `订单 ${p.order_no} 交付已延期${p.delay_reason ? `：${p.delay_reason}` : ''}` });
    else if (p.due_date <= soon && p.progress < 100 && ['confirmed', 'in_progress'].includes(p.order_status))
      alerts.push({ level: 'medium', text: `订单 ${p.order_no} 临近交期（${p.due_date}），当前进度 ${p.progress}%` });
  }
  for (const m of inv) {
    if (m.low_stock)
      alerts.push({ level: 'medium', text: `物料 ${m.code} ${m.name} 可用库存 ${m.available}，低于安全库存 ${m.safety_stock}` });
  }

  return {
    orderTotal: orders.length,
    ordersByStatus,
    completionRate: orders.length ? Math.round((ordersByStatus.completed / orders.length) * 100) : 0,
    planTotal: plans.length,
    plansByStatus,
    onTimeDone,
    delayedCount: plansByStatus.delayed,
    avgProgress,
    shortageLines: shortages.length,
    shortageQty: summary.totalShortageQty,
    shortageMaterials: summary.shortageMaterials,
    delayReasons,
    topShortages: summary.byMaterial.filter((r) => r.shortage_qty > 0).slice(0, 6),
    alerts: alerts.slice(0, 20),
  };
}

/* ------------------------------------------------------------------ */
/* 导出 CSV                                                            */
/* ------------------------------------------------------------------ */

const EXPORT_DEFS = {
  orders: {
    sql: `SELECT o.order_no AS 订单号,o.customer AS 客户,p.code AS 产品编码,p.name AS 产品名称,
                 o.quantity AS 数量,o.status AS 状态,o.order_date AS 下单日期,o.due_date AS 交期,
                 pl.plan_date AS 计划交付日,pl.owner AS 负责人,pl.progress AS 进度,
                 o.version AS 版本,pl.delay_reason AS 延期原因
            FROM orders o JOIN products p ON p.id=o.product_id
            LEFT JOIN delivery_plans pl ON pl.order_id=o.id ORDER BY o.order_no`,
  },
  inventory: {
    sql: `SELECT m.code AS 物料编码,m.name AS 物料名称,m.spec AS 规格,m.unit AS 单位,
                 m.safety_stock AS 安全库存,COALESCE(i.on_hand,0) AS 实物库存,
                 COALESCE(a.allocated,0) AS 已占用,COALESCE(i.on_hand,0)-COALESCE(a.allocated,0) AS 可用
            FROM materials m LEFT JOIN inventory i ON i.material_id=m.id
            LEFT JOIN (SELECT material_id,SUM(allocated_qty) allocated FROM allocations GROUP BY material_id) a
              ON a.material_id=m.id ORDER BY m.code`,
  },
  shortages: {
    sql: `SELECT o.order_no AS 订单号,o.customer AS 客户,o.due_date AS 交期,
                 m.code AS 物料编码,m.name AS 物料名称,m.unit AS 单位,
                 a.required_qty AS 需求量,a.allocated_qty AS 已分配,a.shortage_qty AS 缺料量
            FROM allocations a JOIN orders o ON o.id=a.order_id
            JOIN materials m ON m.id=a.material_id
           WHERE a.shortage_qty>0 ORDER BY o.due_date,o.order_no,m.code`,
  },
  transactions: {
    sql: `SELECT t.id AS 流水号,m.code AS 物料编码,m.name AS 物料名称,t.tx_type AS 类型,
                 t.qty AS 数量,t.ref_type AS 关联类型,t.ref_id AS 关联编号,t.note AS 备注,t.created_at AS 时间
            FROM inventory_transactions t JOIN materials m ON m.id=t.material_id ORDER BY t.id DESC`,
  },
  products: { sql: `SELECT code AS 产品编码,name AS 产品名称,spec AS 规格,description AS 描述 FROM products ORDER BY code` },
  materials: {
    sql: `SELECT code AS 物料编码,name AS 物料名称,spec AS 规格,unit AS 单位,safety_stock AS 安全库存
            FROM materials ORDER BY code`,
  },
  bom: {
    sql: `SELECT p.code AS 产品编码,p.name AS 产品名称,m.code AS 物料编码,m.name AS 物料名称,
                 b.usage_qty AS 单位用量,b.scrap_rate AS 损耗率
            FROM bom b JOIN products p ON p.id=b.product_id JOIN materials m ON m.id=b.material_id
           ORDER BY p.code,m.code`,
  },
  events: {
    sql: `SELECT e.id AS 审计号,COALESCE(o.order_no,'') AS 订单号,e.action AS 动作,
                 e.detail AS 变更详情,e.created_at AS 时间
            FROM events e LEFT JOIN orders o ON o.id=e.order_id ORDER BY e.id DESC`,
  },
};

/** CSV 公式注入防护：以 = + @ 或 "-非数字" 开头的单元格前置单引号。 */
function escCsv(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+@]/.test(s) || (/^-/.test(s) && !/^-\d+(\.\d+)?$/.test(s))) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function exportCsv(type) {
  const def = EXPORT_DEFS[type];
  if (!def) fail(404, '不支持的导出类型');
  const rows = db.prepare(def.sql).all();
  if (!rows.length) return '\uFEFF(无数据)\n';
  const headers = Object.keys(rows[0]);
  const lines = [headers.map(escCsv).join(','), ...rows.map((r) => headers.map((h) => escCsv(r[h])).join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function dispatchApi(method, pathname, query = {}, body = {}) {
  const m = method.toUpperCase();

  if (pathname === '/api/meta' && m === 'GET')
    return {
      app: '模拟制造业订单与物料管理小系统',
      version: 'v1.0 首版',
      dataNature: '全部业务数据为模拟数据',
      scope: ['基础资料', '订单', '库存', '需求与缺料', '交付计划', '看板', '查询导出'],
      excluded: ['完整ERP/MES', '自动排产', '多级BOM', '财务成本', '权限审批'],
      runtime: `Node ${process.version} + 内置 SQLite`,
    };

  if (pathname === '/api/reset' && m === 'POST') {
    require('../scripts/seed').seed();
    return { ok: true, message: '已重置为初始模拟数据' };
  }

  if (pathname === '/api/bootstrap' && m === 'GET')
    return {
      meta: handleApi('GET', '/api/meta'),
      products: listProducts(),
      materials: listMaterials(),
      bom: listBom({}),
      orders: listOrders({}),
      inventory: listInventory(),
      transactions: listTransactions({}),
      requirements: listRequirements({}),
      shortages: listShortages(),
      plans: listPlans(),
      events: listEvents({}),
      summary: mrpSummary(),
      dashboard: dashboard(),
    };

  if (pathname === '/api/events' && m === 'GET') return listEvents(query);
  if (pathname === '/api/dashboard' && m === 'GET') return dashboard();
  if (pathname === '/api/requirements' && m === 'GET') return listRequirements(query);
  if (pathname === '/api/shortages' && m === 'GET') return listShortages();
  if (pathname === '/api/mrp/summary' && m === 'GET') return mrpSummary();
  if (pathname === '/api/inventory' && m === 'GET') return listInventory();
  if (pathname === '/api/transactions' && m === 'GET') return listTransactions(query);
  if (pathname === '/api/transactions' && m === 'POST') return createTransaction(body);

  let match;
  if (pathname === '/api/products' && m === 'GET') return listProducts();
  if (pathname === '/api/products' && m === 'POST') return createProduct(body);
  if ((match = pathname.match(/^\/api\/products\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'PUT') return updateProduct(id, body);
    if (m === 'DELETE') return deleteProduct(id);
  }

  if (pathname === '/api/materials' && m === 'GET') return listMaterials();
  if (pathname === '/api/materials' && m === 'POST') return createMaterial(body);
  if ((match = pathname.match(/^\/api\/materials\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'PUT') return updateMaterial(id, body);
    if (m === 'DELETE') return deleteMaterial(id);
  }

  if (pathname === '/api/bom' && m === 'GET') return listBom(query);
  if (pathname === '/api/bom' && m === 'POST') return createBom(body);
  if ((match = pathname.match(/^\/api\/bom\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'PUT') return updateBom(id, body);
    if (m === 'DELETE') return deleteBom(id);
  }

  if (pathname === '/api/orders' && m === 'GET') return listOrders(query);
  if (pathname === '/api/orders' && m === 'POST') return createOrder(body);
  if ((match = pathname.match(/^\/api\/orders\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'GET') return getOrder(id);
    if (m === 'PUT') return updateOrder(id, body);
    if (m === 'DELETE') return deleteOrder(id);
  }
  if ((match = pathname.match(/^\/api\/orders\/(\d+)\/status$/)) && m === 'POST')
    return changeOrderStatus(Number(match[1]), body);

  if (pathname === '/api/plans' && m === 'GET') return listPlans();
  if ((match = pathname.match(/^\/api\/plans\/order\/(\d+)$/)) && m === 'PUT')
    return updatePlan(Number(match[1]), body);

  if ((match = pathname.match(/^\/api\/export\/([a-z]+)$/)) && m === 'GET')
    return { __csv: exportCsv(match[1]), __filename: `${match[1]}.csv` };

  fail(404, `未知接口：${m} ${pathname}`);
}

/**
 * 对外入口：写操作包裹幂等校验；GET 与内部 reset 直接分发。
 * headers 由 HTTP 层透传，测试脚本可省略。
 */
function handleApi(method, pathname, query = {}, body = {}, headers = {}) {
  const m = String(method).toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m) || pathname === '/api/reset')
    return dispatchApi(m, pathname, query, body);
  return withIdempotency(headers, m, pathname, body, () => dispatchApi(m, pathname, query, body));
}

module.exports = { handleApi, HttpError, dashboard, recalculateAllocations, listEvents };
