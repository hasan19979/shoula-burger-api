const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireStaffAuth = require('../middleware/staffAuth');
const { requireStaffRole } = requireStaffAuth;
const pool = require('../db/pool');
const eta = require('../eta');
const { broadcast } = require('../realtime');

const router = express.Router();

// GET /api/eta/config — إعدادات الاقتراح التلقائي + الأقسام وأنواعها
router.get('/config', requireStaffAuth, asyncHandler(async (req, res) => {
  res.json(await eta.getConfigWithCategories());
}));

// PUT /api/eta/config — المدير بس
router.put('/config', requireStaffAuth, requireStaffRole('admin', 'manager'), asyncHandler(async (req, res) => {
  res.json(await eta.saveConfig(req.body || {}));
}));

// GET /api/eta/now — الوقت المتوقع لطلب جديد هلق (سندويشة وحدة) حسب يلي بالمطبخ — لأعلى شاشة الكاشير
router.get('/now', requireStaffAuth, asyncHandler(async (req, res) => {
  res.json(await eta.suggest([], { probe: true }));
}));

// POST /api/eta/suggest { items: [{productId, quantity}] } — الوقت المقترح قبل تسجيل الطلب
router.post('/suggest', requireStaffAuth, asyncHandler(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
  res.json(await eta.suggest(items));
}));

/**
 * POST /api/eta/orders/:id { minutes, notifyCustomer? } — "تغيير الوقت" لأي طلب.
 * الوقت الجديد من هلأ. الديلفري بيوصله الوقت الجديد (لو انبعتله الطلب)،
 * والزبون (طلبات الواتساب/الموقع، أو لو notifyCustomer) بتوصله رسالة الوقت.
 */
router.post('/orders/:id', requireStaffAuth, asyncHandler(async (req, res) => {
  const minutes = Math.round(Number(req.body?.minutes));
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 300) return res.status(400).json({ error: 'الوقت لازم يكون بين 1 و 300 دقيقة' });
  const { rows } = await pool.query(
    `UPDATE orders SET eta_minutes = $1, eta_at = now() + make_interval(mins => $1) WHERE id = $2 AND status <> 'cancelled'
      RETURNING id, eta_minutes, eta_at, eta_sent_at, ready_sent_at, wa_jid, order_source, customer_phone`,
    [minutes, req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'الطلب مش موجود أو ملغي' });
  const o = rows[0];
  let customer = null;
  const online = !!o.wa_jid || o.order_source !== 'pos';
  const realPhone = o.customer_phone && o.customer_phone !== '-';
  if ((online || req.body?.notifyCustomer) && (o.wa_jid || realPhone)) {
    try {
      await require('./whatsapp').sendEta(o.id, minutes, req.staff?.name);
      customer = 'sent';
    } catch (err) {
      customer = `ما انبعتت للزبون: ${err.message}`;
    }
  }
  require('../delivery').notifyFollowUp(o.id, 'eta');
  const out = { id: o.id, eta_minutes: o.eta_minutes, eta_at: o.eta_at, eta_sent_at: o.eta_sent_at, ready_sent_at: o.ready_sent_at, customer };
  broadcast('order-eta', out);
  res.json(out);
}));

module.exports = router;
