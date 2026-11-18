'use strict';

/**
 * 模拟数据初始化脚本（可重复执行，执行前清空业务表）
 * 运行：node scripts/seed.js
 * 注意：以下全部为虚构的演示数据，不对应任何真实企业或真实交易。
 */

const { db, transaction } = require('../src/db');
const { recalculateAllocations } = require('../src/allocation');

function dateOffset(days) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const PRODUCTS = [
  ['P001', '温度控制模块', 'TCM-200', '用于环境温度采集与控制的成品板'],
  ['P002', '电机驱动板', 'MDB-480', '直流电机驱动控制板'],
  ['P003', '无线传感节点', 'WSN-110', '带无线传输的传感器采集节点'],
  ['P004', '电源适配模块', 'PAM-050', '工业设备电源转换模块'],
  ['P005', '工业连接器组件', 'ICA-024', '多针连接器装配组件'],
];

// code, name, spec, unit, safety_stock, 期初实物库存
const MATERIALS = [
  ['M001', 'PCB空板 A', 'FR4 双层 100x80', 'pcs', 50, 320],
  ['M002', '主控芯片 MCU-32', 'LQFP-48', 'pcs', 100, 180],
  ['M003', '温度传感器 TS18', 'TO-92', 'pcs', 60, 240],
  ['M004', '贴片电阻 10K', '0603', 'pcs', 500, 3000],
  ['M005', '贴片电容 100nF', '0603', 'pcs', 500, 4200],
  ['M006', '电机驱动芯片 DRV88', 'HTSSOP-28', 'pcs', 40, 35],
  ['M007', '接线端子 2P', '5.08mm', 'pcs', 200, 260],
  ['M008', '无线模组 WiFi-01', '2.4G', 'pcs', 30, 42],
  ['M009', '电源芯片 LM2596', 'TO-263', 'pcs', 50, 120],
  ['M010', '电解电容 470uF', '10x12mm', 'pcs', 150, 400],
  ['M011', '连接器外壳 CONN-H', '24P', 'pcs', 100, 150],
  ['M012', '金属插针 PIN-40', '2.54mm', 'pcs', 400, 80],
  ['M013', '螺丝 M3x8', '不锈钢', 'pcs', 300, 900],
];

// 产品编码 → [[物料编码, 单位用量, 损耗率], ...]
const BOM = {
  P001: [['M001', 1, 0], ['M002', 1, 0.01], ['M003', 2, 0.01], ['M004', 6, 0.02], ['M005', 8, 0.02], ['M007', 1, 0], ['M013', 2, 0.01]],
  P002: [['M001', 1, 0], ['M006', 2, 0.01], ['M004', 10, 0.02], ['M005', 12, 0.02], ['M007', 2, 0], ['M010', 2, 0.01]],
  P003: [['M001', 1, 0], ['M008', 1, 0.01], ['M002', 1, 0.01], ['M004', 8, 0.02], ['M005', 10, 0.02]],
  P004: [['M001', 1, 0], ['M009', 1, 0.01], ['M010', 4, 0.01], ['M005', 6, 0.02], ['M007', 2, 0]],
  P005: [['M011', 2, 0.01], ['M012', 1, 0.01], ['M013', 4, 0.02]],
};

// 订单号, 客户, 产品, 数量, 状态, 下单偏移, 交期偏移, 备注
const ORDERS = [
  ['SO-2026-000', '华东智造科技（模拟）', 'P001', 20, 'completed', -20, -10, '模拟历史订单：已按期交付'],
  ['SO-2026-001', '华东智造科技（模拟）', 'P001', 80, 'confirmed', -10, 5, '模拟订单：常规补货'],
  ['SO-2026-002', '华南自动化（模拟）', 'P002', 60, 'confirmed', -9, 3, '模拟订单：驱动板批次'],
  ['SO-2026-003', '北方仪器厂（模拟）', 'P003', 50, 'in_progress', -8, 2, '模拟订单：已投产'],
  ['SO-2026-004', '华东智造科技（模拟）', 'P004', 40, 'confirmed', -6, 8, '模拟订单：电源模块'],
  ['SO-2026-005', '西部电子（模拟）', 'P005', 100, 'confirmed', -5, 6, '模拟订单：连接器组件'],
  ['SO-2026-006', '华南自动化（模拟）', 'P001', 30, 'draft', -2, 12, '模拟订单：草稿待确认'],
  ['SO-2026-007', '北方仪器厂（模拟）', 'P003', 25, 'confirmed', -3, 1, '模拟订单：急单，与003争用无线模组'],
  ['SO-2026-008', '某展示客户（模拟）', 'P005', 20, 'cancelled', -12, -1, '模拟订单：客户取消'],
];

// 订单号 → [计划日期偏移, 负责人, 进度, 延期原因, 备注]
const PLANS = {
  'SO-2026-000': [-11, '张伟', 100, '', '模拟：已按期交付'],
  'SO-2026-001': [4, '张伟', 60, '', '模拟：贴片工序进行中'],
  'SO-2026-002': [3, '李娜', 45, '贴片电容缺料', '模拟：待料停工'],
  'SO-2026-003': [2, '王强', 80, '', '模拟：进入测试阶段'],
  'SO-2026-004': [7, '张伟', 20, '', '模拟：排产准备'],
  'SO-2026-005': [10, '陈静', 0, '连接器外壳来料延迟', '模拟：供应商延期'],
  'SO-2026-006': [12, '', 0, '', '模拟：草稿尚未安排'],
  'SO-2026-007': [1, '王强', 30, '', '模拟：急单优先'],
  'SO-2026-008': [-1, '陈静', 0, '', '模拟：订单已取消，计划作废'],
};

function clearAll() {
  const tables = [
    'allocations', 'events', 'idempotency', 'inventory_transactions',
    'delivery_plans', 'orders', 'bom', 'inventory', 'materials', 'products',
  ];
  for (const t of tables) db.exec(`DELETE FROM ${t}`);
  db.exec("DELETE FROM sqlite_sequence WHERE name IN ('products','materials','bom','orders','delivery_plans','inventory_transactions','allocations','events')");
}

function seed() {
  transaction(() => {
    clearAll();

    const productId = {};
    const insertProduct = db.prepare('INSERT INTO products (code,name,spec,description) VALUES (?,?,?,?)');
    for (const [code, name, spec, desc] of PRODUCTS) {
      const r = insertProduct.run(code, name, spec, `${desc}（模拟数据）`);
      productId[code] = Number(r.lastInsertRowid);
    }

    const materialId = {};
    const insertMaterial = db.prepare(
      'INSERT INTO materials (code,name,spec,unit,safety_stock) VALUES (?,?,?,?,?)'
    );
    const insertInv = db.prepare('INSERT INTO inventory (material_id,on_hand) VALUES (?,?)');
    const insertTx = db.prepare(
      `INSERT INTO inventory_transactions (material_id,tx_type,qty,ref_type,ref_id,note,created_at)
       VALUES (?,'in',?,'init','SEED',?,?)`
    );
    for (const [code, name, spec, unit, safety, onHand] of MATERIALS) {
      const r = insertMaterial.run(code, name, spec, unit, safety);
      const id = Number(r.lastInsertRowid);
      materialId[code] = id;
      insertInv.run(id, onHand);
      // M006 的期初为 15，另有 20 的模拟采购入库，合计实物库存 35，保证台账可核对
      const openingQty = code === 'M006' ? onHand - 20 : onHand;
      insertTx.run(id, openingQty, '期初库存入库（模拟数据）', dateOffset(-15));
    }
    // 追加一笔模拟采购入库，展示流水连续性
    insertTx.run(materialId['M006'], 20, '模拟采购入库：驱动芯片补货', dateOffset(-4));

    const insertBom = db.prepare(
      'INSERT INTO bom (product_id,material_id,usage_qty,scrap_rate) VALUES (?,?,?,?)'
    );
    for (const [pcode, lines] of Object.entries(BOM)) {
      for (const [mcode, usage, scrap] of lines) {
        insertBom.run(productId[pcode], materialId[mcode], usage, scrap);
      }
    }

    const insertOrder = db.prepare(
      `INSERT INTO orders (order_no,customer,product_id,quantity,status,order_date,due_date,note)
       VALUES (?,?,?,?,?,?,?,?)`
    );
    const insertPlan = db.prepare(
      `INSERT INTO delivery_plans (order_id,plan_date,owner,progress,status,delay_reason,note)
       VALUES (?,?,?,?,?,?,?)`
    );
    const insertEvent = db.prepare(
      `INSERT INTO events (order_id,action,detail,created_at) VALUES (?,?,?,?)`
    );
    for (const [no, customer, pcode, qty, status, od, dd, note] of ORDERS) {
      const r = insertOrder.run(no, customer, productId[pcode], qty, status,
        dateOffset(od), dateOffset(dd), note);
      const oid = Number(r.lastInsertRowid);
      const [pd, owner, progress, reason, pnote] = PLANS[no];
      const planStatus = progress >= 100 ? 'done' : reason ? 'delayed' : 'pending';
      insertPlan.run(oid, dateOffset(pd), owner, progress, planStatus, reason, `${pnote}（模拟数据）`);

      // 历史模拟订单的操作留痕，便于演示审计追溯
      insertEvent.run(oid, 'create', `创建订单 ${no}（模拟数据）`, dateOffset(od));
      if (['confirmed', 'in_progress', 'completed'].includes(status))
        insertEvent.run(oid, 'status:confirmed', '草稿 → 已确认（模拟数据）', dateOffset(od + 1));
      if (['in_progress', 'completed'].includes(status))
        insertEvent.run(oid, 'status:in_progress', '已确认 → 生产中（模拟数据）', dateOffset(od + 2));
      if (status === 'completed')
        insertEvent.run(oid, 'status:completed', '生产中 → 已完成（模拟数据）', dateOffset(-10));
      if (status === 'cancelled')
        insertEvent.run(oid, 'status:cancelled', '草稿 → 已取消（模拟数据）', dateOffset(-11));
    }

    // 已完成的历史模拟订单：按 BOM 生成出库流水并扣减实物库存，
    // 保证「期初入库 + 采购入库 - 完成出库 = 当前实物库存」可核对。
    const productCodeById = Object.fromEntries(Object.entries(productId).map(([code, id]) => [id, code]));
    const completed = db.prepare("SELECT * FROM orders WHERE status='completed'").all();
    const decInv = db.prepare(
      `UPDATE inventory SET on_hand=?,updated_at=datetime('now','localtime') WHERE material_id=?`
    );
    const outTx = db.prepare(
      `INSERT INTO inventory_transactions (material_id,tx_type,qty,ref_type,ref_id,note,created_at)
       VALUES (?,'out',?,'order',?,'订单完成出库（模拟历史订单）',?)`
    );
    for (const order of completed) {
      const pcode = productCodeById[order.product_id];
      for (const [mcode, usage, scrap] of BOM[pcode]) {
        const qty = Math.ceil(order.quantity * usage * (1 + scrap) - 1e-9);
        const inv = db.prepare('SELECT on_hand FROM inventory WHERE material_id=?').get(materialId[mcode]);
        const next = Math.max(0, Number(inv.on_hand) - qty);
        decInv.run(next, materialId[mcode]);
        outTx.run(materialId[mcode], qty, order.order_no, dateOffset(-11));
      }
    }

    recalculateAllocations(db);
  });

  const orders = db.prepare('SELECT COUNT(*) c FROM orders').get().c;
  const allocs = db.prepare('SELECT COUNT(*) c FROM allocations').get().c;
  const short = db.prepare('SELECT COUNT(*) c FROM allocations WHERE shortage_qty>0').get().c;
  console.log('[模拟数据] 初始化完成：');
  console.log(`  产品 ${PRODUCTS.length} 条 / 物料 ${MATERIALS.length} 条 / BOM ${Object.values(BOM).flat().length} 条`);
  console.log(`  订单 ${orders} 条 / 占用明细 ${allocs} 条 / 缺料明细 ${short} 条`);
  console.log('  交付计划、库存流水、看板数据均已生成。');
}

if (require.main === module) seed();
module.exports = { seed, PRODUCTS, MATERIALS, BOM, ORDERS, PLANS };
