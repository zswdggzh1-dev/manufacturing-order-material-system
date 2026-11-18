'use strict';

/**
 * 物料需求与库存占用引擎
 * ---------------------------------------------------------------
 * allocate() 为纯计算函数，不依赖数据库，便于单元测试。
 * recalculateAllocations() 负责把计算结果全量写回 allocations 表。
 *
 * 核心约束：同一份实物库存只能被一个订单占用一次。
 * 做法：先按 EDD（交期→下单日→订单号）排序，再逐单逐料扣减剩余可用库存。
 */

const ACTIVE_STATUSES = ['confirmed', 'in_progress'];

function toMap(input) {
  if (input instanceof Map) return input;
  return new Map(Object.entries(input || {}).map(([k, v]) => [Number(k), v]));
}

/**
 * @param {Object} input
 * @param {Array}  input.orders       [{id, order_no, product_id, quantity, order_date, due_date, status}]
 * @param {Map|Obj} input.bomByProduct product_id -> [{material_id, usage_qty, scrap_rate}]
 * @param {Map|Obj} input.onHand       material_id -> 实物库存数量
 * @returns {{allocations:Array, available:Map, shortages:Array, summary:Object, orderedOrderIds:number[]}}
 */
function allocate({ orders = [], bomByProduct, onHand }) {
  const bomMap = toMap(bomByProduct);
  const handMap = toMap(onHand);

  const active = orders.filter((o) => ACTIVE_STATUSES.includes(o.status));
  active.sort(
    (a, b) =>
      String(a.due_date).localeCompare(String(b.due_date)) ||
      String(a.order_date).localeCompare(String(b.order_date)) ||
      String(a.order_no).localeCompare(String(b.order_no))
  );

  // 剩余可用库存 = 实物库存 − 已分配给前面订单的量
  const remaining = new Map();
  for (const [mid, qty] of handMap) remaining.set(Number(mid), Number(qty));

  const allocations = [];

  for (const order of active) {
    const lines = bomMap.get(Number(order.product_id)) || [];

    // 同一订单内按物料聚合（防御性：BOM 理论上不允许重复物料）
    const requiredByMaterial = new Map();
    for (const line of lines) {
      const mid = Number(line.material_id);
      const raw =
        Number(order.quantity) *
        Number(line.usage_qty) *
        (1 + Number(line.scrap_rate || 0));
      // 减去极小值规避 100*0.1=10.000000000000002 被错误进位为 11
      const qty = Math.max(0, Math.ceil(raw - 1e-9));
      requiredByMaterial.set(mid, (requiredByMaterial.get(mid) || 0) + qty);
    }

    for (const [materialId, requiredQty] of requiredByMaterial) {
      const left = Math.max(0, remaining.get(materialId) ?? 0);
      const allocatedQty = Math.min(left, requiredQty);
      remaining.set(materialId, left - allocatedQty);
      allocations.push({
        order_id: Number(order.id),
        material_id: materialId,
        required_qty: requiredQty,
        allocated_qty: allocatedQty,
        shortage_qty: requiredQty - allocatedQty,
      });
    }
  }

  const shortages = allocations.filter((a) => a.shortage_qty > 0);
  const summary = {
    activeOrderCount: active.length,
    requirementLineCount: allocations.length,
    shortageLineCount: shortages.length,
    totalShortageQty: shortages.reduce((sum, a) => sum + a.shortage_qty, 0),
  };

  return {
    allocations,
    available: remaining,
    shortages,
    summary,
    orderedOrderIds: active.map((o) => Number(o.id)),
  };
}

/** 从数据库读取当前快照，重算并覆盖 allocations 表。 */
function recalculateAllocations(db) {
  const orders = db
    .prepare(
      'SELECT id, order_no, product_id, quantity, order_date, due_date, status FROM orders'
    )
    .all();
  const bomRows = db
    .prepare('SELECT product_id, material_id, usage_qty, scrap_rate FROM bom')
    .all();
  const invRows = db.prepare('SELECT material_id, on_hand FROM inventory').all();

  const bomByProduct = new Map();
  for (const row of bomRows) {
    if (!bomByProduct.has(row.product_id)) bomByProduct.set(row.product_id, []);
    bomByProduct.get(row.product_id).push(row);
  }
  const onHand = new Map(invRows.map((r) => [r.material_id, r.on_hand]));

  const plan = allocate({ orders, bomByProduct, onHand });

  db.exec('DELETE FROM allocations');
  const insert = db.prepare(
    `INSERT INTO allocations
       (order_id, material_id, required_qty, allocated_qty, shortage_qty)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (const a of plan.allocations) {
    insert.run(a.order_id, a.material_id, a.required_qty, a.allocated_qty, a.shortage_qty);
  }
  return plan;
}

module.exports = { allocate, recalculateAllocations, ACTIVE_STATUSES };
