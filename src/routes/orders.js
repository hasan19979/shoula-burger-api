const express = require('express');
const pool = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');
const requireAuth = require('../middleware/auth');
const requireStaffAuth = require('../middleware/staffAuth');
const requireAnyAuth = require('../middleware/anyAuth');
const { deductForOrderItems, restockForOrderItems } = require('./inventory');
const { broadcast } = require('../realtime');

const router = express.Router();

/** بعد أي تعديل على طلب — منبلّغ باقي الأجهزة (بدل ما يضلوا يسألوا السيرفر كل شوي) */
function notifyOrdersChanged(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) broadcast('orders-changed', { id: req.params.id });
    return json(body);
  };
  next();
}


const VALID_STATUSES = ['pending', 'accepted', 'preparing', 'ready', 'delivered', 'cancelled'];
const VALID_TYPES = ['dine-in', 'delivery', 'takeaway', 'pos'];

/**
 * رقم الطلب: تاريخ اليوم + رقم متسلسل لهاد اليوم — مثلاً 1106-023 = ٦ نوفمبر، الطلب رقم 23.
 * اليوم = يوم العمل حسب توقيت المطعم وساعات الدوام (مش توقيت السيرفر ولا نص الليل)، وبيبلّش من 001 كل يوم.
 * العدّاد بنفس معاملة حفظ الطلب: لو الحفظ فشل، العدّاد بيرجع معه — فما في أرقام ناقصة.
 * طلب بدون نت بياخد رقم من يوم البيعة الحقيقي (مش يوم الإرسال).
 */
const businessDay = require('../businessDay');
const delivery = require('../delivery'); // رسائل الديلفري على الواتساب
async function nextOrderNo(client, createdAt) {
  // يوم العمل: بيخلص مع انتهاء الدوام (من الإعدادات) — طلب بعد نص الليل وقبل الفتحة الجاية بيتبع يوم امبارح
  const cutoff = await businessDay.getCutoff();
  // العدّاد ما بينزل أبداً تحت أعلى رقم موجود فعلاً لهاد اليوم (احتياط لو العدّاد انمسح أو انعمل بنسخة قديمة)
  const { rows } = await client.query(
    `WITH d AS (SELECT (((COALESCE($1::timestamptz, now()) AT TIME ZONE $2) - make_interval(mins => $3))::date) AS day),
          m AS (SELECT COALESCE(MAX(daily_seq), 0) AS mx FROM orders, d WHERE orders.order_day = d.day)
     INSERT INTO order_counters (day, last)
       SELECT d.day, m.mx + 1 FROM d, m
     ON CONFLICT (day) DO UPDATE SET last = GREATEST(order_counters.last, (SELECT mx FROM m)) + 1
     RETURNING to_char(day, 'YYYY-MM-DD') AS day, to_char(day, 'MMDD') AS mmdd, last`,
    [createdAt || null, businessDay.TZ, cutoff]
  );
  const { day, mmdd, last } = rows[0];
  return { orderNo: `${mmdd}-${String(last).padStart(3, '0')}`, orderDay: day, dailySeq: last };
}

// كل أصناف الطلب بإدخال واحد (مش رحلة لكل صنف)
async function insertOrderItems(client, orderId, preparedItems) {
  if (!preparedItems.length) return;
  const params = [];
  const values = preparedItems.map((item) => {
    const base = params.length;
    params.push(orderId, item.product_id, item.product_name, item.quantity, item.unit_price, item.included_ingredients, item.line_total, item.item_meta);
    return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8})`;
  });
  await client.query(
    `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, included_ingredients, line_total, item_meta)
     VALUES ${values.join(',')}`,
    params
  );
}

// تسعير أصناف الطلب من قاعدة البيانات — مشترك بين إنشاء طلب جديد وتعديل طلب موجود،
// حتى يستحيل يتسعّر الطلب المعدّل بطريقة مختلفة عن الجديد
// allowPriceOverride: الكاشير بس (طلب من الكاشير أو تعديل طلب) — طلبات الموقع ما بتقدر تغيّر السعر أبداً
// keepIds: أصناف كانت بالطلب الأصلي (تعديل طلب) — مقبولة حتى لو خلصت بعدين، لأنها انباعت أصلاً
// lenient = طلب من الموظفين (الكاشير/تعديل طلب): ما بيوقف أبداً — الصنف الخالص بينباع، والصنف المحذوف بينحفظ
// باسمه وسعره من الجهاز، والسعر الغلط بيرجع لسعر القائمة. (طلبات الموقع والمساعد بيضل عليها التحقق الكامل)
async function priceOrderItems(client, items, { allowPriceOverride = false, allowOutOfStock = false, keepIds = null, lenient = false } = {}) {
  await require('../restock').restockDue();
  // كل قراءات الأسعار (أصناف، تعديلات، أنواع، إضافات) بنفس اللحظة على اتصالات منفصلة —
  // قراءة بس، فما بتحتاج معاملة الطلب، وبتوفّر 3 رحلات متتالية لقاعدة البيانات
  const productIds = items.map(i => i.productId);
  const allModifierOptionIds = [...new Set(items.flatMap(i => i.modifierOptionIds || []))];
  const allVariantIds = [...new Set(items.map(i => i.variantId).filter(Boolean))];
  const productIdsForAddons = [...new Set(items.map(i => Number(i.productId)).filter(Boolean))];
  const none = Promise.resolve({ rows: [] });
  const [{ rows: dbProducts }, { rows: modOptions }, { rows: variantRows }, { rows: addonRows }, allowOOS] = await Promise.all([
    pool.query(
      `SELECT p.id, p.name, p.price, p.in_stock, COALESCE(c.print_order, 999) AS category_print_order, c.name AS category_name
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.id = ANY($1)`,
      [productIds]
    ),
    // أسعار خيارات التعديلات (Modifiers) — من قاعدة البيانات دايماً، مش من المتصفح
    allModifierOptionIds.length ? pool.query('SELECT id, name, price FROM modifier_options WHERE id = ANY($1)', [allModifierOptionIds]) : none,
    // خيارات النوع/الحجم (عادي/دبل/تربل)
    allVariantIds.length ? pool.query('SELECT id, product_id, name, price_delta FROM product_variants WHERE id = ANY($1)', [allVariantIds]) : none,
    // الإضافات الاختيارية (زي "جبنة إضافية +3")
    productIdsForAddons.length
      ? pool.query('SELECT product_id, name, price FROM product_ingredients WHERE product_id = ANY($1) AND default_included = false', [productIdsForAddons])
      : none,
    allowOutOfStock, // ممكن تكون Promise (إعداد الكاشير) — بتنقرا بنفس الوقت
  ]);
  allowOutOfStock = !!allowOOS;
  const productById = Object.fromEntries(dbProducts.map(p => [p.id, p]));
  const modifierOptionsById = Object.fromEntries(modOptions.map(o => [o.id, o]));
  const variantsById = Object.fromEntries(variantRows.map(v => [v.id, v]));
  const addonPriceByKey = {};
  for (const r of addonRows) addonPriceByKey[`${r.product_id}::${r.name}`] = Number(r.price);

  let subtotal = 0;
  const preparedItems = [];
  for (const item of items) {
    const product = productById[item.productId];
    if (!product && lenient) {
      // الصنف انحذف (مثلاً من جهاز تاني والطلب انعمل بدون نت) — بنحفظ السطر باسمه وسعره من الجهاز
      const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
      const p = Number(item.unitPrice);
      const unitPrice = Number.isFinite(p) && p >= 0 && p <= 100000 ? Math.round(p * 100) / 100 : 0;
      subtotal += unitPrice * qty;
      preparedItems.push({
        product_id: null,
        product_name: String(item.productName || 'صنف محذوف').slice(0, 200),
        quantity: qty,
        unit_price: unitPrice,
        included_ingredients: JSON.stringify(item.includedIngredients || []),
        line_total: unitPrice * qty,
        print_order: 999,
        category_name: null,
        item_meta: JSON.stringify({ note: typeof item.itemNote === 'string' ? item.itemNote : '', missingProductId: item.productId }),
      });
      continue;
    }
    if (!product) return { error: { status: 400, message: `صنف غير موجود (id: ${item.productId})` } };
    if (!product.in_stock && !allowOutOfStock && !lenient && !(keepIds && keepIds.has(String(product.id)))) return { error: { status: 409, message: `الصنف "${product.name}" نفذت كميته حالياً` } };
    const qty = Math.max(1, parseInt(item.quantity, 10) || 1);

    const selectedOptions = (item.modifierOptionIds || []).map(id => modifierOptionsById[id]).filter(Boolean);
    const modifiersUnitPrice = selectedOptions.reduce((sum, o) => sum + Number(o.price), 0);
    const selectedVariant = item.variantId ? variantsById[item.variantId] : null;
    const variantUnitPrice = selectedVariant ? Number(selectedVariant.price_delta) : 0;
    // بنحسب بس الإضافات يلي فعلاً مسجّلة كإضافة اختيارية لهاد الصنف — أي اسم تاني بيتجاهل
    const addedNames = Array.isArray(item.addedIngredients) ? [...new Set(item.addedIngredients)] : [];
    const addonsUnitPrice = addedNames.reduce((sum, n) => sum + (addonPriceByKey[`${product.id}::${n}`] || 0), 0);
    const catalogUnitPrice = Number(product.price) + modifiersUnitPrice + variantUnitPrice + addonsUnitPrice;
    // سعر معدّل لحظياً من الكاشير لهاد السطر بس — بنحفظ السعر الأصلي جنبه حتى يضل واضح بالسجل
    const overrideRaw = item.unitPriceOverride;
    let hasOverride = allowPriceOverride && overrideRaw !== undefined && overrideRaw !== null && overrideRaw !== '';
    if (hasOverride) {
      const v = Number(overrideRaw);
      if ((!Number.isFinite(v) || v < 0 || v > 100000) && lenient) hasOverride = false; // سعر غلط → سعر القائمة بدل الرفض
      else if (!Number.isFinite(v) || v < 0 || v > 100000) {
        return { error: { status: 400, message: `سعر غير صالح للصنف "${product.name}"` } };
      }
    }
    const unitPrice = hasOverride ? Math.round(Number(overrideRaw) * 100) / 100 : catalogUnitPrice;
    const lineTotal = unitPrice * qty;
    subtotal += lineTotal;

    // بنضيف اسم النوع المختار (زي "دبل") لاسم الصنف نفسه، حتى يبين واضح بكل الفواتير بدون ما نلمس كل قالب طباعة لحاله
    const displayName = selectedVariant ? `${product.name} (${selectedVariant.name})` : product.name;

    // بنخزّن أسماء الإضافات المدفوعة (بسعرها) والمكونات الأساسية المتبقية سوا، لعرضها بالإيصال والمطبخ
    const modifierLabels = selectedOptions.map(o => (Number(o.price) > 0 ? `${o.name} (+${o.price})` : o.name));
    const includedList = item.includedIngredients?.length ? item.includedIngredients : modifierLabels;

    preparedItems.push({
      product_id: product.id, product_name: displayName, quantity: qty,
      unit_price: unitPrice,
      included_ingredients: JSON.stringify(includedList),
      line_total: lineTotal,
      print_order: product.category_print_order,
      category_name: product.category_name,
      item_meta: JSON.stringify({
        variantId: selectedVariant ? selectedVariant.id : null,
        addedIngredients: addedNames,
        removedIngredients: Array.isArray(item.removedIngredients) ? item.removedIngredients : [],
        note: typeof item.itemNote === 'string' ? item.itemNote : '',
        modifierOptionIds: item.modifierOptionIds || [],
        ...(hasOverride ? { priceOverride: unitPrice, originalUnitPrice: catalogUnitPrice } : {}),
      }),
    });
  }

  return { subtotal, preparedItems };
}

/**
 * معلومات طلب انعمل بدون نت: وقت البيعة الحقيقي، ومين عمله، ومعرّفه المحلي (لمنع التكرار).
 * حماية: الوقت لازم يكون بآخر 7 أيام ومش بالمستقبل، والموظف لازم يكون موجود فعلاً بالنظام —
 * وإلا منتجاهلها ومنحفظ الطلب عادي (وقت الإرسال + الموظف الداخل).
 */
/** رقم محجوز مسبقاً من جهاز الكاشير ({day, seq}) — بنقبله بس لو فعلاً انحجز (العدّاد وصله) ومن آخر يومين.
 * لو انستعمل قبل (نادر)، الإدخال بيفشل بالتكرار وبناخد رقم جديد عادي. */
async function useReservedNo(client, r) {
  if (!r || typeof r !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.day))) return null;
  const seq = parseInt(r.seq, 10);
  if (!Number.isInteger(seq) || seq < 1) return null;
  const { rows } = await client.query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, to_char(day, 'MMDD') AS mmdd FROM order_counters
      WHERE day = $1::date AND last >= $2 AND day >= (now() AT TIME ZONE $3)::date - 62`,
    [r.day, seq, businessDay.TZ]
  );
  if (!rows.length) return null;
  return { orderNo: `${rows[0].mmdd}-${String(seq).padStart(3, '0')}`, orderDay: rows[0].day, dailySeq: seq };
}

/** رقم أعطاه الجهاز لحاله وقت ما كان السيرفر واقف ({day, seq}) — انطبع على الفاتورة، فمنعتمده لو مش مستعمل،
 * ومنرفع عدّاد اليوم حتى ما ياخده طلب تاني. لو صار مستعمل (جهاز تاني أخده)، الإدخال بيفشل ومنعطي رقم جديد. */
async function useOfflineNo(client, r) {
  if (!r || typeof r !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.day))) return null;
  const seq = parseInt(r.seq, 10);
  if (!Number.isInteger(seq) || seq < 1 || seq > 9999) return null;
  const { rows } = await client.query(
    `WITH ok AS (SELECT $1::date AS day WHERE $1::date BETWEEN (now() AT TIME ZONE $3)::date - 62 AND (now() AT TIME ZONE $3)::date + 1),
          up AS (INSERT INTO order_counters (day, last) SELECT day, $2 FROM ok
                 ON CONFLICT (day) DO UPDATE SET last = GREATEST(order_counters.last, EXCLUDED.last) RETURNING day)
     SELECT to_char(day, 'YYYY-MM-DD') AS day, to_char(day, 'MMDD') AS mmdd FROM up`,
    [r.day, seq, businessDay.TZ]
  );
  if (!rows.length) return null;
  return { orderNo: `${rows[0].mmdd}-${String(seq).padStart(3, '0')}`, orderDay: rows[0].day, dailySeq: seq };
}

async function resolveOfflineMeta(offline, staff) {
  if (!offline || typeof offline !== 'object') return null;
  const out = {};
  if (typeof offline.localId === 'string' && /^[\w-]{3,40}$/.test(offline.localId)) {
    // الجهاز + المعرّف المحلي + وقت البيعة = معرّف فريد للطلب، مهما مين بعته
    const device = typeof offline.deviceId === 'string' ? offline.deviceId.slice(0, 40) : String(staff?.did || 'x');
    out.ref = `${device}:${offline.localId}:${String(offline.createdAt || '').slice(0, 30)}`;
  }
  const t = Date.parse(offline.createdAt);
  const now = Date.now();
  // لحد شهرين لورا — حتى لو السيرفر وقف لآخر الشهر (حد Render/Neon)، كل طلب بينحفظ بتاريخه الحقيقي
  if (Number.isFinite(t) && t <= now + 2 * 60 * 1000 && t >= now - 62 * 24 * 60 * 60 * 1000) {
    out.createdAt = new Date(t).toISOString();
  }
  const id = Number(offline.cashierId);
  if (Number.isInteger(id) && id > 0) {
    const r = await pool.query('SELECT name FROM staff_users WHERE id = $1', [id]);
    if (r.rows.length) out.cashierName = r.rows[0].name;
  }
  if (!out.cashierName && typeof offline.cashierName === 'string' && offline.cashierName.trim()) {
    const r = await pool.query('SELECT name FROM staff_users WHERE name = $1 LIMIT 1', [offline.cashierName.trim()]);
    if (r.rows.length) out.cashierName = r.rows[0].name;
  }
  return out;
}

// المنطق المشترك بين الطلب العادي (من الموقع) وطلب الكاشير (POS) —
// بيحسب الأسعار من قاعدة البيانات دايماً، بغض النظر مين بعت الطلب
async function buildAndSaveOrder(client, opts) {
  const {
    items, customerName, customerPhone, address, orderType, notes, couponCode, status, paymentMethod,
    chargeDeliveryFee, enforceMinOrder, tableNumber, cashierName, orderSource, kitchenStatus,
    createdAt, offlineRef, awaitingWa
  } = opts;

  // الإعدادات بتنقرا بنفس وقت الأسعار (مش رحلة لحالها قبلها)
  const settingsP = pool.query('SELECT min_order, loyalty_enabled, loyalty_earn_amount, loyalty_redeem_value, pos_allow_out_of_stock FROM settings WHERE id = 1');
  settingsP.catch(() => {}); // لو التسعير فشل قبل ما ننتظرها — ما بدنا تحذير "rejection" معلّق
  // الكاشير بتقدر تبيع صنف "غير متوفر" لو الخيار مفعّل بالإعدادات — طلبات الموقع والواتساب لا
  // طلب الكاشير ما بيوقف أبداً (حتى لو الصنف خلص — المخزون بينزل بالسالب). الموقع والمساعد: تحقق كامل
  const staffOrder = orderSource === 'pos';
  const priced = await priceOrderItems(client, items, { allowPriceOverride: staffOrder, allowOutOfStock: staffOrder, lenient: staffOrder });
  if (priced.error) return priced;
  const { subtotal, preparedItems } = priced;

  let discount = 0;
  let appliedCouponCode = null;
  if (couponCode) {
    const { rows: couponRows } = await client.query(
      `SELECT * FROM coupons WHERE code = $1 AND active = true
       AND (expires_at IS NULL OR expires_at > now())
       AND (max_uses IS NULL OR used_count < max_uses)`,
      [couponCode.trim().toUpperCase()]
    );
    const coupon = couponRows[0];
    const usable = coupon && subtotal >= Number(coupon.min_order);
    if (!usable && !staffOrder) {
      if (!coupon) return { error: { status: 400, message: 'كود الخصم غير صالح أو منتهي' } };
      return { error: { status: 400, message: `هاد الكود يحتاج طلب بقيمة ${coupon.min_order} على الأقل` } };
    }
    // الكاشير: كود غلط/ما بينطبق ما بيوقف الطلب — بس ما بينحسب خصم
    if (usable) {
      discount = coupon.discount_type === 'percent'
        ? subtotal * (Number(coupon.discount_value) / 100)
        : Number(coupon.discount_value);
      discount = Math.min(discount, subtotal);
      appliedCouponCode = coupon.code;
      await client.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = $1', [coupon.id]);
    }
  }

  const { rows: settingsRows } = await settingsP;
  // المطعم ما بياخد رسوم توصيل إطلاقاً — المجموع الكلي = المجموع الفرعي (ناقص الخصم بس)، مهما كانت القيمة القديمة المخزنة بالإعدادات
  const deliveryFee = 0;
  const minOrder = Number(settingsRows[0]?.min_order || 0);
  const loyaltyEnabled = settingsRows[0]?.loyalty_enabled !== false;
  const loyaltyEarnAmount = Number(settingsRows[0]?.loyalty_earn_amount || 10);
  const loyaltyRedeemValue = Number(settingsRows[0]?.loyalty_redeem_value || 0.5);

  if (enforceMinOrder && subtotal < minOrder) {
    return { error: { status: 400, message: `الحد الأدنى للطلب ${minOrder}، سلتك الحالية ${subtotal}` } };
  }

  // نجيب/ننشئ العميل قبل ما نحسم نقاط الولاء، حتى نتأكد من رصيده الحقيقي بقاعدة البيانات (مش من المتصفح)
  const customerRes = await client.query(
    `INSERT INTO customers (name, phone, address) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name, address = COALESCE(NULLIF(EXCLUDED.address, ''), customers.address)
     RETURNING id, loyalty_points`,
    [customerName, customerPhone, address || '']
  );
  const customerId = customerRes.rows[0].id;
  const currentPoints = customerRes.rows[0].loyalty_points;

  // سياسة الولاء (من الإعدادات — مو ثابتة بالكود): نقطة لكل loyaltyEarnAmount مصروفة، وقيمة النقطة عند الصرف loyaltyRedeemValue
  // ما بنطبقها إطلاقاً لو النظام مطفي، أو لو ما في رقم جوال حقيقي (زبون كاشير عابر بدون رقم) — منعاً لتجميع نقاط وهمية بحساب مشترك
  const hasRealPhone = customerPhone && customerPhone !== '-';
  const loyaltyActive = loyaltyEnabled && hasRealPhone;
  const POINTS_PER_CURRENCY_UNIT = loyaltyEarnAmount > 0 ? 1 / loyaltyEarnAmount : 0;
  const POINT_VALUE = loyaltyRedeemValue;

  const requestedRedeem = loyaltyActive ? Math.max(0, parseInt(opts.redeemPoints, 10) || 0) : 0;
  const redeemedPoints = Math.min(requestedRedeem, currentPoints);
  const pointsDiscount = Math.min(redeemedPoints * POINT_VALUE, subtotal - discount);
  discount += pointsDiscount;

  const total = subtotal - discount + deliveryFee;
  const pointsEarned = loyaltyActive ? Math.floor(total * POINTS_PER_CURRENCY_UNIT) : 0;
  const newPointsBalance = currentPoints - redeemedPoints + pointsEarned;

  if (loyaltyActive) {
    await client.query('UPDATE customers SET loyalty_points = $1 WHERE id = $2', [newPointsBalance, customerId]);
  }

  const paidNum = Number(opts.amountPaid);
  const paidValue = Number.isFinite(paidNum) && paidNum > 0 ? paidNum : null;
  const etaNum = Math.round(Number(opts.etaMinutes));
  const etaValue = Number.isFinite(etaNum) && etaNum > 0 && etaNum <= 300 ? etaNum : null;

  let order;
  for (let attempt = 0; attempt < 5; attempt++) {
    // بنحط نقطة استرجاع قبل كل محاولة — لو المحاولة فشلت (رقم مكرر)، بنرجع لهون بس، مش نلغي كل المعاملة
    // (بدون هاد، أي فشل بالإدخال كان "يسمّم" المعاملة كاملة، فأي محاولة تانية بعدها كانت تفشل برسالة عامة غامضة)
    await client.query('SAVEPOINT order_insert_attempt');
    try {
      const reserved = attempt === 0 ? (await useReservedNo(client, opts.reservedNo)) || (await useOfflineNo(client, opts.offlineNo)) : null;
      const { orderNo, orderDay, dailySeq } = reserved || (await nextOrderNo(client, createdAt));
      // المدفوع والوقت المقدّر ونقاط الولاء بينحفظوا بنفس الإدخال — مش 3 تحديثات بعده
      const orderRes = await client.query(
        `INSERT INTO orders
          (order_no, customer_id, customer_name, customer_phone, address, order_type, status, payment_method, notes, coupon_code, subtotal, discount, delivery_fee, total, table_number, cashier_name, order_source, kitchen_status, created_at, offline_ref, order_day, daily_seq, awaiting_wa,
           amount_paid, eta_minutes, eta_at, points_earned, points_redeemed, points_balance)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,COALESCE($19::timestamptz, now()),$20,$21,$22,$23,
           $24, $25::int, CASE WHEN $25::int IS NULL THEN NULL ELSE COALESCE($19::timestamptz, now()) + make_interval(mins => $25::int) END, $26, $27, $28) RETURNING *`,
        [orderNo, customerId, customerName, customerPhone, address || '', orderType, status, paymentMethod, notes || '', appliedCouponCode, subtotal, discount, deliveryFee, total,
         tableNumber || null, cashierName || null, orderSource || 'online', kitchenStatus || 'served', createdAt || null, offlineRef || null, orderDay, dailySeq, !!awaitingWa,
         paidValue, etaValue, loyaltyActive ? pointsEarned : null, loyaltyActive ? redeemedPoints : null, loyaltyActive ? newPointsBalance : null]
      );
      order = orderRes.rows[0];
      // (ما في داعي نحرّر نقطة الاسترجاع — بتنحرر لحالها مع COMMIT، وهيك منوفّر رحلة)
      break;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT order_insert_attempt');
      if (err.code === '23505' && err.constraint !== 'orders_offline_ref_uniq') continue; // رقم مستخدم (نادر) — العدّاد بيعطي الرقم الجاي
      throw err;
    }
  }
  if (!order) throw new Error('تعذّر إنشاء رقم طلب فريد');

  await insertOrderItems(client, order.id, preparedItems);

  // لو الزبون بدون رقم حقيقي أو النظام مطفي، منرجع null (مش صفر) — حتى الفاتورة تخفي قسم النقاط كامل بدل ما تطبع "٠ نقاط"
  return {
    order: {
      ...order,
      items: preparedItems,
      points_earned: loyaltyActive ? pointsEarned : null,
      points_redeemed: loyaltyActive ? redeemedPoints : null,
      points_balance: loyaltyActive ? newPointsBalance : null,
    },
  };
}

// POST /api/orders — عام (الموقع نفسه بيبعت هون). بنحسب الأسعار من قاعدة البيانات، مش من اللي بعته المتصفح،
// عشان حدا ما يقدر يلعب بالسعر من أدوات المطوّر بالمتصفح ويطلب بسعر مزوّر.
router.post('/', asyncHandler(async (req, res) => {
  const { items, customerName, customerPhone, address, orderType, notes, couponCode, redeemPoints } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'السلة فاضية' });
  }
  if (!customerName || !customerPhone) {
    return res.status(400).json({ error: 'الاسم ورقم الجوال مطلوبين' });
  }
  if (orderType && !VALID_TYPES.includes(orderType)) {
    return res.status(400).json({ error: 'نوع طلب غير معروف' });
  }
  if (orderType === 'delivery' && !address) {
    return res.status(400).json({ error: 'عنوان التوصيل مطلوب' });
  }

  // التأكيد بالواتساب مفعّل؟ الطلب بيستنى (مخفي عن الكاشير) لحد ما توصل رسالة الزبون على واتساب المطعم
  const { rows: cfg } = await pool.query('SELECT wa_require_confirm FROM settings WHERE id = 1');
  const awaitWa = !!cfg[0]?.wa_require_confirm && require('../whatsapp').config().ready;
  if (awaitWa) require('../waConfirm').noteAwaiting(); // فحص انتهاء المهلة بيشتغل بس لما في طلبات بتستنى

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await buildAndSaveOrder(client, {
      awaitingWa: awaitWa,
      items, customerName, customerPhone, address, notes, couponCode, redeemPoints,
      orderType: orderType || 'dine-in',
      status: 'pending',
      paymentMethod: 'cash',
      chargeDeliveryFee: orderType === 'delivery',
      enforceMinOrder: true,
      orderSource: 'online',
      kitchenStatus: 'new'
    });
    if (result.error) { await client.query('ROLLBACK'); return res.status(result.error.status).json({ error: result.error.message }); }
    await client.query('COMMIT');
    if (!awaitWa) { broadcast('new-order', result.order); delivery.notifyNew(result.order.id); } // بث لحظي لشاشة المطبخ فوراً (أو لما توصل رسالة الواتساب)
    res.status(201).json(result.order);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// POST /api/orders/pos — محمي، للكاشير (بيع مباشر بالمحل أو طاولة أو توصيل هاتفي). بيخصم المخزون تلقائياً حسب الوصفات
/**
 * POST /api/orders/reserve-number — حجز رقم الطلب الجاي مسبقاً (جهاز الكاشير بيحجز رقم وهو فاضي).
 * هيك لما تكبسي "مدفوع" الفاتورة بتنطبع فوراً بالرقم الصحيح، والحفظ بقاعدة البيانات بيكمل بالخلفية.
 * الرقم المحجوز صالح لآخر يوم العمل (expiresAt) — بعدها الجهاز بيحجز غيره.
 */
router.post('/reserve-number', requireStaffAuth, asyncHandler(async (req, res) => {
  const n = await nextOrderNo(pool, null);
  const cutoff = await businessDay.getCutoff();
  const { rows } = await pool.query(
    `SELECT ((($1::date + 1)::timestamp + make_interval(mins => $2)) AT TIME ZONE $3) AS ends`,
    [n.orderDay, cutoff, businessDay.TZ]
  );
  // منخلّي دقيقتين أمان قبل نهاية اليوم — حتى ما ينطبع رقم امبارح على طلب انحفظ بعد التبديل
  const expiresAt = new Date(new Date(rows[0].ends).getTime() - 2 * 60 * 1000).toISOString();
  res.json({ orderNo: n.orderNo, day: n.orderDay, seq: n.dailySeq, expiresAt });
}));

router.post('/pos', requireStaffAuth, asyncHandler(async (req, res) => {
  const { items, customerName, customerPhone, address, notes, couponCode, paymentMethod, tableNumber, orderType, kitchenStatus, redeemPoints, amountPaid, offline, etaMinutes: etaRaw, driverId, reservedNo, offlineNo, printed, clientRef } = req.body || {};
  // "مدفوع ✓" السريع: الكاشير ما فتحت شاشة الدفع — لو ما وصل وقت، منحط الوقت المقترح هون
  let etaMinutes = etaRaw;
  if (!etaMinutes && req.body?.autoEta && Array.isArray(items)) {
    try {
      etaMinutes = (await require('../eta').suggest(items.map((i) => ({ productId: i.productId, quantity: i.quantity })))).minutes || undefined;
    } catch { /* بدون وقت — مش مشكلة */ }
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'السلة فاضية' });
  }
  // طلب الكاشير ما بيوقف على تفاصيل: طريقة دفع مش معروفة = كاش، والتوصيل بدون عنوان بينحفظ (الشاشة بتنبّه)
  const validMethods = ['cash', 'card', 'wallet', 'bank-transfer', 'other', 'pay-later'];
  const payMethod = validMethods.includes(paymentMethod) ? paymentMethod : 'cash';
  const resolvedOrderType = orderType || (tableNumber ? 'dine-in' : 'pos');
  const t0 = Date.now();

  // طلب انعمل بدون نت وانبعت هلق: منحفظه بوقت البيعة الحقيقي وباسم الموظف يلي عمله (مش يلي داخل وقت الإرسال)
  const off = await resolveOfflineMeta(offline, req.staff);
  // معرّف ثابت من الجهاز لكل طلب (مع أو بدون نت) — لو نفس الطلب وصل مرتين (الرد ضاع والجهاز رجع بعته،
  // أو انحفظ على الجهاز بعد ما كان وصل فعلاً) بنرجّع نفس الطلب وما بنكرره
  const refKey = typeof clientRef === 'string' && /^[\w-]{3,60}$/.test(clientRef) ? `c:${req.staff?.did || 'x'}:${clientRef}` : off?.ref || null;
  if (refKey) {
    const dup = await pool.query('SELECT * FROM orders WHERE offline_ref = $1', [refKey]);
    if (dup.rows.length) return res.status(200).json(dup.rows[0]);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await buildAndSaveOrder(client, {
      createdAt: off?.createdAt || null,
      offlineRef: refKey,
      items,
      customerName: customerName || 'زبون الكاشير',
      customerPhone: customerPhone || '-',
      address: address || '',
      notes,
      couponCode,
      redeemPoints,
      orderType: resolvedOrderType,
      status: 'delivered',
      paymentMethod: payMethod,
      chargeDeliveryFee: resolvedOrderType === 'delivery',
      tableNumber: tableNumber || null,
      cashierName: off?.cashierName || req.staff?.name || null,
      orderSource: 'pos',
      kitchenStatus: kitchenStatus || 'served',
      // المبلغ المدفوع فعلياً (حتى إعادة الطباعة تطلع زي الأصلية) والوقت المقدّر — بينحفظوا مع الطلب نفسه
      amountPaid,
      etaMinutes,
      reservedNo,
      offlineNo,
    });
    if (result.error) { await client.query('ROLLBACK'); return res.status(result.error.status).json({ error: result.error.message }); }

    await deductForOrderItems(client, items);

    await client.query('COMMIT');
    // بعد الحفظ: أي خطأ هون (بث/ديلفري) ما لازم يرجّع "فشل" للجهاز — الطلب انحفظ فعلاً
    try {
    console.log(`[pos-order] ${result.order.order_no}: ${items.length} صنف — ${Date.now() - t0}ms من الوصول لأمر الطباعة`);
    if (result.order.kitchen_status === 'new' && !off) broadcast('new-order', result.order); // بث لحظي بس لو الطلب فعلاً داخل قائمة المطبخ
    // طلب بدون نت انطبع وقت البيعة (أو انطبع يدوي) — ما منعيد طباعته على جهاز الطباعة لما يوصل متأخر
    // printed = الفاتورة انطبعت فوراً من جهاز الكاشير (طباعة فورية برقم محجوز) — ما منعيدها.
    // بس لو الرقم المحجوز ما زبط وأخد الطلب رقم تاني، منطبعه من جديد بالرقم الصحيح
    const wanted = reservedNo || offlineNo;
    // انطبعت أصلاً على جهاز الطباعة (فوراً أو وقت ما كان بدون نت) وبنفس الرقم؟ ما منعيدها
    const alreadyPrinted = printed === true && (!wanted || result.order.daily_seq === Number(wanted.seq));
    // طلب بدون نت ما انطبع (انعمل على جهاز مش جهاز الطباعة): منطبعه هلق — بس لو لسا جديد (آخر نص ساعة)،
    // مش طلبات من ساعات/أيام وصلت متأخر لما رجع السيرفر (بتلخبط المطبخ)
    const stale = off?.createdAt && Date.now() - Date.parse(off.createdAt) > 30 * 60 * 1000;
    if (!alreadyPrinted && !stale) broadcast('print-order', result.order); // بث لكل الأجهزة — بس الجهاز المحدد "جهاز الطباعة" رح يطبعه فعلياً
    else broadcast('orders-changed', { id: result.order.id });
    // طلب توصيل → رسالة للديلفري يلي اختارته الكاشير (بالخلفية)
    delivery.notifyNew(result.order.id, { driverId: typeof driverId === 'string' ? driverId : undefined });
    } catch (e) {
      console.error('[pos-order] after-save step failed:', e.message);
    }
    res.status(201).json(result.order);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

// PATCH /api/orders/:id/kitchen-status — محمي: تحديث حالة التحضير بالمطبخ
router.patch('/:id/kitchen-status', requireStaffAuth, notifyOrdersChanged, asyncHandler(async (req, res) => {
  const { kitchenStatus } = req.body || {};
  const valid = ['new', 'preparing', 'ready', 'served'];
  if (!valid.includes(kitchenStatus)) return res.status(400).json({ error: 'حالة غير معروفة' });
  const result = await pool.query('UPDATE orders SET kitchen_status = $1 WHERE id = $2 RETURNING *', [kitchenStatus, req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'الطلب مش موجود' });
  if (kitchenStatus === 'ready') delivery.notifyFollowUp(result.rows[0].id, 'ready'); // "جاهز — تعال خده"
  res.json(result.rows[0]);
}));

// GET /api/orders — محمي (لوحة التحكم). فلاتر: ?status=&type=&search=&from=&to=
router.get('/', requireAnyAuth, asyncHandler(async (req, res) => {
  const { status, type, search, from, to, unpaid } = req.query;
  const conditions = [];
  const params = [];
  // ?unpaid=1 — كل طلبات "دفع لاحقاً" يلي لسا ما انقبضت (من أي يوم)
  if (unpaid) conditions.push(`payment_method = 'pay-later' AND status <> 'cancelled'`);

  if (status) { params.push(status); conditions.push(`status = $${params.length}`); }
  if (type) { params.push(type); conditions.push(`order_type = $${params.length}`); }
  if (search) { params.push(`%${search}%`); conditions.push(`(customer_name ILIKE $${params.length} OR customer_phone ILIKE $${params.length})`); }
  if (from) { params.push(from); conditions.push(`created_at >= $${params.length}`); }
  if (to) { params.push(to); conditions.push(`created_at <= $${params.length}`); }

  // طلبات انتهت وهي بتستنى رسالة الواتساب (الزبون ما بعت) — كأنها ما صارت
  conditions.push(`NOT (awaiting_wa = true AND status = 'cancelled')`);
  let sql = 'SELECT * FROM orders';
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY created_at DESC LIMIT 300';

  const result = await pool.query(sql, params);
  const orders = result.rows;

  if (orders.length) {
    const orderIds = orders.map(o => o.id);
    const itemsRes = await pool.query(
      `SELECT oi.*, COALESCE(c.print_order, 999) AS print_order, c.name AS category_name
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE oi.order_id = ANY($1) ORDER BY oi.id`,
      [orderIds]
    );
    const itemsByOrder = {};
    for (const item of itemsRes.rows) {
      (itemsByOrder[item.order_id] ||= []).push(item);
    }
    for (const order of orders) {
      order.items = itemsByOrder[order.id] || [];
    }
  }

  res.json(orders);
}));

// PUT /api/orders/:id/items — تعديل طلب جاهز/مطبوع (أي كاشير). الطلب بيضل بنفس الرقم.
// بيعيد تسعير الأصناف من قاعدة البيانات، بيرجّع المخزون القديم ويخصم الجديد، وبيعدّل نقاط الزبون بالفرق
// POST /api/orders/:id/settle — الزبون رجع ودفع طلب "دفع لاحقاً" (كاش أو فيزا)
// المصاري بتنحسب بجرد يوم الدفع (paid_at)، مش يوم الطلب
router.post('/:id/settle', requireStaffAuth, asyncHandler(async (req, res) => {
  const { method, amountPaid } = req.body || {};
  if (!['cash', 'card'].includes(method)) return res.status(400).json({ error: 'اختاري كاش أو فيزا' });
  const { rows } = await pool.query(
    `UPDATE orders SET payment_method = $1, paid_at = now(), paid_by = $2,
        amount_paid = CASE WHEN $1 = 'cash' AND $3::numeric IS NOT NULL THEN $3::numeric ELSE total END
      WHERE id = $4 AND payment_method = 'pay-later' AND status <> 'cancelled'
      RETURNING *`,
    [method, req.staff?.name || null, amountPaid === undefined || amountPaid === null || amountPaid === '' ? null : Number(amountPaid), req.params.id]
  );
  if (!rows.length) {
    const { rows: cur } = await pool.query('SELECT payment_method, status FROM orders WHERE id = $1', [req.params.id]);
    if (!cur.length) return res.status(404).json({ error: 'الطلب مش موجود' });
    if (cur[0].status === 'cancelled') return res.status(409).json({ error: 'الطلب ملغي' });
    return res.status(409).json({ error: 'الطلب مدفوع أصلاً' });
  }
  broadcast('orders-changed', { id: rows[0].id });
  res.json(rows[0]);
}));

router.put('/:id/items', requireStaffAuth, notifyOrdersChanged, asyncHandler(async (req, res) => {
  const { items, notes, orderType, tableNumber, customerName, customerPhone, address, printed } = req.body || {};
  if (orderType !== undefined && !['dine-in', 'takeaway', 'delivery', 'pos'].includes(orderType)) {
    return res.status(400).json({ error: 'نوع الطلب مش معروف' });
  }
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'الطلب لازم يضل فيه صنف واحد على الأقل' });
  const t0 = Date.now();
  console.log(`[order-edit] طلب ${req.params.id}: وصل التعديل (${items.length} صنف، ${req.staff?.name || '-'})`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: orderRows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    const order = orderRows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الطلب مش موجود' }); }
    if (order.status === 'cancelled') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'ما بينفع تعدّلي طلب ملغي' }); }

    const { rows: oldItems } = await client.query('SELECT product_id, quantity FROM order_items WHERE order_id = $1', [order.id]);
    const keepIds = new Set(oldItems.map((i) => String(i.product_id)));
    // تعديل طلب من الموظفين ما بيوقف أبداً (نفس طلب الكاشير)
    const priced = await priceOrderItems(client, items, { allowPriceOverride: true, allowOutOfStock: true, keepIds, lenient: true });
    if (priced.error) { await client.query('ROLLBACK'); return res.status(priced.error.status).json({ error: priced.error.message }); }
    const { subtotal, preparedItems } = priced;

    // الخصم الأصلي (كوبون + نقاط مستخدمة) بيضل زي ما هو، بس ما بيزيد عن المجموع الجديد. رسوم التوصيل ما بتتغيّر
    const discount = Math.min(Number(order.discount) || 0, subtotal);
    // بدون رسوم توصيل — حتى لو الطلب القديم كان عليه رسوم، بعد التعديل بتنشال
    const deliveryFee = 0;
    const total = subtotal - discount + deliveryFee;
    const previousTotal = Number(order.total);

    // النقاط: بس لو الطلب الأصلي كان مربوط بنظام النقاط — منعدّل الرصيد بفرق النقاط المكتسبة
    let pointsEarned = order.points_earned;
    let pointsBalance = order.points_balance;
    if (order.points_earned != null && order.customer_phone && order.customer_phone !== '-') {
      const { rows: st } = await client.query('SELECT loyalty_enabled, loyalty_earn_amount FROM settings WHERE id = 1');
      const earnAmount = Number(st[0]?.loyalty_earn_amount || 10);
      const newEarned = st[0]?.loyalty_enabled !== false && earnAmount > 0 ? Math.floor(total / earnAmount) : 0;
      const delta = newEarned - Number(order.points_earned);
      const { rows: cust } = await client.query(
        'UPDATE customers SET loyalty_points = GREATEST(0, loyalty_points + $1) WHERE phone = $2 RETURNING loyalty_points',
        [delta, order.customer_phone]
      );
      pointsEarned = newEarned;
      pointsBalance = cust[0] ? cust[0].loyalty_points : order.points_balance;
    }

    // المخزون: منرجّع كل الأصناف القديمة ومنخصم الجديدة
    await restockForOrderItems(client, oldItems.map(i => ({ productId: i.product_id, quantity: i.quantity })), `إرجاع للمخزون — تعديل الطلب ${order.order_no}`);
    await deductForOrderItems(client, items);

    await client.query('DELETE FROM order_items WHERE order_id = $1', [order.id]);
    await insertOrderItems(client, order.id, preparedItems);

    const editedBy = req.staff?.name || null;
    const { rows: updatedRows } = await client.query(
      `UPDATE orders SET subtotal = $1, discount = $2, total = $3, delivery_fee = 0, notes = COALESCE($4, notes),
         points_earned = $5, points_balance = $6, edited_at = now(), edited_by = $7
       WHERE id = $8 RETURNING *`,
      [subtotal, discount, total, typeof notes === 'string' ? notes : null, pointsEarned, pointsBalance, editedBy, order.id]
    );
    // نوع الطلب والطاولة وبيانات الزبون — لو انبعتت (مثلاً طاولة تحوّلت لسفري)، منحفظها حتى الفاتورة الجديدة تطلع صح
    if (orderType !== undefined) {
      const type = orderType;
      const table = type === 'dine-in' ? String(tableNumber || '').trim() || null : null;
      const name = customerName !== undefined ? String(customerName || '').trim() || 'زبون الكاشير' : order.customer_name;
      const phone = customerPhone !== undefined ? String(customerPhone || '').trim() || '-' : order.customer_phone;
      const addr = type === 'delivery' ? (address !== undefined ? String(address || '').trim() : order.address) : '';
      const { rows: r2 } = await client.query(
        `UPDATE orders SET order_type = $1, table_number = $2, customer_name = $3, customer_phone = $4, address = $5
         WHERE id = $6 RETURNING *`,
        [type, table, name, phone, addr || '', order.id]
      );
      updatedRows[0] = r2[0];
    }
    await client.query('COMMIT');

    const itemsRes = await pool.query(
      `SELECT oi.*, COALESCE(c.print_order, 999) AS print_order, c.name AS category_name
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE oi.order_id = $1 ORDER BY oi.id`,
      [order.id]
    );
    const updated = { ...updatedRows[0], items: itemsRes.rows, previous_total: previousTotal };
    // جهاز الطباعة بيطبع النسخة المعدّلة للمطبخ — إلا لو انطبعت أصلاً على جهاز الطباعة وقت ما كان بدون نت
    if (printed !== true) broadcast('print-order', updated);
    delivery.notifyFollowUp(order.id, 'update'); // الديلفري بيوصله النسخة المعدّلة (لو كان وصله الطلب)
    console.log(`[order-edit] ${order.order_no}: انحفظ — ${Date.now() - t0}ms`);
    res.json(updated);
  } catch (err) {
    console.log(`[order-edit] طلب ${req.params.id}: فشل — ${err.message}`);
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// POST /api/orders/:id/reprint — إعادة طباعة طلب سابق عن طريق جهاز الطباعة نفسه (مش الجهاز يلي كبس الزر)،
// حتى تطلع الفاتورة بنفس الحجم والإعدادات بالضبط زي الطباعة العادية
router.post('/:id/reprint', requireStaffAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'الطلب مش موجود' });
  const itemsRes = await pool.query(
    `SELECT oi.*, COALESCE(c.print_order, 999) AS print_order, c.name AS category_name
     FROM order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE oi.order_id = $1 ORDER BY oi.id`,
    [req.params.id]
  );
  broadcast('print-order', { ...rows[0], items: itemsRes.rows, reprint: true }); // إعادة طباعة مقصودة — ما بتنمنع كتكرار
  res.json({ success: true });
}));

// GET /api/orders/:id — محمي، مع تفاصيل الأصناف
router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const orderRes = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (orderRes.rows.length === 0) return res.status(404).json({ error: 'الطلب مش موجود' });
  const itemsRes = await pool.query(
    `SELECT oi.*, COALESCE(c.print_order, 999) AS print_order, c.name AS category_name
     FROM order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE oi.order_id = $1`,
    [req.params.id]
  );
  res.json({ ...orderRes.rows[0], items: itemsRes.rows });
}));

// PATCH /api/orders/:id/status — محمي
router.patch('/:id/status', requireAnyAuth, notifyOrdersChanged, asyncHandler(async (req, res) => {
  const { status, cancelReason } = req.body || {};
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `الحالة لازم تكون وحدة من: ${VALID_STATUSES.join(', ')}` });
  }

  const isCancelling = status === 'cancelled';
  // إلغاء طلب مكتمل من طرف موظف كاشير (مو لوحة التحكم) لازم يكون بدور مدير فما فوق
  if (isCancelling && req.staff && !['admin', 'manager'].includes(req.staff.role)) {
    return res.status(403).json({ error: 'إلغاء طلب بيحتاج صلاحية مدير' });
  }

  const actorName = req.staff?.name || req.admin?.email || null;

  const result = await pool.query(
    `UPDATE orders SET status = $1
      ${isCancelling ? ', cancelled_by = $3, cancelled_at = now(), cancel_reason = $4' : ''}
     WHERE id = $2 RETURNING *`,
    isCancelling ? [status, req.params.id, actorName, cancelReason || ''] : [status, req.params.id]
  );
  if (result.rows.length === 0) return res.status(404).json({ error: 'الطلب مش موجود' });
  if (isCancelling) delivery.notifyFollowUp(result.rows[0].id, 'cancel'); // الديلفري ما يطلع على طلب ملغي
  res.json(result.rows[0]);
}));

module.exports = router;
// للاستعمال من المساعد الذكي (طلبات من محادثة الواتساب) — نفس منطق التسعير والحفظ بالضبط
module.exports.buildAndSaveOrder = buildAndSaveOrder;
module.exports.priceOrderItems = priceOrderItems;
