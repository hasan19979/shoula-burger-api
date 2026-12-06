/**
 * "خلص لليوم": الأصناف يلي انعلّمت غير متوفرة لليوم بترجع متوفرة لحالها أول ما يبلش يوم العمل الجاي.
 * ما في مؤقّت بيصحّي قاعدة البيانات — الفحص بيصير لما حدا يفتح المنيو أو يسجّل طلب (مرة بالدقيقة بالكثير).
 */
const pool = require('./db/pool');

let lastRun = 0;
async function restockDue(force = false) {
  if (!force && Date.now() - lastRun < 60 * 1000) return 0;
  lastRun = Date.now();
  try {
    const { rowCount } = await pool.query(
      `UPDATE products SET in_stock = true, restock_on = NULL, updated_at = now()
        WHERE restock_on IS NOT NULL AND restock_on <= ai_data.business_day(now())`
    );
    return rowCount;
  } catch (err) {
    console.error('[restock]', err.message);
    return 0;
  }
}

module.exports = { restockDue };
