'use strict';

/**
 * 自动化测试：node --test scripts/test.js
 * 分两层：
 *  1) allocate() 纯计算单元测试（需求、占用、缺料、进位、优先级）
 *  2) handleApi() 集成测试（重复提交、修改、取消、入库、完成出库、非法流转、导出）
 *  3) 工程能力测试（幂等键、乐观锁、操作审计、CSV 公式注入防护）
 * 测试使用独立临时数据库，不污染演示数据。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

process.env.DB_PATH = path.join(os.tmpdir(), `wb-mrp-test-${process.pid}.db`);

const { allocate } = require('../src/allocation');
const { handleApi } = require('../src/api');
const { seed } = require('./seed');

// handleApi(method, path, query, body) —— 写操作显式传空 query
const post = (p, body, headers) => handleApi('POST', p, {}, body, headers || {});
const put = (p, body, headers) => handleApi('PUT', p, {}, body, headers || {});

const order = (id, no, qty, due, status = 'confirmed', product = 1) => ({
  id, order_no: no, product_id: product, quantity: qty,
  order_date: '2026-01-01', due_date: due, status,
});

/* ---------------- 单元测试：纯计算引擎 ---------------- */

test('T01 正常订单：库存充足时全额分配且无缺料', () => {
  const r = allocate({
    orders: [order(1, 'A', 10, '2026-01-10')],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 2, scrap_rate: 0 }] },
    onHand: { 1: 100 },
  });
  assert.equal(r.allocations.length, 1);
  assert.equal(r.allocations[0].required_qty, 20);
  assert.equal(r.allocations[0].allocated_qty, 20);
  assert.equal(r.allocations[0].shortage_qty, 0);
  assert.equal(r.available.get(1), 80);
});

test('T02 缺料订单：不足部分计入缺料量', () => {
  const r = allocate({
    orders: [order(1, 'A', 10, '2026-01-10')],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 2, scrap_rate: 0 }] },
    onHand: { 1: 5 },
  });
  assert.equal(r.allocations[0].required_qty, 20);
  assert.equal(r.allocations[0].allocated_qty, 5);
  assert.equal(r.allocations[0].shortage_qty, 15);
  assert.equal(r.shortages.length, 1);
});

test('T03 多订单不重复占用同一份库存（EDD 优先级）', () => {
  const r = allocate({
    orders: [
      order(2, 'B', 10, '2026-01-11'),
      order(1, 'A', 10, '2026-01-10'),
    ],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 2, scrap_rate: 0 }] },
    onHand: { 1: 30 },
  });
  assert.deepEqual(r.orderedOrderIds, [1, 2]);
  const a = r.allocations.find((x) => x.order_id === 1);
  const b = r.allocations.find((x) => x.order_id === 2);
  assert.equal(a.allocated_qty, 20);
  assert.equal(b.allocated_qty, 10);
  assert.equal(b.shortage_qty, 10);
  assert.equal(a.allocated_qty + b.allocated_qty, 30, '占用总量不得超过实物库存');
});

test('T04 浮点进位：100 × 0.1 应为 10 而非 11', () => {
  const r = allocate({
    orders: [order(1, 'A', 100, '2026-01-10')],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 0.1, scrap_rate: 0 }] },
    onHand: { 1: 100 },
  });
  assert.equal(r.allocations[0].required_qty, 10);
});

test('T05 损耗率参与毛需求计算', () => {
  const r = allocate({
    orders: [order(1, 'A', 100, '2026-01-10')],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 1, scrap_rate: 0.02 }] },
    onHand: { 1: 200 },
  });
  assert.equal(r.allocations[0].required_qty, 102);
});

test('T06 草稿/已完成/取消订单不参与占用', () => {
  const r = allocate({
    orders: [
      order(1, 'A', 10, '2026-01-10', 'draft'),
      order(2, 'B', 10, '2026-01-10', 'completed'),
      order(3, 'C', 10, '2026-01-10', 'cancelled'),
    ],
    bomByProduct: { 1: [{ material_id: 1, usage_qty: 1, scrap_rate: 0 }] },
    onHand: { 1: 100 },
  });
  assert.equal(r.allocations.length, 0);
});

/* ---------------- 集成测试：API 与状态流转 ---------------- */

seed();

test('T07 重复提交订单号被拒绝（409）', () => {
  assert.throws(
    () => post('/api/orders', {
      order_no: 'SO-2026-001', customer: '重复客户', product_id: 1,
      quantity: 1, order_date: '2026-11-16', due_date: '2026-11-30',
    }),
    (err) => err.status === 409 && /重复提交/.test(err.message)
  );
});

test('T08 新建草稿不占用库存，确认后生成占用', () => {
  const created = post('/api/orders', {
    order_no: 'TEST-NEW-001', customer: '测试客户（模拟）', product_id: 1,
    quantity: 10, order_date: '2026-11-16', due_date: '2026-11-30',
  });
  assert.equal(created.status, 'draft');
  assert.equal(handleApi('GET', '/api/requirements', { order_id: String(created.id) }).length, 0);

  post(`/api/orders/${created.id}/status`, { status: 'confirmed' });
  const reqs = handleApi('GET', '/api/requirements', { order_id: String(created.id) });
  assert.ok(reqs.length > 0, '确认后应生成占用明细');
  const m1 = reqs.find((r) => r.material_code === 'M001');
  assert.equal(m1.required_qty, 10, 'M001 用量为 1，10 台应需 10 件');
  global.__testOrderId = created.id;
});

test('T09 修改订单数量后占用按新数量重算', () => {
  const id = global.__testOrderId;
  const current = handleApi('GET', `/api/orders/${id}`);
  put(`/api/orders/${id}`, {
    customer: current.customer, product_id: current.product_id, quantity: 20,
    order_date: current.order_date, due_date: current.due_date, note: current.note,
  });
  const m1 = handleApi('GET', '/api/requirements', { order_id: String(id) })
    .find((r) => r.material_code === 'M001');
  assert.equal(m1.required_qty, 20, '数量改为 20 后毛需求应同步翻倍');
});

test('T10 取消订单释放全部占用', () => {
  const id = global.__testOrderId;
  post(`/api/orders/${id}/status`, { status: 'cancelled' });
  assert.equal(handleApi('GET', '/api/requirements', { order_id: String(id) }).length, 0);
});

test('T11 采购入库后缺料总量下降', () => {
  const before = handleApi('GET', '/api/mrp/summary').totalShortageQty;
  assert.ok(before > 0);
  post('/api/transactions', {
    material_id: 6, tx_type: 'in', qty: 100, note: '模拟测试：驱动芯片紧急补货',
  });
  const after = handleApi('GET', '/api/mrp/summary').totalShortageQty;
  assert.ok(after < before, `入库后缺料应下降：${before} -> ${after}`);
});

test('T12 订单完成按实际占用出库并扣减库存', () => {
  const created = post('/api/orders', {
    order_no: 'TEST-DONE-001', customer: '测试客户（模拟）', product_id: 3,
    quantity: 5, order_date: '2026-11-16', due_date: '2026-11-20',
  });
  const id = created.id;
  post(`/api/orders/${id}/status`, { status: 'confirmed' });
  const beforeReqs = handleApi('GET', '/api/requirements', { order_id: String(id) });
  const beforeInv = handleApi('GET', '/api/inventory');
  const target = beforeReqs[0];
  const beforeOnHand = beforeInv.find((x) => x.id === target.material_id).on_hand;
  const allocated = target.allocated_qty;

  post(`/api/orders/${id}/status`, { status: 'in_progress' });
  post(`/api/orders/${id}/status`, { status: 'completed' });

  const afterOnHand = handleApi('GET', '/api/inventory')
    .find((x) => x.id === target.material_id).on_hand;
  assert.equal(afterOnHand, beforeOnHand - allocated, '完成后应按实际占用量扣减实物库存');
  const logs = handleApi('GET', '/api/transactions', { ref_id: String(id) });
  assert.ok(logs.some((l) => l.tx_type === 'out'), '应留下出库流水');
  assert.equal(handleApi('GET', '/api/requirements', { order_id: String(id) }).length, 0);
});

test('T13 非法状态流转被拒绝（400）', () => {
  assert.throws(
    () => post(`/api/orders/${global.__testOrderId}/status`, { status: 'confirmed' }),
    (err) => err.status === 400 && /不允许/.test(err.message)
  );
});

test('T14 占用总量收敛性：任意物料已分配量不超过实物库存', () => {
  const inv = handleApi('GET', '/api/inventory');
  for (const item of inv) {
    assert.ok(
      item.allocated <= item.on_hand,
      `${item.code} 已占用 ${item.allocated} 不得超过实物库存 ${item.on_hand}`
    );
    assert.equal(item.available, item.on_hand - item.allocated);
  }
});

test('T15 CSV 导出包含中文表头与 BOM 头', () => {
  const csv = handleApi('GET', '/api/export/orders').__csv;
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('订单号') && csv.includes('延期原因'));
});

/* ---------------- 工程能力测试：幂等 / 乐观锁 / 审计 / 导出安全 ---------------- */

test('T16 幂等键：同键同请求重复提交只产生一次库存变动', () => {
  const before = handleApi('GET', '/api/inventory').find((x) => x.id === 4).on_hand;
  const body = { material_id: 4, tx_type: 'in', qty: 7, note: '幂等测试' };
  const headers = { 'Idempotency-Key': 'idem-tx-001' };
  const first = post('/api/transactions', body, headers);
  const second = post('/api/transactions', body, headers);
  assert.equal(second.id, first.id, '重放应返回首次保存的结果');
  const after = handleApi('GET', '/api/inventory').find((x) => x.id === 4).on_hand;
  assert.equal(after, before + 7, '不得重复入库');
});

test('T17 幂等键冲突：同键不同请求被拒绝（409）', () => {
  assert.throws(
    () => post('/api/transactions', { material_id: 4, tx_type: 'in', qty: 99, note: '不同请求' },
      { 'Idempotency-Key': 'idem-tx-001' }),
    (err) => err.status === 409 && /幂等键冲突/.test(err.message)
  );
});

test('T18 乐观锁：过期版本被拒绝，成功流转后版本递增', () => {
  const created = post('/api/orders', {
    order_no: 'TEST-VER-001', customer: '版本测试（模拟）', product_id: 1,
    quantity: 5, order_date: '2026-11-16', due_date: '2026-11-30',
  });
  assert.equal(created.version, 1);
  const id = created.id;
  const confirmed = post(`/api/orders/${id}/status`, { status: 'confirmed', version: 1 });
  assert.equal(confirmed.version, 2);

  assert.throws(
    () => post(`/api/orders/${id}/status`, { status: 'in_progress', version: 1 }),
    (err) => err.status === 409 && /已被修改/.test(err.message)
  );
  const producing = post(`/api/orders/${id}/status`, { status: 'in_progress', version: 2 });
  assert.equal(producing.version, 3);
  global.__versionTestOrderId = id;
});

test('T19 订单操作审计：创建与状态流转均留下记录', () => {
  const events = handleApi('GET', '/api/events', { order_id: String(global.__versionTestOrderId) });
  const actions = events.map((e) => e.action);
  assert.ok(actions.includes('create'));
  assert.ok(actions.includes('status:confirmed'));
  assert.ok(actions.includes('status:in_progress'));
});

test('T20 CSV 公式注入防护：危险开头的单元格被转义', () => {
  post('/api/products', { code: '=HYPERLINK("x")', name: '公式注入测试（模拟）' });
  const csv = handleApi('GET', '/api/export/products').__csv;
  assert.ok(csv.includes("'=HYPERLINK"), '应以单引号开头，避免 Excel 执行公式');
});

test.after(() => {
  const { db } = require('../src/db');
  try { db.close(); } catch { /* ignore */ }
  for (const suffix of ['', '-wal', '-shm']) {
    const p = process.env.DB_PATH + suffix;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
});
