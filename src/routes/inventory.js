const express = require('express');
const pool = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');
const requireAuth = require('../middleware/auth');
const requireAnyAuth = require('../middleware/anyAuth');
const requireStaffAuth = require('../middleware/staffAuth');
const { requireStaffRole } = require('../middleware/staffAuth');

const router = express.Router();

// GET /api/inventory — عام: قائمة المخزون
router.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM inventory_items ORDER BY name');
  res.json(rows);
}));

// POST /api/inventory — محمي
router.post('/', requireAnyAuth, asyncHandler(async (req, res) => {
  const { name, unit, quantity, min_threshold, cost_per_unit } = req.body || {};
  if (!name) return res.status(400).json({ error: 'اسم المادة مطلوب' });
  const result = await pool.query(
    'INSERT INTO inventory_items (name, unit, quantity, min_threshold, cost_per_unit) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [name, unit || 'piece', quantity || 0, min_threshold || 0, cost_per_unit || null]
  );
  res.status(201).json(result.rows[0]);
}));

// PUT /api/inventory/:id — محمي
router.put('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  const { name, unit, min_threshold, cost_per_unit } = req.body || {};
  const result = await pool.query(
    `UPDATE inventory_items SET name = COALESCE($1,name), unit = COALESCE($2,unit),
      min_threshold = COALESCE($3,min_threshold), cost_per_unit = COALESCE($4,cost_per_unit)
     WHERE id = $5 RETURNING *`,
    [name, unit, min_threshold, cost_per_unit, req.params.id]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'المادة مش موجودة' });
  res.json(result.rows[0]);
}));

// DELETE /api/inventory/:id — محمي
router.delete('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM inventory_items WHERE id = $1 RETURNING id', [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'المادة مش موجودة' });
  res.json({ success: true });
}));

// POST /api/inventory/:id/adjust — محمي: شراء/هدر/تعديل يدوي (بيسجل حركة ويحدّث الكمية بمعاملة واحدة)
router.post('/:id/adjust', requireStaffAuth, (req, res, next) => (require('../pages').staffCan(req.staff, 'inventory') ? next() : res.status(403).json({ error: 'ما عندك صلاحية على المخزون' })), asyncHandler(async (req, res) => {
  const { delta, type, note, supplierId, unitCost } = req.body || {};
  if (!delta || !type) return res.status(400).json({ error: 'الكمية ونوع الحركة مطلوبين' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const itemRes = await client.query(
      'UPDATE inventory_items SET quantity = GREATEST(0, quantity + $1) WHERE id = $2 RETURNING *',
      [delta, req.params.id]
    );
    if (!itemRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'المادة مش موجودة' }); }
    await client.query(
      'INSERT INTO stock_movements (inventory_item_id, type, quantity, note, supplier_id, unit_cost) VALUES ($1,$2,$3,$4,$5,$6)',
      [req.params.id, type, delta, note || '', supplierId || null, unitCost || null]
    );
    await client.query('COMMIT');
    res.json(itemRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

/**
 * حركة مخزون لكل مكوّنات أصناف الطلب — **استعلام واحد** بدل رحلة لكل صنف ولكل مكوّن
 * (كان طلب من 4 أصناف × 5 مكوّنات = ~45 رحلة لقاعدة البيانات قبل ما تطلع الفاتورة للطباعة).
 * sign = -1 خصم بيع، +1 إرجاع للمخزون. نفس النتيجة بالضبط: نفس الكميات ونفس سجل الحركات.
 */
async function moveStockForItems(client, orderItems, sign, type, note) {
  const rows = (orderItems || [])
    .map((i) => ({ pid: parseInt(i.productId, 10), qty: Number(i.quantity) }))
    .filter((r) => Number.isInteger(r.pid) && Number.isFinite(r.qty) && r.qty > 0);
  if (!rows.length) return;
  await client.query(
    `WITH req AS (SELECT * FROM unnest($1::int[], $2::numeric[]) AS t(product_id, qty)),
          d AS (SELECT r.inventory_item_id AS id, SUM(r.quantity * req.qty) AS qty
                  FROM recipe_ingredients r JOIN req ON req.product_id = r.product_id
                 GROUP BY r.inventory_item_id),
          u AS (UPDATE inventory_items i
                   -- بيقدر ينزل تحت الصفر: البيع ما بيوقف، والسالب بيبيّن كم انباع زيادة عن المسجّل
                   SET quantity = ${sign < 0 ? 'i.quantity - d.qty' : 'i.quantity + d.qty'}
                  FROM d WHERE i.id = d.id RETURNING i.id)
     INSERT INTO stock_movements (inventory_item_id, type, quantity, note)
     SELECT d.id, $3, ${sign < 0 ? '-d.qty' : 'd.qty'}, $4 FROM d JOIN u ON u.id = d.id`,
    [rows.map((r) => r.pid), rows.map((r) => r.qty), type, note]
  );
}

// بتستخدم داخلياً من مسار الطلبات (orders.js) بعد كل عملية بيع POS، مو Endpoint مباشر
function deductForOrderItems(client, orderItems) {
  return moveStockForItems(client, orderItems, -1, 'sale-deduction', 'خصم تلقائي من عملية بيع');
}

// عكس الخصم — بيرجّع المواد الخام للمخزون (لما ينعدّل طلب ويتغيّر محتواه)
function restockForOrderItems(client, orderItems, note) {
  return moveStockForItems(client, orderItems, +1, 'adjustment', note || 'إرجاع للمخزون بسبب تعديل طلب');
}

module.exports = router;
module.exports.deductForOrderItems = deductForOrderItems;
module.exports.restockForOrderItems = restockForOrderItems;
