/** صلاحيات الشاشات على السيرفر — نفس جدول الكاشير (utils/permissions.ts) */
const PAGE_ACCESS = {
  admin: ['pos', 'tables', 'whatsapp-orders', 'inbox', 'orders', 'reports', 'products', 'inventory', 'customers', 'suppliers', 'withdrawals', 'cash-audit', 'settings'],
  manager: ['pos', 'tables', 'whatsapp-orders', 'inbox', 'orders', 'reports', 'products', 'inventory', 'customers', 'suppliers', 'withdrawals', 'cash-audit', 'settings'],
  cashier: ['pos', 'tables', 'whatsapp-orders', 'inbox', 'orders', 'withdrawals'],
  waiter: ['pos', 'tables'],
  kitchen: ['whatsapp-orders'],
};
const CUSTOMIZABLE = PAGE_ACCESS.admin.filter((p) => p !== 'settings');

/** قائمة شاشات نظيفة (بس المعروفة، بدون تكرار) */
function cleanPages(v) {
  return Array.isArray(v) ? [...new Set(v.map(String).filter((p) => CUSTOMIZABLE.includes(p)))] : [];
}

/** هل الموظف (من رمز الدخول) مسموح له بهالشاشة؟ — req.staff = { role, xp, bp } */
function staffCan(staff, page) {
  if (!staff) return false;
  if (page !== 'settings') {
    if ((staff.bp || []).includes(page)) return false;
    if ((staff.xp || []).includes(page)) return true;
  }
  return (PAGE_ACCESS[staff.role] || []).includes(page);
}

module.exports = { PAGE_ACCESS, CUSTOMIZABLE, cleanPages, staffCan };
