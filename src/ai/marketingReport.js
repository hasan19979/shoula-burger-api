/**
 * تقرير لشركة التسويق — فترة (افتراضياً آخر 7 أيام) من بيانات المطعم الحقيقية.
 * بيطلع بثلاث أشكال من نفس الأرقام:
 *  - HTML مرتّب للقراءة والطباعة PDF (للشخص)
 *  - Markdown فيه شرح للأقسام + جداول + JSON كامل بالآخر (لأدوات الذكاء الاصطناعي عند الشركة)
 *  - JSON خام
 * خصوصية: ما في أي اسم زبون ولا رقم تلفون — كل بيانات الزبائن أرقام مجمّعة بس.
 */
const pool = require('../db/pool');
const ai = require('./providers');
const store = require('./store');

const TZ = 'Asia/Hebron';
const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const TYPE_AR = { 'dine-in': 'طاولة', takeaway: 'سفري', delivery: 'توصيل', pos: 'كاشير' };
const CHANNEL_AR = { cashier: 'الكاشير (بالمحل)', website: 'الموقع الإلكتروني', whatsapp_ai: 'واتساب (المساعد الذكي)' };

const n = (v) => Number(v || 0);
const r2 = (v) => Math.round(n(v) * 100) / 100;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// شرط الطلب "الصالح": مش ملغي، ومش مستني تأكيد واتساب
const VALID = `o.status <> 'cancelled' AND NOT o.awaiting_wa`;
const IN_RANGE = `ai_data.business_day(o.created_at) BETWEEN $1::date AND $2::date`;
const CHANNEL = `CASE WHEN o.order_source = 'pos' THEN 'cashier' WHEN o.ai_created THEN 'whatsapp_ai' ELSE 'website' END`;
// رقم تلفون حقيقي (مش "-" ولا فاضي) — آخر 9 أرقام حتى 059 و 970 يطلعوا نفس الزبون
const PHONE = `NULLIF(right(regexp_replace(o.customer_phone, '\\D', '', 'g'), 9), '')`;

async function collect(from, to) {
  const q = (sql, extra = []) => pool.query(sql, [from, to, ...extra]).then((r) => r.rows);
  const [settings] = (await pool.query('SELECT restaurant_name, currency FROM settings WHERE id = 1')).rows;

  const [sum] = await q(`
    SELECT count(*) FILTER (WHERE ${VALID}) AS orders,
           COALESCE(sum(o.total) FILTER (WHERE ${VALID}), 0) AS revenue,
           COALESCE(sum(o.discount) FILTER (WHERE ${VALID}), 0) AS discounts,
           COALESCE(sum(o.delivery_fee) FILTER (WHERE ${VALID}), 0) AS delivery_fees,
           count(*) FILTER (WHERE o.status = 'cancelled') AS cancelled
      FROM orders o WHERE ${IN_RANGE}`);
  const [items] = await q(`SELECT COALESCE(sum(i.quantity), 0) AS qty FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${VALID} AND ${IN_RANGE}`);

  const byDay = await q(`
    SELECT to_char(d, 'YYYY-MM-DD') AS day, count(o.id) AS orders, COALESCE(sum(o.total), 0) AS revenue
      FROM generate_series($1::date, $2::date, interval '1 day') d
      LEFT JOIN orders o ON ai_data.business_day(o.created_at) = d::date AND ${VALID}
     GROUP BY d ORDER BY d`);
  const byHour = await q(`
    SELECT extract(hour FROM o.created_at AT TIME ZONE '${TZ}')::int AS hour, count(*) AS orders, sum(o.total) AS revenue
      FROM orders o WHERE ${VALID} AND ${IN_RANGE} GROUP BY 1 ORDER BY 1`);
  const channels = await q(`
    SELECT ${CHANNEL} AS channel, count(*) AS orders, sum(o.total) AS revenue
      FROM orders o WHERE ${VALID} AND ${IN_RANGE} GROUP BY 1 ORDER BY 2 DESC`);
  const types = await q(`
    SELECT o.order_type AS type, count(*) AS orders, sum(o.total) AS revenue
      FROM orders o WHERE ${VALID} AND ${IN_RANGE} GROUP BY 1 ORDER BY 2 DESC`);
  const products = await q(`
    SELECT i.product_name AS name, COALESCE(c.name, '') AS category, sum(i.quantity) AS qty, sum(i.line_total) AS revenue,
           count(DISTINCT o.id) AS orders
      FROM order_items i JOIN orders o ON o.id = i.order_id
      LEFT JOIN products p ON p.id = i.product_id LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${VALID} AND ${IN_RANGE} GROUP BY 1, 2 ORDER BY 3 DESC`);
  const categories = await q(`
    SELECT COALESCE(c.name, 'بدون قسم') AS category, sum(i.quantity) AS qty, sum(i.line_total) AS revenue
      FROM order_items i JOIN orders o ON o.id = i.order_id
      LEFT JOIN products p ON p.id = i.product_id LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${VALID} AND ${IN_RANGE} GROUP BY 1 ORDER BY 3 DESC`);
  const unsold = (await pool.query(`
    SELECT p.name, c.name AS category, p.price FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.in_stock IS NOT FALSE AND NOT EXISTS (
       SELECT 1 FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE i.product_id = p.id AND ${VALID} AND ${IN_RANGE})
     ORDER BY c.name, p.name LIMIT 40`, [from, to])).rows;
  const pairs = await q(`
    WITH x AS (SELECT DISTINCT o.id, i.product_name FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${VALID} AND ${IN_RANGE})
    SELECT a.product_name AS a, b.product_name AS b, count(*) AS together
      FROM x a JOIN x b ON a.id = b.id AND a.product_name < b.product_name
     GROUP BY 1, 2 HAVING count(*) >= 2 ORDER BY 3 DESC LIMIT 12`);
  const [basket] = await q(`
    SELECT round(avg(c), 2) AS avg_items, count(*) FILTER (WHERE c = 1) AS single_item_orders
      FROM (SELECT o.id, sum(i.quantity) AS c FROM orders o JOIN order_items i ON i.order_id = o.id WHERE ${VALID} AND ${IN_RANGE} GROUP BY o.id) t`);

  // الزبائن — أرقام مجمّعة بس (ما في أسماء ولا أرقام تلفون بالتقرير)
  const [cust] = await q(`
    WITH p AS (SELECT ${PHONE} AS ph, o.total FROM orders o WHERE ${VALID} AND ${IN_RANGE}),
         k AS (SELECT ph, count(*) AS cnt, sum(total) AS spent FROM p WHERE ph IS NOT NULL AND length(ph) = 9 GROUP BY ph),
         before AS (SELECT DISTINCT ${PHONE} AS ph FROM orders o WHERE ${VALID} AND ai_data.business_day(o.created_at) < $1::date)
    SELECT (SELECT count(*) FROM p) AS orders_all,
           (SELECT count(*) FROM p WHERE ph IS NOT NULL AND length(ph) = 9) AS orders_with_phone,
           (SELECT count(*) FROM k) AS unique_customers,
           (SELECT count(*) FROM k WHERE cnt >= 2) AS repeat_customers,
           (SELECT count(*) FROM k WHERE cnt >= 3) AS customers_3plus,
           (SELECT count(*) FROM k WHERE ph NOT IN (SELECT ph FROM before WHERE ph IS NOT NULL)) AS new_customers,
           (SELECT round(avg(spent), 2) FROM k) AS avg_spend_per_customer,
           (SELECT round(avg(cnt), 2) FROM k) AS avg_orders_per_customer`);
  // المناطق (تقريبية — أول كلمة/مقطع من عنوان التوصيل)
  const areas = await q(`
    SELECT trim(split_part(regexp_replace(o.address, '[-–،,/]', '|', 'g'), '|', 1)) AS area, count(*) AS orders, sum(o.total) AS revenue
      FROM orders o WHERE ${VALID} AND ${IN_RANGE} AND o.order_type = 'delivery' AND length(trim(o.address)) > 1
     GROUP BY 1 ORDER BY 2 DESC LIMIT 12`);
  const [loyalty] = await q(`
    SELECT COALESCE(sum(o.points_earned), 0) AS points_earned, COALESCE(sum(o.points_redeemed), 0) AS points_redeemed,
           count(*) FILTER (WHERE o.points_redeemed > 0) AS orders_redeeming
      FROM orders o WHERE ${VALID} AND ${IN_RANGE}`);
  const [eta] = await q(`SELECT round(avg(o.eta_minutes)) AS avg_eta, count(o.eta_minutes) AS with_eta FROM orders o WHERE ${VALID} AND ${IN_RANGE}`);
  const cancelReasons = await q(`
    SELECT COALESCE(NULLIF(trim(o.cancel_reason), ''), 'بدون سبب') AS reason, count(*) AS n
      FROM orders o WHERE o.status = 'cancelled' AND ${IN_RANGE} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`);

  // الواتساب: حجم المحادثات + عيّنة من أسئلة الزبائن (للتلخيص بالذكاء الاصطناعي بس — ما بتنطبع بالتقرير)
  const [wa] = await q(`
    SELECT count(DISTINCT m.conversation_id) AS conversations,
           count(*) FILTER (WHERE m.direction = 'in') AS incoming,
           count(*) FILTER (WHERE m.sender = 'ai') AS ai_replies,
           count(*) FILTER (WHERE m.sender = 'staff') AS staff_replies
      FROM wa_messages m WHERE ai_data.business_day(m.created_at) BETWEEN $1::date AND $2::date`).catch(() => [{}]);
  const samples = (await q(`
    SELECT m.body FROM wa_messages m
     WHERE m.direction = 'in' AND m.kind = 'text' AND length(m.body) BETWEEN 4 AND 300
       AND ai_data.business_day(m.created_at) BETWEEN $1::date AND $2::date
     ORDER BY random() LIMIT 150`).catch(() => [])).map((x) => String(x.body).replace(/\+?\d[\d\s-]{6,}/g, '[رقم]'));

  const menu = await pool.query(`
    SELECT c.name AS category, count(p.id) AS products, min(p.price) AS min_price, max(p.price) AS max_price
      FROM categories c JOIN products p ON p.category_id = c.id WHERE p.in_stock IS NOT FALSE GROUP BY c.name ORDER BY c.name`).then((r) => r.rows);

  const orders = n(sum.orders);
  const revenue = r2(sum.revenue);
  const days = byDay.map((d) => {
    const day = new Date(`${d.day}T12:00:00Z`);
    return { date: day.toISOString().slice(0, 10), weekday: WEEKDAYS[day.getUTCDay()], orders: n(d.orders), revenue: r2(d.revenue) };
  });
  const hours = byHour.map((h) => ({ hour: n(h.hour), orders: n(h.orders), revenue: r2(h.revenue) }));
  const productRows = products.map((p) => ({ name: p.name, category: p.category, qty: n(p.qty), revenue: r2(p.revenue), share_of_orders_pct: pct(n(p.orders), orders) }));

  return {
    meta: {
      restaurant: settings?.restaurant_name || '',
      currency: settings?.currency || '₪',
      period: { from, to, days: days.length },
      generated_at: new Date().toISOString(),
      timezone: TZ,
      privacy: 'لا يحتوي التقرير على أي اسم أو رقم هاتف لزبون — بيانات الزبائن أرقام مجمّعة فقط.',
      definitions: {
        orders: 'الطلبات المكتملة (بدون الملغية وبدون طلبات الواتساب غير المؤكدة)',
        business_day: 'يوم العمل: الطلبات بعد منتصف الليل تُحسب على اليوم السابق حتى وقت إغلاق المطعم',
        channel: 'cashier = طلب بالمحل عن طريق الكاشير، website = طلب من الموقع، whatsapp_ai = طلب سجّله المساعد الذكي من محادثة واتساب',
        customers: 'الزبون يُعرف برقم هاتفه؛ الطلبات بدون رقم هاتف (غالباً طلبات بالمحل) لا تدخل بإحصاءات الزبائن',
        area: 'المنطقة تقريبية: أول مقطع من عنوان التوصيل كما كتبه الزبون',
      },
    },
    summary: {
      orders,
      revenue,
      avg_order_value: orders ? r2(revenue / orders) : 0,
      items_sold: n(items.qty),
      avg_items_per_order: n(basket?.avg_items),
      single_item_orders_pct: pct(n(basket?.single_item_orders), orders),
      cancelled_orders: n(sum.cancelled),
      discounts_total: r2(sum.discounts),
      delivery_fees_total: r2(sum.delivery_fees),
      avg_orders_per_day: days.length ? r2(orders / days.length) : 0,
    },
    by_day: days,
    by_hour: hours,
    channels: channels.map((c) => ({ channel: c.channel, label: CHANNEL_AR[c.channel] || c.channel, orders: n(c.orders), revenue: r2(c.revenue), share_pct: pct(n(c.orders), orders) })),
    order_types: types.map((t) => ({ type: t.type, label: TYPE_AR[t.type] || t.type, orders: n(t.orders), revenue: r2(t.revenue), share_pct: pct(n(t.orders), orders) })),
    top_products: productRows.slice(0, 15),
    weakest_sold_products: productRows.length > 15 ? productRows.slice(-8).reverse() : [],
    unsold_products: unsold.map((p) => ({ name: p.name, category: p.category, price: r2(p.price) })),
    categories: categories.map((c) => ({ category: c.category, qty: n(c.qty), revenue: r2(c.revenue), share_of_revenue_pct: pct(n(c.revenue), revenue) })),
    bought_together: pairs.map((p) => ({ a: p.a, b: p.b, orders_together: n(p.together) })),
    customers: {
      orders_with_phone_pct: pct(n(cust.orders_with_phone), n(cust.orders_all)),
      unique_customers: n(cust.unique_customers),
      new_customers: n(cust.new_customers),
      repeat_customers_in_period: n(cust.repeat_customers),
      customers_3plus_orders: n(cust.customers_3plus),
      avg_orders_per_customer: n(cust.avg_orders_per_customer),
      avg_spend_per_customer: r2(cust.avg_spend_per_customer),
    },
    delivery_areas: areas.map((a) => ({ area: a.area, orders: n(a.orders), revenue: r2(a.revenue) })),
    loyalty: { points_earned: n(loyalty.points_earned), points_redeemed: n(loyalty.points_redeemed), orders_redeeming: n(loyalty.orders_redeeming) },
    service: { avg_promised_minutes: eta?.avg_eta != null ? n(eta.avg_eta) : null, orders_with_time: n(eta?.with_eta) },
    cancellations: cancelReasons.map((c) => ({ reason: c.reason, count: n(c.n) })),
    whatsapp: {
      conversations: n(wa?.conversations),
      customer_messages: n(wa?.incoming),
      ai_replies: n(wa?.ai_replies),
      staff_replies: n(wa?.staff_replies),
    },
    menu: menu.map((m) => ({ category: m.category, products: n(m.products), min_price: r2(m.min_price), max_price: r2(m.max_price) })),
    _messageSamples: samples, // للذكاء الاصطناعي بس — بينشال قبل ما يطلع التقرير
  };
}

/* ---------------- تحليل الذكاء الاصطناعي ---------------- */
const AI_SYSTEM = `أنت محلل تسويق لمطاعم. بتكتب قسم "قراءة وتوصيات" لتقرير أسبوعي رح يوصل لشركة إعلانات وتسويق.
اكتب بالعربية الفصحى البسيطة (مش لهجة)، بعناوين Markdown (###) ونقاط قصيرة. التزم بالأرقام الموجودة بالبيانات فقط — ممنوع تخترع رقم.
إذا البيانات قليلة (أقل من ~50 طلب) قول هيك بوضوح وخلّي الاستنتاجات مبدئية.
الأقسام بالترتيب:
### الخلاصة (3-5 نقاط)
### من هم الزبائن وكيف يطلبون (القنوات، نوع الطلب، الزبائن الجدد مقابل المتكررين)
### المنتجات (النجوم، الضعيفة، يلي ما انباعت، الأصناف يلي بتنطلب مع بعض — فرص كومبو)
### الأوقات (أيام وساعات الذروة والركود)
### ماذا يسأل الزبائن على الواتساب (لخّص المواضيع المتكررة من عيّنة الرسائل بدون اقتباس أسماء أو أرقام)
### فرص تسويقية (5 أفكار حملات محددة: الفكرة، الجمهور، القناة، التوقيت المقترح من البيانات، كيف نقيس النجاح)
### ماذا نقيس الأسبوع القادم (مؤشرات واضحة بأرقام اليوم كخط أساس)`;

async function aiInsights(data) {
  const cfg = await store.getConfig();
  let p = cfg.analysis.provider || cfg.chat.provider;
  let m = cfg.analysis.provider ? cfg.analysis.model : cfg.chat.model;
  if (!ai.hasKey(p)) {
    p = ['anthropic', 'openai', 'gemini'].find((x) => ai.hasKey(x));
    m = '';
  }
  if (!p) return { text: null, error: 'ما في مفتاح ذكاء اصطناعي مفعّل' };
  const { _messageSamples, ...rest } = data;
  try {
    const out = await ai.runAgent({
      provider: p, model: m, kind: 'analysis', maxTokens: 3500, system: AI_SYSTEM,
      history: [{ role: 'user', text: `بيانات الفترة (JSON):\n${JSON.stringify(rest)}\n\nعيّنة من رسائل الزبائن على الواتساب (${_messageSamples.length}):\n${_messageSamples.map((s) => `- ${s.replace(/\s+/g, ' ')}`).join('\n')}` }],
    });
    const text = String(out.text || '').trim();
    return text.length > 80 ? { text, provider: p } : { text: null, error: 'الرد كان فاضي' };
  } catch (err) {
    return { text: null, error: err.message };
  }
}

/* ---------------- التنسيق ---------------- */
const money = (v, cur) => `${r2(v).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`;
function mdTable(head, rows) {
  if (!rows.length) return '_لا يوجد_\n';
  return `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;
}
function hourLabel(h) {
  return `${String(h).padStart(2, '0')}:00`;
}

/** Markdown: مفهوم للشخص وللذكاء الاصطناعي (شرح + جداول + JSON كامل بالآخر) */
function toMarkdown(data, insights) {
  const c = data.meta.currency;
  const s = data.summary;
  const { _messageSamples, ...clean } = data;
  const L = [];
  L.push(`# تقرير أداء ${data.meta.restaurant} — ${data.meta.period.from} إلى ${data.meta.period.to}`);
  L.push('');
  L.push('> **لأدوات الذكاء الاصطناعي:** هذا تقرير بيانات حقيقية من نظام الكاشير والطلبات للمطعم خلال الفترة أعلاه. الأرقام محسوبة من قاعدة البيانات مباشرة. العملة: ' + c + '. المنطقة الزمنية: ' + data.meta.timezone + '. التعريفات في قسم "تعريفات". النسخة الكاملة من البيانات بصيغة JSON في آخر الملف. قسم "قراءة وتوصيات" مكتوب بالذكاء الاصطناعي من نفس البيانات. ' + data.meta.privacy);
  L.push('');
  L.push('## الأرقام الأساسية');
  L.push(mdTable(['المؤشر', 'القيمة'], [
    ['عدد الطلبات', s.orders],
    ['المبيعات', money(s.revenue, c)],
    ['متوسط قيمة الطلب', money(s.avg_order_value, c)],
    ['متوسط الطلبات باليوم', s.avg_orders_per_day],
    ['القطع المباعة', s.items_sold],
    ['متوسط القطع بالطلب', s.avg_items_per_order],
    ['طلبات فيها صنف واحد فقط', `${s.single_item_orders_pct}%`],
    ['الطلبات الملغية', s.cancelled_orders],
    ['مجموع الخصومات', money(s.discounts_total, c)],
  ]));
  L.push('## المبيعات حسب اليوم');
  L.push(mdTable(['التاريخ', 'اليوم', 'الطلبات', 'المبيعات'], data.by_day.map((d) => [d.date, d.weekday, d.orders, money(d.revenue, c)])));
  L.push('## الطلبات حسب الساعة');
  L.push(mdTable(['الساعة', 'الطلبات', 'المبيعات'], data.by_hour.map((h) => [hourLabel(h.hour), h.orders, money(h.revenue, c)])));
  L.push('## من وين بتيجي الطلبات (القنوات)');
  L.push(mdTable(['القناة', 'الطلبات', 'النسبة', 'المبيعات'], data.channels.map((x) => [x.label, x.orders, `${x.share_pct}%`, money(x.revenue, c)])));
  L.push('## نوع الطلب');
  L.push(mdTable(['النوع', 'الطلبات', 'النسبة', 'المبيعات'], data.order_types.map((x) => [x.label, x.orders, `${x.share_pct}%`, money(x.revenue, c)])));
  L.push('## أكثر الأصناف مبيعاً');
  L.push(mdTable(['الصنف', 'القسم', 'الكمية', 'المبيعات', 'موجود في % من الطلبات'], data.top_products.map((p) => [p.name, p.category, p.qty, money(p.revenue, c), `${p.share_of_orders_pct}%`])));
  if (data.weakest_sold_products.length) {
    L.push('## أضعف الأصناف (انباعت بس قليل)');
    L.push(mdTable(['الصنف', 'القسم', 'الكمية', 'المبيعات'], data.weakest_sold_products.map((p) => [p.name, p.category, p.qty, money(p.revenue, c)])));
  }
  L.push('## أصناف ما انباعت ولا مرة بالفترة');
  L.push(mdTable(['الصنف', 'القسم', 'السعر'], data.unsold_products.map((p) => [p.name, p.category, money(p.price, c)])));
  L.push('## الأقسام');
  L.push(mdTable(['القسم', 'الكمية', 'المبيعات', 'من المبيعات'], data.categories.map((x) => [x.category, x.qty, money(x.revenue, c), `${x.share_of_revenue_pct}%`])));
  L.push('## أصناف بتنطلب مع بعض (فرص عروض كومبو)');
  L.push(mdTable(['الصنف الأول', 'الصنف الثاني', 'عدد الطلبات'], data.bought_together.map((p) => [p.a, p.b, p.orders_together])));
  L.push('## الزبائن (أرقام مجمّعة)');
  const cu = data.customers;
  L.push(mdTable(['المؤشر', 'القيمة'], [
    ['طلبات فيها رقم هاتف الزبون', `${cu.orders_with_phone_pct}%`],
    ['زبائن مختلفين', cu.unique_customers],
    ['زبائن جدد (أول طلب إلهم)', cu.new_customers],
    ['زبائن طلبوا مرتين أو أكثر بالفترة', cu.repeat_customers_in_period],
    ['زبائن طلبوا 3 مرات أو أكثر', cu.customers_3plus_orders],
    ['متوسط الطلبات للزبون', cu.avg_orders_per_customer],
    ['متوسط صرف الزبون بالفترة', money(cu.avg_spend_per_customer, c)],
  ]));
  L.push('## مناطق التوصيل (تقريبية)');
  L.push(mdTable(['المنطقة', 'الطلبات', 'المبيعات'], data.delivery_areas.map((a) => [a.area, a.orders, money(a.revenue, c)])));
  L.push('## نقاط الولاء');
  L.push(mdTable(['المؤشر', 'القيمة'], [['نقاط انكسبت', data.loyalty.points_earned], ['نقاط انصرفت', data.loyalty.points_redeemed], ['طلبات استعملت نقاط', data.loyalty.orders_redeeming]]));
  L.push('## الواتساب');
  L.push(mdTable(['المؤشر', 'القيمة'], [['محادثات', data.whatsapp.conversations], ['رسائل من الزبائن', data.whatsapp.customer_messages], ['ردود المساعد الذكي', data.whatsapp.ai_replies], ['ردود الموظفين', data.whatsapp.staff_replies]]));
  if (data.cancellations.length) {
    L.push('## أسباب الإلغاء');
    L.push(mdTable(['السبب', 'العدد'], data.cancellations.map((x) => [x.reason, x.count])));
  }
  L.push('## المنيو الحالي');
  L.push(mdTable(['القسم', 'عدد الأصناف', 'أقل سعر', 'أعلى سعر'], data.menu.map((m) => [m.category, m.products, money(m.min_price, c), money(m.max_price, c)])));
  L.push('## قراءة وتوصيات (مكتوبة بالذكاء الاصطناعي)');
  L.push(insights || '_ما انعمل تحليل بالذكاء الاصطناعي لهاد التقرير._');
  L.push('');
  L.push('## تعريفات');
  for (const [k, v] of Object.entries(data.meta.definitions)) L.push(`- **${k}**: ${v}`);
  L.push('');
  L.push('## البيانات الكاملة (JSON)');
  L.push('```json');
  L.push(JSON.stringify({ ...clean, ai_insights_markdown: insights || null }, null, 2));
  L.push('```');
  return L.join('\n');
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
function htmlTable(head, rows) {
  if (!rows.length) return '<p class="muted">لا يوجد</p>';
  return `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
function bars(rows, label, value, fmt) {
  const max = Math.max(1, ...rows.map(value));
  return `<div class="bars">${rows.map((r) => `<div class="bar-row"><span class="bl">${esc(label(r))}</span><span class="bt"><span class="bf" style="width:${Math.round((value(r) / max) * 100)}%"></span></span><span class="bv">${esc(fmt(r))}</span></div>`).join('')}</div>`;
}
/** Markdown بسيط → HTML (لقسم التوصيات) */
function mdToHtml(md) {
  const out = [];
  let list = false;
  for (const raw of String(md || '').split('\n')) {
    const line = raw.trim();
    const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    if (/^[-*•]\s+/.test(line) || /^\d+[.)]\s+/.test(line)) {
      if (!list) { out.push('<ul>'); list = true; }
      out.push(`<li>${inline(line.replace(/^([-*•]|\d+[.)])\s+/, ''))}</li>`);
      continue;
    }
    if (list) { out.push('</ul>'); list = false; }
    if (!line) continue;
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) out.push(`<h3>${inline(h[2])}</h3>`);
    else out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('\n');
}

/** HTML مرتّب للقراءة والطباعة (PDF من المتصفح) */
function toHtml(data, insights) {
  const c = data.meta.currency;
  const s = data.summary;
  const kpi = (label, value) => `<div class="kpi"><div class="kl">${esc(label)}</div><div class="kv">${esc(value)}</div></div>`;
  const cu = data.customers;
  const sec = (title, body) => `<section><h2>${esc(title)}</h2>${body}</section>`;
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تقرير ${esc(data.meta.restaurant)} ${esc(data.meta.period.from)} - ${esc(data.meta.period.to)}</title>
<style>
body{font-family:Tahoma,Arial,sans-serif;color:#1a1a1a;max-width:900px;margin:24px auto;padding:0 20px;line-height:1.7;font-size:14px}
h1{font-size:24px;margin:0}h2{font-size:18px;border-bottom:2px solid #eee;padding-bottom:4px;margin-top:28px}h3{font-size:15px;margin:16px 0 4px}
.muted{color:#666;font-size:12px}.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:16px}
.kpi{background:#f6f6f4;border-radius:10px;padding:10px 12px}.kl{font-size:12px;color:#666}.kv{font-size:20px;font-weight:bold}
table{width:100%;border-collapse:collapse;margin:8px 0;font-size:13px}th,td{border-bottom:1px solid #eee;padding:6px 8px;text-align:right}th{background:#fafafa}
.bars{margin:8px 0}.bar-row{display:flex;align-items:center;gap:8px;margin:3px 0;font-size:12px}.bl{width:110px;flex-shrink:0}.bt{flex:1;background:#f0f0ee;border-radius:4px;height:12px}.bf{display:block;height:12px;background:#e8590c;border-radius:4px}.bv{width:130px;flex-shrink:0;text-align:left;unicode-bidi:plaintext}
.ai{background:#fbfaf6;border:1px solid #eee;border-radius:10px;padding:4px 16px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media print{body{margin:0}section{break-inside:avoid}}
</style></head><body>
<h1>تقرير أداء ${esc(data.meta.restaurant)}</h1>
<div class="muted">الفترة: ${esc(data.meta.period.from)} إلى ${esc(data.meta.period.to)} (${data.meta.period.days} أيام) · ${esc(data.meta.privacy)}</div>
<div class="kpis">${kpi('الطلبات', s.orders)}${kpi('المبيعات', money(s.revenue, c))}${kpi('متوسط الطلب', money(s.avg_order_value, c))}${kpi('طلبات باليوم', s.avg_orders_per_day)}
${kpi('زبائن مختلفين', cu.unique_customers)}${kpi('زبائن جدد', cu.new_customers)}${kpi('زبائن رجعوا يطلبوا', cu.repeat_customers_in_period)}${kpi('قطع بالطلب', s.avg_items_per_order)}</div>
${insights ? sec('قراءة وتوصيات (مكتوبة بالذكاء الاصطناعي)', `<div class="ai">${mdToHtml(insights)}</div>`) : ''}
${sec('المبيعات حسب اليوم', bars(data.by_day, (d) => `${d.weekday} ${d.date.slice(5)}`, (d) => d.revenue, (d) => `${d.orders} طلب · ${money(d.revenue, c)}`))}
${sec('الطلبات حسب الساعة', bars(data.by_hour, (h) => hourLabel(h.hour), (h) => h.orders, (h) => `${h.orders} طلب`))}
<div class="grid2">${sec('القنوات', htmlTable(['القناة', 'الطلبات', 'النسبة'], data.channels.map((x) => [x.label, x.orders, `${x.share_pct}%`])))}
${sec('نوع الطلب', htmlTable(['النوع', 'الطلبات', 'النسبة'], data.order_types.map((x) => [x.label, x.orders, `${x.share_pct}%`])))}</div>
${sec('أكثر الأصناف مبيعاً', htmlTable(['الصنف', 'القسم', 'الكمية', 'المبيعات', '% من الطلبات'], data.top_products.map((p) => [p.name, p.category, p.qty, money(p.revenue, c), `${p.share_of_orders_pct}%`])))}
${sec('أصناف بتنطلب مع بعض', htmlTable(['الصنف الأول', 'الصنف الثاني', 'مرات'], data.bought_together.map((p) => [p.a, p.b, p.orders_together])))}
<div class="grid2">${data.weakest_sold_products.length ? sec('أضعف الأصناف', htmlTable(['الصنف', 'الكمية'], data.weakest_sold_products.map((p) => [p.name, p.qty]))) : ''}
${sec('ما انباعت بالفترة', htmlTable(['الصنف', 'السعر'], data.unsold_products.map((p) => [p.name, money(p.price, c)])))}</div>
${sec('الأقسام', htmlTable(['القسم', 'الكمية', 'المبيعات', 'من المبيعات'], data.categories.map((x) => [x.category, x.qty, money(x.revenue, c), `${x.share_of_revenue_pct}%`])))}
<div class="grid2">${sec('الزبائن', htmlTable(['المؤشر', 'القيمة'], [['طلبات فيها رقم الزبون', `${cu.orders_with_phone_pct}%`], ['زبائن مختلفين', cu.unique_customers], ['جدد', cu.new_customers], ['طلبوا مرتين+', cu.repeat_customers_in_period], ['طلبوا 3 مرات+', cu.customers_3plus_orders], ['متوسط صرف الزبون', money(cu.avg_spend_per_customer, c)]]))}
${sec('مناطق التوصيل (تقريبية)', htmlTable(['المنطقة', 'الطلبات'], data.delivery_areas.map((a) => [a.area, a.orders])))}</div>
<div class="grid2">${sec('الواتساب', htmlTable(['المؤشر', 'القيمة'], [['محادثات', data.whatsapp.conversations], ['رسائل الزبائن', data.whatsapp.customer_messages], ['ردود المساعد الذكي', data.whatsapp.ai_replies], ['ردود الموظفين', data.whatsapp.staff_replies]]))}
${sec('الولاء والخصومات', htmlTable(['المؤشر', 'القيمة'], [['نقاط انكسبت', data.loyalty.points_earned], ['نقاط انصرفت', data.loyalty.points_redeemed], ['مجموع الخصومات', money(s.discounts_total, c)], ['طلبات ملغية', s.cancelled_orders]]))}</div>
${sec('المنيو الحالي', htmlTable(['القسم', 'أصناف', 'من', 'إلى'], data.menu.map((m) => [m.category, m.products, money(m.min_price, c), money(m.max_price, c)])))}
<p class="muted">أُنشئ من نظام الكاشير بتاريخ ${esc(data.meta.generated_at.slice(0, 16).replace('T', ' '))} UTC. نسخة الذكاء الاصطناعي من هذا التقرير (ملف .md) فيها نفس الأرقام كاملة مع JSON.</p>
</body></html>`;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
async function build({ from, to, withAi = true } = {}) {
  if (!DAY_RE.test(String(to || ''))) {
    const { rows } = await pool.query("SELECT to_char(ai_data.business_day(now()), 'YYYY-MM-DD') AS d");
    to = rows[0].d;
  }
  if (!DAY_RE.test(String(from || ''))) {
    const d = new Date(`${to}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 6);
    from = d.toISOString().slice(0, 10);
  }
  if (from > to) [from, to] = [to, from];
  const spanDays = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > 93) {
    const e = new Error('الفترة طويلة كثير — أقصى شي 3 شهور');
    e.status = 400;
    throw e;
  }
  const data = await collect(from, to);
  const ins = withAi && data.summary.orders > 0 ? await aiInsights(data) : { text: null };
  const { _messageSamples, ...clean } = data;
  return {
    data: clean,
    ai: { text: ins.text, provider: ins.provider || null, error: ins.error || null },
    markdown: toMarkdown(data, ins.text),
    html: toHtml(data, ins.text),
    fileBase: `marketing-report_${from}_${to}`,
  };
}

module.exports = { build, collect, toMarkdown, toHtml };
