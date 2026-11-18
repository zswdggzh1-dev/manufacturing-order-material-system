'use strict';

/* 单页前端：全部数据来自 /api/bootstrap，写操作后刷新并重新渲染。 */

const state = { view: 'dashboard', data: {}, filters: { reqOrder: '' } };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STATUS_LABEL = {
  draft: '草稿', confirmed: '已确认', in_progress: '生产中', completed: '已完成', cancelled: '已取消',
  pending: '未开始', done: '已完成', delayed: '已延期',
};
const STATUS_CLASS = {
  draft: 'gray', confirmed: 'blue', in_progress: 'amber', completed: 'green', cancelled: 'gray',
  pending: 'gray', done: 'green', delayed: 'red',
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function tag(status) {
  return `<span class="tag ${STATUS_CLASS[status] || 'gray'}">${esc(STATUS_LABEL[status] || status)}</span>`;
}
function num(v) { return Number(v || 0).toLocaleString('zh-CN'); }
function pctBar(v) {
  const n = Number(v || 0);
  const cls = n >= 100 ? 'ok' : n < 30 ? 'warn' : '';
  return `<div class="bar-track"><div class="bar-fill ${cls}" style="width:${n}%"></div></div>`;
}
function tbl(headers, body, emptyText = '暂无数据') {
  return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${body || `<tr><td colspan="${headers.length}" class="empty">${emptyText}</td></tr>`}</tbody></table></div>`;
}
function card(title, content, desc = '', extra = '') {
  return `<section class="card"><div class="card-head"><div><div class="card-title">${title}</div>
    ${desc ? `<div class="card-desc">${desc}</div>` : ''}</div>${extra}</div>${content}</section>`;
}
function kpi(label, value, hint = '', cls = '') {
  return `<div class="kpi ${cls}"><div class="kpi-label">${label}</div>
    <div class="kpi-value">${value}</div><div class="kpi-hint">${hint}</div></div>`;
}
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* -------------------- 数据访问 -------------------- */
async function api(path, { method = 'GET', body, query, idem = false } = {}) {
  const url = new URL(path, location.origin);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== '' && v != null) url.searchParams.set(k, v);
  const headers = { 'Content-Type': 'application/json' };
  // 每次表单提交生成唯一幂等键；网络不确定时重试同一请求不会重复建单/扣料
  if (idem) headers['Idempotency-Key'] = crypto.randomUUID();
  const opts = { method, headers };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (!res.ok) {
    let msg = `请求失败（${res.status}）`;
    try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res.json();
}
async function refresh() {
  state.data = await api('/api/bootstrap');
  render();
}

/* -------------------- 模态表单 -------------------- */
let modalSubmit = null;
function fieldHtml(f, value) {
  const v = value ?? f.value ?? '';
  const ro = f.readonly ? 'readonly' : '';
  const required = f.required ? 'required' : '';
  let input;
  if (f.type === 'select') {
    const opts = (f.options || []).map((o) => {
      const val = typeof o === 'object' ? o.value : o;
      const label = typeof o === 'object' ? o.label : o;
      return `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
    input = `<select name="${f.name}" ${required}>${opts}</select>`;
  } else if (f.type === 'textarea') {
    input = `<textarea name="${f.name}" ${required} ${ro}>${esc(v)}</textarea>`;
  } else {
    const extra = f.type === 'number' ? `step="${f.step || 1}" min="${f.min ?? 0}"` : '';
    input = `<input type="${f.type || 'text'}" name="${f.name}" value="${esc(v)}" ${required} ${ro} ${extra}>`;
  }
  return `<div class="field"><label>${esc(f.label)}${f.hint ? ` · <span class="muted">${esc(f.hint)}</span>` : ''}</label>${input}</div>`;
}
function openModal({ title, fields, values = {}, onSubmit }) {
  $('#modalTitle').textContent = title;
  const form = $('#modalForm');
  form.innerHTML = fields.map((f) => fieldHtml(f, values[f.name])).join('') +
    `<div class="modal-actions"><button type="button" class="btn" data-action="close-modal">取消</button>
     <button type="submit" class="btn primary">保存</button></div>`;
  modalSubmit = onSubmit;
  $('#modalBackdrop').classList.remove('hidden');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const payload = {};
    for (const f of fields) {
      const raw = form.elements[f.name].value;
      payload[f.name] = f.type === 'number' ? Number(raw) : raw;
    }
    try {
      await modalSubmit(payload);
      closeModal();
      await refresh();
      toast('保存成功，占用已自动重算', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  };
}
function closeModal() {
  $('#modalBackdrop').classList.add('hidden');
  modalSubmit = null;
}

const orderVersion = (id) => (state.data.orders || []).find((x) => x.id === id)?.version;
const productsOptions = () => (state.data.products || []).map((p) => ({ value: p.id, label: `${p.code} ${p.name}` }));
const materialsOptions = () => (state.data.materials || []).map((m) => ({ value: m.id, label: `${m.code} ${m.name}` }));

/* -------------------- 各视图 -------------------- */
function viewDashboard() {
  const d = state.data.dashboard || {};
  const ob = d.ordersByStatus || {}, pb = d.plansByStatus || {};
  const dist = (map, labels) => Object.entries(map).map(([k, v]) => {
    const max = Math.max(1, ...Object.values(map));
    const color = k === 'delayed' ? 'var(--danger)' : k === 'completed' || k === 'done' ? 'var(--ok)' : k === 'confirmed' || k === 'in_progress' ? 'var(--primary)' : '#4a5c64';
    return `<div class="dist-row"><span class="dist-label">${labels[k] || k}</span>
      <span class="dist-track"><span class="dist-fill" style="display:block;width:${(v / max) * 100}%;background:${color}"></span></span>
      <span class="dist-count mono">${v}</span></div>`;
  }).join('');

  return `
    <div class="grid grid-4" style="margin-bottom:16px">
      ${kpi('订单总数', d.orderTotal, '模拟数据', '')}
      ${kpi('订单完成率', `${d.completionRate}%`, `已完成 ${ob.completed || 0} 单`, 'ok')}
      ${kpi('缺料明细', d.shortageLines, `合计缺 ${num(d.shortageQty)} 件 · 涉及 ${d.shortageMaterials} 种物料`, 'danger')}
      ${kpi('延期订单', d.delayedCount, `准时完成 ${d.onTimeDone} 单`, 'warn')}
    </div>
    <div class="grid grid-4" style="margin-bottom:16px">
      ${kpi('已确认 / 生产中', `${ob.confirmed || 0} / ${ob.in_progress || 0}`, '参与库存占用的订单')}
      ${kpi('交付计划总数', d.planTotal, `平均进度 ${d.avgProgress}%`)}
      ${kpi('草稿订单', ob.draft || 0, '尚未纳入需求计算')}
      ${kpi('已取消订单', ob.cancelled || 0, '占用已释放')}
    </div>

    <div class="grid grid-2">
      ${card('订单状态分布', dist(ob, STATUS_LABEL), '按订单当前状态统计')}
      ${card('交付计划状态分布', dist(pb, STATUS_LABEL), '状态根据进度与延期原因自动判定')}
    </div>

    <div class="grid grid-2">
      ${card('风险与异常提示', `<div class="alert-list">${(d.alerts || []).map((a) =>
        `<div class="alert ${a.level}"><span class="dot"></span><span>${esc(a.text)}</span></div>`).join('') || '<div class="empty">当前无风险提示</div>'}</div>`,
        '缺料、延期、临期与低安全库存自动汇总')}
      ${card('缺料物料 TOP', tbl(['物料', '名称', '需求', '已分配', '缺料'],
        (d.topShortages || []).map((s) => `<tr><td class="mono">${esc(s.code)}</td><td>${esc(s.name)}</td>
          <td class="right mono">${num(s.required_qty)}</td><td class="right mono">${num(s.allocated_qty)}</td>
          <td class="right mono" style="color:var(--danger);font-weight:700">${num(s.shortage_qty)}</td></tr>`).join('')))}
    </div>

    ${card('延期原因分布', tbl(['延期原因', '订单数', '占比'],
      (d.delayReasons || []).map((r) => `<tr><td>${esc(r.reason)}</td><td class="mono">${r.count}</td>
        <td>${Math.round((r.count / Math.max(1, d.delayedCount)) * 100)}%</td></tr>`).join('')),
      '用于交付复盘，定位高频延期因素')}
  `;
}

function viewOrders() {
  const orders = state.data.orders || [];
  const f = state.filters;
  const list = orders.filter((o) =>
    (!f.orderStatus || o.status === f.orderStatus) &&
    (!f.orderKeyword || `${o.order_no}${o.customer}${o.product_name}`.toLowerCase().includes(f.orderKeyword.toLowerCase()))
  );
  const nextAction = (o) => {
    if (o.status === 'draft') return `<button class="btn sm link" data-action="order-status" data-id="${o.id}" data-status="confirmed">确认</button>`;
    if (o.status === 'confirmed') return `<button class="btn sm link" data-action="order-status" data-id="${o.id}" data-status="in_progress">投产</button>`;
    if (o.status === 'in_progress') return `<button class="btn sm link" data-action="order-status" data-id="${o.id}" data-status="completed">完成</button>`;
    return '<span class="muted">—</span>';
  };
  const rows = list.map((o) => `<tr>
    <td class="mono nowrap">${esc(o.order_no)}</td><td>${esc(o.customer)}</td>
    <td class="mono">${esc(o.product_code)}</td><td>${esc(o.product_name)}</td>
    <td class="right mono">${num(o.quantity)}</td><td>${tag(o.status)} <span class="muted" style="font-size:11px">v${o.version}</span></td>
    <td class="mono nowrap">${esc(o.due_date)}</td>
    <td style="min-width:100px">${pctBar(o.progress)}<span class="muted" style="font-size:11px">${o.progress}%</span></td>
    <td class="right">${o.shortage_lines > 0 ? `<span class="tag red">${o.shortage_lines} 项 / ${num(o.shortage_qty)}</span>` : '<span class="tag green">充足</span>'}</td>
    <td class="nowrap">${nextAction(o)}
      ${['draft', 'confirmed', 'in_progress'].includes(o.status) ? `<button class="btn sm link" data-action="edit-order" data-id="${o.id}">编辑</button>` : ''}
      ${['draft', 'confirmed', 'in_progress'].includes(o.status) ? `<button class="btn sm link" style="color:var(--danger)" data-action="order-status" data-id="${o.id}" data-status="cancelled">取消</button>` : ''}
      <button class="btn sm link" data-action="view-req" data-id="${o.id}">用料</button>
    </td></tr>`).join('');

  return `
    <div class="section-note">模拟订单流转：草稿 → 已确认 → 生产中 → 已完成；非完成状态均可取消。仅「已确认 / 生产中」参与库存占用，订单变更后系统自动重算。</div>
    ${card('订单列表', `
      <div class="filters">
        <input placeholder="搜索订单号 / 客户 / 产品" data-filter="orderKeyword" value="${esc(f.orderKeyword || '')}" style="width:250px">
        <select data-filter="orderStatus"><option value="">全部状态</option>
          ${Object.entries(STATUS_LABEL).filter(([k]) => ['draft', 'confirmed', 'in_progress', 'completed', 'cancelled'].includes(k))
            .map(([k, v]) => `<option value="${k}" ${f.orderStatus === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select>
        <span class="muted">共 ${list.length} 条</span>
        <button class="btn primary" style="margin-left:auto" data-action="new-order">＋ 新增订单</button>
      </div>
      ${tbl(['订单号', '客户', '产品编码', '产品名称', '数量', '状态', '交期', '进度', '缺料', '操作'], rows)}`,
      '数据为模拟数据；点击「用料」查看该订单的需求与占用明细')}
  `;
}

function viewRequirements() {
  const reqs = state.data.requirements || [];
  const shortages = state.data.shortages || [];
  const summary = state.data.summary || {};
  const filterId = state.filters.reqOrder || '';
  const list = filterId ? reqs.filter((r) => String(r.order_id) === filterId) : reqs;

  return `
    <div class="section-note">计算规则：毛需求 = 订单数量 × 单位用量 × (1 + 损耗率)，向上取整；可用库存 = 实物库存 − 已被其他订单占用量；按交期优先逐单分配，同一份库存不会被重复占用。</div>
    <div class="grid grid-4" style="margin-bottom:16px">
      ${kpi('需求明细', reqs.length, '仅统计已确认 / 生产中订单')}
      ${kpi('缺料明细', shortages.length, '需补料或调整计划', 'danger')}
      ${kpi('缺料总量', num(summary.totalShortageQty), '所有物料缺料合计', 'danger')}
      ${kpi('涉及物料', summary.shortageMaterials, '存在缺料的物料种类', 'warn')}
    </div>
    <div class="grid grid-2">
      ${card('缺料清单', tbl(['订单号', '交期', '物料', '名称', '需求', '已分配', '缺料'],
        shortages.map((s) => `<tr><td class="mono nowrap">${esc(s.order_no)}</td><td class="mono nowrap">${esc(s.due_date)}</td>
          <td class="mono">${esc(s.material_code)}</td><td>${esc(s.material_name)}</td>
          <td class="right mono">${num(s.required_qty)}</td><td class="right mono">${num(s.allocated_qty)}</td>
          <td class="right mono" style="color:var(--danger);font-weight:700">${num(s.shortage_qty)}</td></tr>`).join(''),
        '当前无缺料'))}
      ${card('按物料汇总', tbl(['物料', '名称', '总需求', '已分配', '缺料'],
        (summary.byMaterial || []).map((s) => `<tr><td class="mono">${esc(s.code)}</td><td>${esc(s.name)}</td>
          <td class="right mono">${num(s.required_qty)}</td><td class="right mono">${num(s.allocated_qty)}</td>
          <td class="right mono" style="color:${s.shortage_qty > 0 ? 'var(--danger)' : 'var(--muted)'}">${num(s.shortage_qty)}</td></tr>`).join('')))}
    </div>
    ${card('全部需求与占用明细', `
      <div class="filters">
        <label>按订单筛选</label>
        <select data-filter="reqOrder"><option value="">全部订单</option>
          ${(state.data.orders || []).filter((o) => ['confirmed', 'in_progress'].includes(o.status)).map((o) =>
            `<option value="${o.id}" ${filterId === String(o.id) ? 'selected' : ''}>${esc(o.order_no)}</option>`).join('')}
        </select>
        <span class="muted">共 ${list.length} 条</span>
      </div>
      ${tbl(['订单号', '客户', '物料', '名称', '单位', '实物库存', '毛需求', '已分配', '缺料'],
        list.map((r) => `<tr><td class="mono nowrap">${esc(r.order_no)}</td><td>${esc(r.customer)}</td>
          <td class="mono">${esc(r.material_code)}</td><td>${esc(r.material_name)}</td><td>${esc(r.unit)}</td>
          <td class="right mono">${num(r.on_hand)}</td><td class="right mono">${num(r.required_qty)}</td>
          <td class="right mono">${num(r.allocated_qty)}</td>
          <td class="right mono" style="color:${r.shortage_qty > 0 ? 'var(--danger)' : 'var(--muted)'}">${num(r.shortage_qty)}</td></tr>`).join(''))}`,
      'allocations 为派生数据：订单、BOM 或库存变更后全量重算')}
  `;
}

function viewInventory() {
  const inv = state.data.inventory || [];
  const txs = state.data.transactions || [];
  const totals = inv.reduce((acc, x) => {
    acc.onHand += x.on_hand; acc.allocated += x.allocated;
    if (x.low_stock) acc.low++;
    return acc;
  }, { onHand: 0, allocated: 0, low: 0 });

  return `
    <div class="section-note">实物库存由出入库流水驱动；已占用量来自订单需求分配。可用库存 = 实物库存 − 已占用，低于安全库存会触发风险提示。</div>
    <div class="grid grid-4" style="margin-bottom:16px">
      ${kpi('物料种类', inv.length, '模拟数据')}
      ${kpi('实物库存合计', num(totals.onHand), '所有物料数量之和')}
      ${kpi('已被占用', num(totals.allocated), '参与需求的订单预留')}
      ${kpi('低于安全库存', totals.low, '需关注补料', 'warn')}
    </div>
    ${card('库存台账', `
      <div class="filters">
        <button class="btn primary" data-action="new-tx" data-tx="in">＋ 采购入库</button>
        <button class="btn" data-action="new-tx" data-tx="out">出库登记</button>
        <button class="btn" data-action="new-tx" data-tx="adjust">盘点调整</button>
      </div>
      ${tbl(['编码', '物料名称', '规格', '单位', '实物库存', '已占用', '可用', '安全库存', '状态'],
        inv.map((m) => `<tr><td class="mono">${esc(m.code)}</td><td>${esc(m.name)}</td>
          <td class="muted">${esc(m.spec)}</td><td>${esc(m.unit)}</td>
          <td class="right mono">${num(m.on_hand)}</td><td class="right mono">${num(m.allocated)}</td>
          <td class="right mono" style="font-weight:700">${num(m.available)}</td>
          <td class="right mono muted">${num(m.safety_stock)}</td>
          <td>${m.low_stock ? '<span class="tag amber">低于安全库存</span>' : '<span class="tag green">正常</span>'}</td></tr>`).join(''))}`,
      '盘点调整会将实物库存直接设为指定数量')}
    ${card('出入库流水', tbl(['流水号', '物料', '类型', '数量', '关联', '备注', '时间'],
      txs.slice(0, 100).map((t) => `<tr><td class="mono">${t.id}</td>
        <td class="mono">${esc(t.material_code)} ${esc(t.material_name)}</td>
        <td>${t.tx_type === 'in' ? '<span class="tag green">入库</span>' : t.tx_type === 'out' ? '<span class="tag red">出库</span>' : '<span class="tag blue">调整</span>'}</td>
        <td class="right mono">${num(t.qty)}</td><td class="mono muted">${esc(t.ref_type || '—')} ${esc(t.ref_id || '')}</td>
        <td class="muted">${esc(t.note)}</td><td class="mono muted">${esc(t.created_at)}</td></tr>`).join('')),
      `最近 ${Math.min(txs.length, 100)} 条，完整流水可导出 CSV`,
      `<button class="btn sm" data-action="export" data-type="transactions">导出流水</button>`)}
  `;
}

function viewPlans() {
  const plans = state.data.plans || [];
  return `
    <div class="section-note">交付状态由系统判定：进度 100% → 已完成；填写延期原因或超过计划日期 → 已延期；其余按进度判定。订单完成时进度自动置为 100%。</div>
    ${card('交付计划跟踪', tbl(['订单号', '客户', '产品', '订单状态', '交期', '计划交付日', '负责人', '进度', '计划状态', '延期原因', '操作'],
      plans.map((p) => `<tr><td class="mono">${esc(p.order_no)}</td><td>${esc(p.customer)}</td>
        <td>${esc(p.product_name)}</td><td>${tag(p.order_status)}</td>
        <td class="mono">${esc(p.due_date)}</td><td class="mono">${esc(p.plan_date)}</td>
        <td>${esc(p.owner || '未指定')}</td>
        <td style="min-width:100px">${pctBar(p.progress)}<span class="muted" style="font-size:11px">${p.progress}%</span></td>
        <td>${tag(p.status)}</td>
        <td class="muted">${esc(p.delay_reason || '—')}</td>
        <td><button class="btn sm link" data-action="edit-plan" data-id="${p.order_id}">更新进度</button></td></tr>`).join('')),
      '延期原因用于看板复盘')}
  `;
}

function viewProducts() {
  const rows = (state.data.products || []).map((p) => `<tr>
    <td class="mono">${esc(p.code)}</td><td>${esc(p.name)}</td><td>${esc(p.spec)}</td>
    <td class="muted">${esc(p.description)}</td><td class="mono">${p.bom_lines}</td>
    <td class="nowrap"><button class="btn sm link" data-action="edit-product" data-id="${p.id}">编辑</button>
    <button class="btn sm link" style="color:var(--danger)" data-action="del-product" data-id="${p.id}">删除</button></td></tr>`).join('');
  return card('产品资料', `<div class="filters"><button class="btn primary" style="margin-left:auto" data-action="new-product">＋ 新增产品</button></div>
    ${tbl(['产品编码', '产品名称', '规格', '说明', 'BOM 行数', '操作'], rows)}`,
    '被订单引用的产品不可删除（模拟数据）');
}

function viewMaterials() {
  const invMap = Object.fromEntries((state.data.inventory || []).map((x) => [x.id, x]));
  const rows = (state.data.materials || []).map((m) => {
    const i = invMap[m.id] || {};
    return `<tr><td class="mono">${esc(m.code)}</td><td>${esc(m.name)}</td><td>${esc(m.spec)}</td>
      <td>${esc(m.unit)}</td><td class="right mono">${num(m.safety_stock)}</td>
      <td class="right mono">${num(i.on_hand)}</td>
      <td class="nowrap"><button class="btn sm link" data-action="edit-material" data-id="${m.id}">编辑</button>
      <button class="btn sm link" style="color:var(--danger)" data-action="del-material" data-id="${m.id}">删除</button></td></tr>`;
  }).join('');
  return card('物料资料', `<div class="filters"><button class="btn primary" style="margin-left:auto" data-action="new-material">＋ 新增物料</button></div>
    ${tbl(['物料编码', '物料名称', '规格', '单位', '安全库存', '实物库存', '操作'], rows)}`,
    '新增物料自动建立库存台账；存在 BOM 引用或出入库流水的物料不可删除');
}

function viewBom() {
  const rows = (state.data.bom || []).map((b) => `<tr>
    <td class="mono">${esc(b.product_code)}</td><td>${esc(b.product_name)}</td>
    <td class="mono">${esc(b.material_code)}</td><td>${esc(b.material_name)}</td>
    <td class="right mono">${b.usage_qty}</td><td class="right mono">${(b.scrap_rate * 100).toFixed(1)}%</td>
    <td>${esc(b.unit)}</td>
    <td class="nowrap"><button class="btn sm link" data-action="edit-bom" data-id="${b.id}">编辑</button>
    <button class="btn sm link" style="color:var(--danger)" data-action="del-bom" data-id="${b.id}">删除</button></td></tr>`).join('');
  return card('物料清单 BOM（一层）', `<div class="filters"><button class="btn primary" style="margin-left:auto" data-action="new-bom">＋ 新增 BOM 行</button></div>
    ${tbl(['产品编码', '产品名称', '物料编码', '物料名称', '单位用量', '损耗率', '单位', '操作'], rows)}`,
    '首版仅一层展开：成品 → 物料；BOM 变更会立即触发需求与占用重算');
}

function viewExport() {
  const items = [
    ['orders', '订单明细', '订单号、客户、产品、数量、状态、交期、负责人、进度、延期原因'],
    ['inventory', '库存台账', '实物库存、已占用、可用库存、安全库存'],
    ['shortages', '缺料清单', '按订单与物料列出的缺料明细'],
    ['transactions', '出入库流水', '全部库存变动留痕'],
    ['products', '产品资料', '产品编码、名称、规格'],
    ['materials', '物料资料', '物料编码、名称、安全库存'],
    ['bom', 'BOM 清单', '产品与物料的单位用量、损耗率'],
    ['events', '操作审计', '订单创建、编辑、状态流转与进度更新的历史记录'],
  ];
  return `
    ${card('数据导出', `<div class="grid grid-3">${items.map(([type, name, desc]) => `
      <div style="border:1px solid var(--border);border-radius:10px;padding:14px">
        <div style="font-weight:700;margin-bottom:4px">${name}</div>
        <div class="muted" style="font-size:12px;min-height:36px">${desc}</div>
        <button class="btn sm primary" style="margin-top:10px" data-action="export" data-type="${type}">下载 CSV</button>
      </div>`).join('')}</div>`, 'CSV 带 UTF-8 BOM，Excel 直接打开不乱码')}
    ${card('基础查询', `
      <dl class="kv">
        <dt>订单查询</dt><dd>在「订单管理」按订单号 / 客户 / 产品关键字与状态组合筛选</dd>
        <dt>需求查询</dt><dd>在「需求与缺料」按订单筛选占用明细，或查看按物料汇总</dd>
        <dt>流水查询</dt><dd>后端接口支持 material_id / tx_type / ref_id 过滤</dd>
        <dt>接口方式</dt><dd><span class="mono">GET /api/orders?status=confirmed</span>、<span class="mono">GET /api/requirements?order_id=3</span></dd>
      </dl>`, '前端筛选与后端接口查询均已提供')}
    ${card('最近订单操作审计', tbl(['时间', '订单号', '动作', '变更详情'],
      (state.data.events || []).slice(0, 20).map((e) => `<tr>
        <td class="mono muted">${esc(e.created_at)}</td>
        <td class="mono">${esc(e.order_no || `订单#${e.order_id}`)}</td>
        <td>${esc(e.action)}</td><td class="muted">${esc(e.detail)}</td></tr>`).join(''),
      '暂无审计记录；新增或变更订单后自动留痕'),
      '记录订单关键动作；配合乐观锁版本号可用于追溯与防并发覆盖')}
  `;
}

function viewAbout() {
  const meta = state.data.meta || {};
  return `
    <div class="section-note">本页面用于说明首版边界，避免把演示系统误认为完整 ERP / MES。</div>
    <div class="grid grid-2">
      ${card('系统定位', `
        <dl class="kv">
          <dt>系统名称</dt><dd>模拟制造业订单与物料管理小系统</dd>
          <dt>版本</dt><dd>v1.0 首版 · 全部业务数据为模拟数据</dd>
          <dt>业务场景</dt><dd>模拟电子零部件工厂</dd>
          <dt>技术栈</dt><dd>Node.js 22 + 内置 SQLite + 原生前端，零第三方依赖</dd>
        </dl>`)}
      ${card('首版包含 / 不包含', `
        <dl class="kv">
          <dt>包含</dt><dd>产品、物料、BOM；订单与状态；库存流水；需求与缺料；交付计划与进度；看板；查询导出；持久化</dd>
          <dt>不包含</dt><dd>完整 ERP/MES、自动排产、多级 BOM、财务成本、采购单、质检、权限审批、多仓库批次</dd>
          <dt>数据性质</dt><dd>所有客户、订单、物料、数量均为虚构演示数据</dd>
        </dl>`)}
    </div>
    ${card('可靠性设计', `<ol class="rule-list">
      <li><b>幂等键</b>：写请求携带 Idempotency-Key，同键同内容复用结果，同键不同内容拒绝；网络重试不会重复建单或扣料。</li>
      <li><b>乐观锁</b>：订单带 version 版本号，修改 / 状态流转 / 进度更新携带版本，过期版本返回 409 并提示刷新。</li>
      <li><b>操作审计</b>：创建、编辑、状态流转、进度更新均写入 events 表，可在「查询与导出」查看与导出。</li>
      <li><b>导出安全</b>：CSV 单元格对 = / + / @ / - 开头的文本做转义，防止 Excel 公式注入。</li>
    </ol>`, '工程细节用于体现系统交付能力')}
    ${card('核心业务流程', `<div class="flow">
      ${['录入客户订单', '按 BOM 计算毛需求', '核对可用库存', '分配占用 / 提示缺料', '制定交付计划', '跟踪进度与延期原因', '看板与复盘']
        .map((s, i) => `<span class="flow-step">${s}</span>${i < 6 ? '<span class="flow-arrow">→</span>' : ''}`).join('')}
    </div>`)}
    ${card('关键计算与状态规则', `<ol class="rule-list">
      <li>毛需求 = 订单数量 × BOM 单位用量 × (1 + 损耗率)，向上取整；浮点误差按 1e-9 修正。</li>
      <li>参与占用状态：已确认、生产中；草稿、已完成、已取消不占用。</li>
      <li>可用库存 = 实物库存 − 该物料已被所有活动订单分配量。</li>
      <li>分配优先级：交期升序 → 下单日期升序 → 订单号升序（EDD）。</li>
      <li>orders / BOM / 库存任一变更，allocations 派生表全量重算，避免重复占用与状态漂移。</li>
      <li>订单完成按<b>实际分配量</b>生成出库流水并扣减库存；缺料部分不会被凭空消耗。</li>
      <li>订单取消仅释放占用，不产生库存流水；已完成 / 已取消订单不可修改。</li>
      <li>安全库存仅用于风险提示，不参与占用扣减。</li>
    </ol>`)}
  `;
}

const VIEWS = {
  dashboard: ['概览看板', '订单 — 需求 — 库存 — 交付 全链路状态一屏掌握', viewDashboard],
  orders: ['订单管理', '录入、修改、状态流转与用料查看', viewOrders],
  requirements: ['需求与缺料', '按 BOM 展开毛需求，分配库存并输出缺料清单', viewRequirements],
  inventory: ['库存与流水', '库存台账、出入库登记与流水留痕', viewInventory],
  plans: ['交付计划', '负责人、计划日期、进度与延期原因跟踪', viewPlans],
  products: ['产品资料', '产品基础信息维护', viewProducts],
  materials: ['物料资料', '物料基础信息与安全库存维护', viewMaterials],
  bom: ['物料清单 BOM', '产品与物料的单位用量及损耗率', viewBom],
  export: ['查询与导出', '基础查询方式与 CSV 数据导出', viewExport],
  about: ['边界与规则', '首版范围、业务流程与计算规则说明', viewAbout],
};

function render() {
  const [title, sub, fn] = VIEWS[state.view] || VIEWS.dashboard;
  $('#pageTitle').textContent = title;
  $('#pageSub').textContent = sub;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  $('#content').innerHTML = fn();
}

/* -------------------- 交互动作 -------------------- */
async function doExport(type) {
  const res = await fetch(`/api/export/${type}`);
  if (!res.ok) throw new Error('导出失败');
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${type}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('CSV 已开始下载', 'ok');
}

async function mutation(fn, successMsg = '保存成功，占用已自动重算') {
  try { await fn(); await refresh(); toast(successMsg, 'ok'); }
  catch (err) { toast(err.message, 'err'); }
}

document.addEventListener('click', async (e) => {
  const nav = e.target.closest('[data-view]');
  if (nav) {
    state.view = nav.dataset.view;
    if (location.hash.slice(1) !== state.view) location.hash = state.view;
    render();
    return;
  }

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const id = Number(el.dataset.id);
  const D = state.data;

  if (action === 'refresh') { await mutation(async () => {}, '数据已刷新'); return; }
  if (action === 'close-modal') { closeModal(); return; }
  if (action === 'reset') {
    if (!confirm('确定重置为初始模拟数据？当前所有改动将被清除。')) return;
    await mutation(() => api('/api/reset', { method: 'POST' }), '已重置为初始模拟数据');
    return;
  }
  if (action === 'export') { try { await doExport(el.dataset.type); } catch (err) { toast(err.message, 'err'); } return; }
  if (action === 'view-req') { state.filters.reqOrder = String(id); state.view = 'requirements'; render(); return; }

  if (action === 'order-status') {
    const s = el.dataset.status;
    const label = STATUS_LABEL[s];
    if (s === 'completed' && !confirm('确认该订单已完成？系统将按实际占用量生成出库流水。')) return;
    if (s === 'cancelled' && !confirm('确认取消该订单？占用将被释放，不产生库存流水。')) return;
    await mutation(() => api(`/api/orders/${id}/status`, {
      method: 'POST', body: { status: s, version: orderVersion(id) }, idem: true,
    }), `订单已变更为「${label}」`);
    return;
  }

  if (action === 'new-order' || action === 'edit-order') {
    const o = action === 'edit-order' ? (D.orders || []).find((x) => x.id === id) : {};
    openModal({
      title: action === 'edit-order' ? `编辑订单 ${o.order_no}` : '新增订单（模拟）',
      fields: [
        { name: 'order_no', label: '订单号', required: true, readonly: action === 'edit-order' },
        { name: 'customer', label: '客户', required: true },
        { name: 'product_id', label: '产品', type: 'select', options: [{ value: '', label: '请选择' }, ...productsOptions()], required: true },
        { name: 'quantity', label: '订单数量', type: 'number', required: true, min: 1 },
        { name: 'order_date', label: '下单日期', type: 'date', required: true },
        { name: 'due_date', label: '交期', type: 'date', required: true },
        { name: 'note', label: '备注', type: 'textarea' },
      ],
      values: o,
      onSubmit: (p) => action === 'edit-order'
        ? api(`/api/orders/${id}`, { method: 'PUT', body: { ...p, version: o.version }, idem: true })
        : api('/api/orders', { method: 'POST', body: p, idem: true }),
    });
    return;
  }

  const baseCrud = {
    'new-product': { title: '新增产品', fields: [
      { name: 'code', label: '产品编码', required: true }, { name: 'name', label: '产品名称', required: true },
      { name: 'spec', label: '规格' }, { name: 'description', label: '说明', type: 'textarea' },
    ], api: () => (p) => api('/api/products', { method: 'POST', body: p, idem: true }) },
    'edit-product': { title: '编辑产品', fields: [
      { name: 'code', label: '产品编码', required: true }, { name: 'name', label: '产品名称', required: true },
      { name: 'spec', label: '规格' }, { name: 'description', label: '说明', type: 'textarea' },
    ], api: (id) => (p) => api(`/api/products/${id}`, { method: 'PUT', body: p, idem: true }) },
    'new-material': { title: '新增物料', fields: [
      { name: 'code', label: '物料编码', required: true }, { name: 'name', label: '物料名称', required: true },
      { name: 'spec', label: '规格' }, { name: 'unit', label: '单位', value: 'pcs' },
      { name: 'safety_stock', label: '安全库存', type: 'number', min: 0 },
    ], api: () => (p) => api('/api/materials', { method: 'POST', body: p, idem: true }) },
    'edit-material': { title: '编辑物料', fields: [
      { name: 'code', label: '物料编码', required: true }, { name: 'name', label: '物料名称', required: true },
      { name: 'spec', label: '规格' }, { name: 'unit', label: '单位' },
      { name: 'safety_stock', label: '安全库存', type: 'number', min: 0 },
    ], api: (id) => (p) => api(`/api/materials/${id}`, { method: 'PUT', body: p, idem: true }) },
    'new-bom': { title: '新增 BOM 行', fields: [
      { name: 'product_id', label: '产品', type: 'select', options: productsOptions(), required: true },
      { name: 'material_id', label: '物料', type: 'select', options: materialsOptions(), required: true },
      { name: 'usage_qty', label: '单位用量', type: 'number', step: 0.01, required: true },
      { name: 'scrap_rate', label: '损耗率（0~1）', type: 'number', step: 0.01, value: 0 },
    ], api: () => (p) => api('/api/bom', { method: 'POST', body: p, idem: true }) },
    'edit-bom': { title: '编辑 BOM 行', fields: [
      { name: 'usage_qty', label: '单位用量', type: 'number', step: 0.01, required: true },
      { name: 'scrap_rate', label: '损耗率（0~1）', type: 'number', step: 0.01 },
    ], api: (id) => (p) => api(`/api/bom/${id}`, { method: 'PUT', body: p, idem: true }) },
  };
  if (baseCrud[action]) {
    const cfg = baseCrud[action];
    const entity = action.startsWith('edit') ? { 'edit-product': D.products, 'edit-material': D.materials, 'edit-bom': D.bom }[action]?.find((x) => x.id === id) : {};
    openModal({
      title: cfg.title, fields: cfg.fields, values: entity || {},
      onSubmit: cfg.api(id),
    });
    return;
  }

  const delMap = {
    'del-product': ['产品', 'products', 'products'],
    'del-material': ['物料', 'materials', 'materials'],
    'del-bom': ['BOM 行', 'bom', 'bom'],
  };
  if (delMap[action]) {
    const [label, , endpoint] = delMap[action];
    if (!confirm(`确定删除该${label}？`)) return;
    await mutation(() => api(`/api/${endpoint}/${id}`, { method: 'DELETE', idem: true }), `${label}已删除`);
    return;
  }

  if (action === 'new-tx') {
    const tx = el.dataset.tx;
    openModal({
      title: { in: '采购入库', out: '出库登记', adjust: '盘点调整（设为指定数量）' }[tx],
      fields: [
        { name: 'material_id', label: '物料', type: 'select', options: materialsOptions(), required: true },
        { name: 'tx_type', label: '流水类型', type: 'select', options: [
          { value: 'in', label: '入库' }, { value: 'out', label: '出库' }, { value: 'adjust', label: '盘点调整' },
        ], value: tx, required: true },
        { name: 'qty', label: tx === 'adjust' ? '调整后数量（绝对值）' : '数量', type: 'number', required: true, min: 0 },
        { name: 'note', label: '备注', type: 'textarea' },
      ],
      onSubmit: (p) => api('/api/transactions', { method: 'POST', body: p, idem: true }),
    });
    return;
  }

  if (action === 'edit-plan') {
    const p = (D.plans || []).find((x) => x.order_id === id) || {};
    openModal({
      title: `更新交付计划 ${p.order_no}`,
      fields: [
        { name: 'plan_date', label: '计划交付日期', type: 'date', required: true },
        { name: 'owner', label: '负责人' },
        { name: 'progress', label: '进度（0~100）', type: 'number', required: true, min: 0 },
        { name: 'delay_reason', label: '延期原因（填写后判定为延期）', type: 'textarea' },
        { name: 'note', label: '备注', type: 'textarea' },
      ],
      values: p,
      onSubmit: (payload) => api(`/api/plans/order/${id}`, { method: 'PUT', body: { ...payload, version: orderVersion(id) }, idem: true }),
    });
  }
});

document.addEventListener('input', (e) => {
  const key = e.target.dataset.filter;
  if (!key) return;
  state.filters[key] = e.target.value;
  if (state.view === 'orders' || state.view === 'requirements') render();
});
document.addEventListener('change', (e) => {
  const key = e.target.dataset.filter;
  if (!key) return;
  state.filters[key] = e.target.value;
  render();
});
$('#modalBackdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modalBackdrop') closeModal();
});

window.addEventListener('hashchange', () => {
  const h = location.hash.slice(1);
  if (VIEWS[h] && h !== state.view) { state.view = h; render(); }
});

(async function init() {
  try {
    state.data.meta = await api('/api/meta');
    const h = location.hash.slice(1);
    if (VIEWS[h]) state.view = h;
    await refresh();
  } catch (err) {
    $('#content').innerHTML = `<div class="card"><div class="card-title">加载失败</div><p>${esc(err.message)}</p>
      <p class="muted">请确认已运行 <span class="mono">node server.js</span></p></div>`;
  }
})();
