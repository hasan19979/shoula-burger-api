const express = require('express');
const pool = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');
const requireAnyAuth = require('../middleware/anyAuth');

const router = express.Router();

const shape = (r) => ({
  id: String(r.id),
  name: r.name,
  price: Number(r.price),
  items: (r.items || []).map((i) => ({ productId: String(i.productId), quantity: Number(i.quantity) || 1, variantId: i.variantId ? String(i.variantId) : undefined })),
  active: r.active,
  sortOrder: r.sort_order,
});

/** بيتأكد من البيانات قبل الحفظ: اسم، سعر، وصنفين على الأقل موجودين */
async function clean(body) {
  const name = String(body?.name || '').trim().slice(0, 80);
  const price = Math.round(Number(body?.price) * 100) / 100;
  if (!name) return { error: 'اكتبي اسم الوجبة' };
  if (!Number.isFinite(price) || price < 0 || price > 100000) return { error: 'سعر الوجبة غير صالح' };
  const raw = Array.isArray(body?.items) ? body.items.slice(0, 20) : [];
  const items = raw
    .map((i) => ({ productId: Number(i.productId), quantity: Math.max(1, Math.min(20, Math.round(Number(i.quantity) || 1))), variantId: i.variantId ? Number(i.variantId) : undefined }))
    .filter((i) => Number.isInteger(i.productId) && i.productId > 0);
  if (!items.length) return { error: 'اختاري أصناف الوجبة' };
  const { rows } = await pool.query('SELECT id FROM products WHERE id = ANY($1)', [items.map((i) => i.productId)]);
  const ok = new Set(rows.map((r) => r.id));
  if (items.some((i) => !ok.has(i.productId))) return { error: 'في صنف بالوجبة مش موجود' };
  return { name, price, items, active: body?.active !== false, sortOrder: Number(body?.sortOrder) || 0 };
}

// GET /api/combos — الكاشير (كل الوجبات، الفعّالة وغيرها — الشاشة بتعرض الفعّالة بس)
router.get('/', requireAnyAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM combos ORDER BY sort_order, id');
  res.json(rows.map(shape));
}));

router.post('/', requireAnyAuth, asyncHandler(async (req, res) => {
  const c = await clean(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  const { rows } = await pool.query(
    'INSERT INTO combos (name, price, items, active, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [c.name, c.price, JSON.stringify(c.items), c.active, c.sortOrder]
  );
  res.status(201).json(shape(rows[0]));
}));

router.put('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  const c = await clean(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  const { rows } = await pool.query(
    'UPDATE combos SET name=$1, price=$2, items=$3, active=$4, sort_order=$5 WHERE id=$6 RETURNING *',
    [c.name, c.price, JSON.stringify(c.items), c.active, c.sortOrder, req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'الوجبة مش موجودة' });
  res.json(shape(rows[0]));
}));

router.delete('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM combos WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

module.exports = router;
