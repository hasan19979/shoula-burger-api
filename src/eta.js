/**
 * الوقت المقدّر التلقائي — بيقترح وقت تجهيز الطلب قبل ما يتسجّل، حسب قدرة المطبخ والطلبات يلي لسا بتتحضّر.
 *
 * المطبخ بيجهّز دفعة وحدة بنفس الوقت: لحد X سندويشة لحمة + Y دجاج (مثلاً 15 + 10)، والدفعة بتاخد N دقيقة.
 *   الحمل = سندويشات الطلبات يلي لسا ما جهزت + هاد الطلب
 *   الدفعات = الأكبر من (لحمة ÷ قدرة اللحمة) و (دجاج ÷ قدرة الدجاج) — مقرّبة لفوق
 *   الوقت = الدفعات × مدة الدفعة (مقرّب لأقرب 5 لفوق)
 * طلب كله أصناف سريعة (بطاطا، مشروبات...) = الوقت السريع (افتراضي 5 دقايق).
 * هاد تقدير بس — الكاشير بتغيّره بكبسة.
 */
const pool = require('./db/pool');

const DEFAULTS = { enabled: true, batchMinutes: 15, beefCap: 15, chickenCap: 10, quickMinutes: 5, categories: {} };
const TYPES = ['beef', 'chicken', 'quick'];

let cache = null;
let cacheAt = 0;

/** تصنيف افتراضي من اسم القسم (بتقدري تغيّريه من الإعدادات) */
function guessType(name) {
  const n = String(name || '');
  const isSandwich = /سندويش|ساندويش|برجر|بيرجر|burger|sandwich/i.test(n);
  if (!isSandwich) return 'quick';
  if (/دجاج|تشيكن|chicken/i.test(n)) return 'chicken';
  return 'beef';
}
function clampInt(v, min, max, def) {
  const x = Math.round(Number(v));
  return Number.isFinite(x) && x >= min && x <= max ? x : def;
}
function normalize(c = {}) {
  const cats = {};
  for (const [id, t] of Object.entries(c.categories || {})) if (TYPES.includes(t)) cats[String(id)] = t;
  return {
    enabled: c.enabled !== false,
    batchMinutes: clampInt(c.batchMinutes, 3, 120, DEFAULTS.batchMinutes),
    beefCap: clampInt(c.beefCap, 1, 200, DEFAULTS.beefCap),
    chickenCap: clampInt(c.chickenCap, 1, 200, DEFAULTS.chickenCap),
    quickMinutes: clampInt(c.quickMinutes, 1, 60, DEFAULTS.quickMinutes),
    categories: cats,
  };
}
async function getConfig() {
  if (cache && Date.now() - cacheAt < 6 * 60 * 60 * 1000) return cache;
  const { rows } = await pool.query('SELECT eta_config FROM settings WHERE id = 1');
  cache = normalize({ ...DEFAULTS, ...(rows[0]?.eta_config || {}) });
  cacheAt = Date.now();
  return cache;
}
/** الإعدادات + كل الأقسام مع نوعها (المحفوظ، أو التخمين من الاسم) */
async function getConfigWithCategories() {
  const cfg = await getConfig();
  const { rows } = await pool.query('SELECT id, name FROM categories ORDER BY sort_order NULLS LAST, id');
  return { ...cfg, categoryList: rows.map((c) => ({ id: c.id, name: c.name, type: cfg.categories[String(c.id)] || guessType(c.name) })) };
}
async function saveConfig(patch) {
  const current = await getConfig();
  const next = normalize({ ...current, ...patch, categories: { ...current.categories, ...(patch.categories || {}) } });
  await pool.query('UPDATE settings SET eta_config = $1 WHERE id = 1', [JSON.stringify(next)]);
  cache = next;
  cacheAt = Date.now();
  return getConfigWithCategories();
}

/** نوع كل صنف: {productId: 'beef'|'chicken'|'quick'} */
async function productTypes(cfg) {
  const { rows } = await pool.query('SELECT p.id, c.id AS cat_id, c.name AS cat_name FROM products p JOIN categories c ON c.id = p.category_id');
  const map = new Map();
  for (const r of rows) map.set(Number(r.id), cfg.categories[String(r.cat_id)] || guessType(r.cat_name));
  return map;
}
function count(items, types) {
  let beef = 0;
  let chicken = 0;
  let quick = 0;
  for (const it of items || []) {
    const q = Math.max(0, Math.round(Number(it.quantity) || 0));
    const t = types.get(Number(it.productId ?? it.product_id)) || 'quick';
    if (t === 'beef') beef += q;
    else if (t === 'chicken') chicken += q;
    else quick += q;
  }
  return { beef, chicken, quick };
}

/**
 * items: [{ productId, quantity }] — أصناف الطلب يلي عم يتسجّل.
 * بيرجّع { minutes, reason, load } أو { minutes: null } لو الميزة مطفية.
 */
async function suggest(items, opts = {}) {
  const cfg = await getConfig();
  if (!cfg.enabled) return { minutes: null, reason: 'الاقتراح التلقائي مطفي' };
  const types = await productTypes(cfg);
  const mine = count(items, types);
  // "الوقت هلق" (أعلى الشاشة والسلة فاضية): كأنه طلب سندويشة وحدة — قديش بياخد مع يلي بالمطبخ
  if (opts.probe) mine.beef = Math.max(mine.beef, 1);

  // الطلبات يلي لسا بالمطبخ: مش جاهزة ولا ملغية، ووقتها المقدّر لسا ما خلص
  // (لو المطبخ ما بيعلّم "جاهز"، الطلب بيطلع من الحساب لحاله بعد وقته المقدّر)
  const { rows } = await pool.query(
    `SELECT i.product_id, i.quantity FROM order_items i JOIN orders o ON o.id = i.order_id
      WHERE o.status <> 'cancelled' AND NOT o.awaiting_wa
        AND o.kitchen_status IN ('new', 'preparing')
        AND o.created_at > now() - interval '3 hours'
        AND COALESCE(o.eta_at, o.created_at + make_interval(mins => $1)) > now()`,
    [cfg.batchMinutes]
  );
  const queue = count(rows.map((r) => ({ productId: r.product_id, quantity: r.quantity })), types);

  if (mine.beef + mine.chicken === 0) {
    return { minutes: cfg.quickMinutes, reason: 'أصناف سريعة بس', load: { queue, mine } };
  }
  const beef = queue.beef + mine.beef;
  const chicken = queue.chicken + mine.chicken;
  const batches = Math.max(Math.ceil(beef / cfg.beefCap), Math.ceil(chicken / cfg.chickenCap), 1);
  const minutes = Math.max(5, Math.ceil((batches * cfg.batchMinutes) / 5) * 5);
  const busy = queue.beef + queue.chicken;
  const reason = busy
    ? `بالمطبخ ${busy} سندويشة قبله — ${batches === 1 ? 'دفعة وحدة' : `${batches} دفعات`}`
    : batches === 1 ? 'المطبخ فاضي — دفعة وحدة' : `${batches} دفعات`;
  return { minutes, reason, load: { queue, mine, batches } };
}

module.exports = { getConfig, getConfigWithCategories, saveConfig, suggest, guessType };
