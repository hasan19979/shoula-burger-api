const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireStaffAuth = require('../middleware/staffAuth');
const { requireStaffRole } = requireStaffAuth;
const delivery = require('../delivery');

const router = express.Router();

// GET /api/delivery/config — الكاشير بيحتاج قائمة الديلفري (لاختيار مين ياخد الطلب)
router.get('/config', requireStaffAuth, asyncHandler(async (req, res) => {
  res.json(await delivery.getConfig());
}));

// PUT /api/delivery/config — المدير بس
router.put('/config', requireStaffAuth, requireStaffRole('admin', 'manager'), asyncHandler(async (req, res) => {
  try {
    res.json(await delivery.saveConfig(req.body || {}));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}));

// POST /api/delivery/orders/:id/send { driverId } — "ابعت للديلفري" يدوياً (أو لديلفري تاني)
router.post('/orders/:id/send', requireStaffAuth, asyncHandler(async (req, res) => {
  try {
    const row = await delivery.sendNew(Number(req.params.id), { driverId: req.body?.driverId, force: true });
    if (row?.driver_error) return res.status(502).json({ error: row.driver_error, ...row });
    res.json(row);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
}));

module.exports = router;
