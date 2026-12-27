const express = require('express');
const crypto = require('crypto');
const pool = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');
const requireAuth = require('../middleware/auth');
const requireAnyAuth = require('../middleware/anyAuth');

const router = express.Router();

async function attachIngredients(products, hideForWebsite) {
  if (products.length === 0) return products;
  const ids = products.map(p => p.id);

  const { rows: ingredientRows } = await pool.query(
    'SELECT product_id, name, default_included, price FROM product_ingredients WHERE product_id = ANY($1) ORDER BY sort_order',
    [ids]
  );
  const ingredientsByProduct = {};
  for (const row of ingredientRows) {
    (ingredientsByProduct[row.product_id] ||= []).push({ name: row.name, defaultIncluded: row.default_included, price: Number(row.price) });
  }

  const { rows: variantRows } = await pool.query(
    'SELECT id, product_id, name, description, price_delta, is_default, hidden_from_website FROM product_variants WHERE product_id = ANY($1) ORDER BY sort_order',
    [ids]
  );
  const variantsByProduct = {};
  for (const row of variantRows) {
    if (hideForWebsite && row.hidden_from_website) continue; // خيار مخصص للكاشير بس — ما بيوصل لموقع الطلبات
    (variantsByProduct[row.product_id] ||= []).push({
      id: row.id, name: row.name, description: row.description,
      priceDelta: Number(row.price_delta), isDefault: row.is_default, hiddenFromWebsite: row.hidden_from_website,
    });
  }

  const { rows: modGroupRows } = await pool.query(
    'SELECT product_id, modifier_group_id FROM product_modifier_groups WHERE product_id = ANY($1)',
    [ids]
  );
  const modGroupsByProduct = {};
  for (const row of modGroupRows) {
    (modGroupsByProduct[row.product_id] ||= []).push(row.modifier_group_id);
  }

  const { rows: recipeRows } = await pool.query(
    'SELECT product_id, inventory_item_id, quantity FROM recipe_ingredients WHERE product_id = ANY($1)',
    [ids]
  );
  const recipeByProduct = {};
  for (const row of recipeRows) {
    (recipeByProduct[row.product_id] ||= []).push({ inventoryItemId: row.inventory_item_id, quantity: Number(row.quantity) });
  }

  return products.map(p => ({
    ...p,
    ingredients: ingredientsByProduct[p.id] || [],
    variants: variantsByProduct[p.id] || [],
    modifier_group_ids: modGroupsByProduct[p.id] || [],
    recipe: recipeByProduct[p.id] || [],
  }));
}

// GET /api/products — عام. فلاتر اختيارية: ?category=slug&inStockOnly=true
router.get('/', asyncHandler(async (req, res) => {
  await require('../restock').restockDue(); // "خلص لليوم" بيرجع متوفر بيوم العمل الجاي
  const { category, inStockOnly } = req.query;
  const conditions = [];
  const params = [];

  let sql = `SELECT p.*, c.slug AS category_slug FROM products p JOIN categories c ON c.id = p.category_id`;
  if (category) { params.push(category); conditions.push(`c.slug = $${params.length}`); }
  if (inStockOnly === 'true') { conditions.push('p.in_stock = true'); }
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY p.sort_order, p.id';

  const result = await pool.query(sql, params);
  const hideForWebsite = req.query.channel === 'website';
  const withIngredients = await attachIngredients(result.rows, hideForWebsite);
  if (hideForWebsite) {
    // موقع الطلبات: الصور كروابط بدل ما تنبعت كلها جوّا القائمة (كانت ميغابايتات مع كل زيارة).
    // المتصفح بيحمّل كل صورة مرة وحدة وبيحفظها — والرابط بيتغيّر لحاله لما تتغيّر الصورة
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
    const base = `${proto}://${req.get('host')}${req.baseUrl}`;
    for (const p of withIngredients) {
      if (typeof p.image_url === 'string' && p.image_url.startsWith('data:')) {
        const v = crypto.createHash('md5').update(p.image_url).digest('hex').slice(0, 10);
        p.image_url = `${base}/${p.id}/image?v=${v}`;
      }
    }
  }
  res.json(withIngredients);
}));

// GET /api/products/:id/image — صورة الصنف كملف (لموقع الطلبات)
/**
 * GET /api/products/popular?limit=8 — "الأكثر طلباً" لشاشة الكاشير: أكتر الأصناف انطلبت آخر 4 أسابيع
 * بنفس الوقت من اليوم (ساعة قبل وساعة بعد هلق) — الصبح غير المسا. لو البيانات قليلة، بنكمّل من كل اليوم.
 * محفوظة بالذاكرة 10 دقايق (استعلام واحد خفيف لكل الأجهزة)
 */
const popularCache = { key: '', at: 0, data: null };
router.get('/popular', requireAnyAuth, asyncHandler(async (req, res) => {
  const limit = Math.max(3, Math.min(12, Number(req.query.limit) || 8));
  const TZ = process.env.APP_TIMEZONE || 'Asia/Hebron';
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ }).format(new Date()));
  const key = `${hour}:${limit}`;
  if (popularCache.key === key && Date.now() - popularCache.at < 10 * 60 * 1000) return res.json(popularCache.data);
  const hours = [(hour + 23) % 24, hour, (hour + 1) % 24];
  const { rows } = await pool.query(
    `SELECT oi.product_id AS id,
            SUM(oi.quantity) FILTER (WHERE extract(hour FROM o.created_at AT TIME ZONE $1)::int = ANY($2))::int AS now_qty,
            SUM(oi.quantity)::int AS all_qty
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       JOIN products p ON p.id = oi.product_id
      WHERE o.created_at > now() - interval '28 days' AND o.status <> 'cancelled' AND oi.product_id IS NOT NULL
      GROUP BY oi.product_id
      ORDER BY COALESCE(SUM(oi.quantity) FILTER (WHERE extract(hour FROM o.created_at AT TIME ZONE $1)::int = ANY($2)), 0) DESC,
               SUM(oi.quantity) DESC
      LIMIT $3`,
    [TZ, hours, limit]
  );
  const data = { hour, productIds: rows.map((r) => String(r.id)) };
  Object.assign(popularCache, { key, at: Date.now(), data });
  res.json(data);
}));

router.get('/:id/image', asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT image_url FROM products WHERE id = $1', [req.params.id]);
  const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(rows[0]?.image_url || '');
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); // الموقع على دومين تاني (Netlify)
  res.end(Buffer.from(m[2], 'base64'));
}));

// GET /api/products/:id
router.get('/:id', asyncHandler(async (req, res) => {
  const result = await pool.query(
    `SELECT p.*, c.slug AS category_slug FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = $1`,
    [req.params.id]
  );
  if (result.rows.length === 0) return res.status(404).json({ error: 'الصنف مش موجود' });
  const [withIngredients] = await attachIngredients(result.rows);
  res.json(withIngredients);
}));

// POST /api/products — محمي
router.post('/', requireAnyAuth, asyncHandler(async (req, res) => {
  const {
    category_id, name, description, price, icon, image_url,
    start_mode, is_featured, is_popular, in_stock, stock_quantity,
    sort_order, ingredients, variants, cost, sku, barcode
  } = req.body || {};

  if (!category_id || !name || price === undefined) {
    return res.status(400).json({ error: 'الفئة، الاسم، والسعر مطلوبين' });
  }
  if (Number(price) < 0) return res.status(400).json({ error: 'السعر لازم يكون رقم موجب' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const productRes = await client.query(
      `INSERT INTO products
        (category_id, name, description, price, icon, image_url, start_mode, is_featured, is_popular, in_stock, stock_quantity, sort_order, cost, sku, barcode)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [category_id, name, description || '', price, icon || 'ti-circle-dot', image_url || '',
       start_mode || 'pick', !!is_featured, !!is_popular, in_stock !== false, stock_quantity ?? null, sort_order || 0,
       cost ?? null, sku || null, barcode || null]
    );
    const product = productRes.rows[0];

    if (Array.isArray(ingredients)) {
      for (let i = 0; i < ingredients.length; i++) {
        const ing = ingredients[i];
        // بيقبل شكلين — نص عادي (توافق مع القديم) أو كائن {name, defaultIncluded}
        const ingName = typeof ing === 'string' ? ing : ing.name;
        const defaultIncluded = typeof ing === 'string' ? true : ing.defaultIncluded !== false;
        // السعر إله معنى بس للإضافات الاختيارية — المكونات الأساسية دايماً مجانية
        const price = typeof ing === 'string' || defaultIncluded ? 0 : Math.max(0, Number(ing.price) || 0);
        await client.query(
          'INSERT INTO product_ingredients (product_id, name, sort_order, default_included, price) VALUES ($1, $2, $3, $4, $5)',
          [product.id, ingName, i, defaultIncluded, price]
        );
      }
    }
    if (Array.isArray(variants)) {
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        await client.query(
          'INSERT INTO product_variants (product_id, name, description, price_delta, is_default, hidden_from_website, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [product.id, v.name, v.description || '', v.priceDelta || 0, !!v.isDefault, !!v.hiddenFromWebsite, i]
        );
      }
    }
    await client.query('COMMIT');
    res.status(201).json({ ...product, ingredients: ingredients || [], variants: variants || [] });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// PUT /api/products/:id — محمي، بيحدّث الحقول المرسلة بس + المكونات كاملة لو انبعتت
router.put('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const fields = req.body || {};
  const allowed = ['category_id','name','description','price','icon','image_url','start_mode','is_featured','is_popular','in_stock','stock_quantity','sort_order','cost','sku','barcode'];

  const sets = [];
  const params = [];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      params.push(fields[key]);
      sets.push(`${key} = $${params.length}`);
    }
  }
  if (fields.in_stock !== undefined) sets.push('restock_on = NULL'); // تغيير يدوي للتوفر بيلغي "خلص لليوم"
  sets.push(`updated_at = now()`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (sets.length) {
      params.push(id);
      const result = await client.query(
        `UPDATE products SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params
      );
      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'الصنف مش موجود' });
      }
    }

    // المكونات والأنواع بأمر واحد لكل وحدة (مش أمر لكل مكوّن) — السيرفر وقاعدة البيانات ببلدين مختلفين،
    // وكل أمر بياخد رحلة ذهاب وإياب، فـ 15 مكوّن كانوا 15 رحلة
    if (Array.isArray(fields.ingredients)) {
      await client.query('DELETE FROM product_ingredients WHERE product_id = $1', [id]);
      const list = fields.ingredients.map((ing) => {
        const defaultIncluded = typeof ing === 'string' ? true : ing.defaultIncluded !== false;
        return {
          name: typeof ing === 'string' ? ing : ing.name,
          def: defaultIncluded,
          price: typeof ing === 'string' || defaultIncluded ? 0 : Math.max(0, Number(ing.price) || 0),
        };
      }).filter((x) => x.name);
      if (list.length) {
        await client.query(
          `INSERT INTO product_ingredients (product_id, name, sort_order, default_included, price)
           SELECT $1, n, o - 1, d, pr FROM unnest($2::text[], $3::boolean[], $4::numeric[]) WITH ORDINALITY AS t(n, d, pr, o)`,
          [id, list.map((x) => x.name), list.map((x) => x.def), list.map((x) => x.price)]
        );
      }
    }

    if (Array.isArray(fields.variants)) {
      // الأنواع الموجودة بتحافظ على رقمها (الطلبات القديمة بتأشّر عليه)، والجديدة بتاخد رقم جديد
      await client.query('DELETE FROM product_variants WHERE product_id = $1', [id]);
      const vs = fields.variants.filter((v) => v && v.name);
      if (vs.length) {
        await client.query(
          `INSERT INTO product_variants (id, product_id, name, description, price_delta, is_default, hidden_from_website, sort_order)
           SELECT COALESCE(vid, nextval(pg_get_serial_sequence('product_variants', 'id'))), $1, n, de, pd, isd, h, o - 1
             FROM unnest($2::int[], $3::text[], $4::text[], $5::numeric[], $6::boolean[], $7::boolean[])
                  WITH ORDINALITY AS t(vid, n, de, pd, isd, h, o)`,
          [
            id,
            vs.map((v) => (/^\d+$/.test(String(v.id ?? '')) ? Number(v.id) : null)),
            vs.map((v) => v.name),
            vs.map((v) => v.description || ''),
            vs.map((v) => Number(v.priceDelta) || 0),
            vs.map((v) => !!v.isDefault),
            vs.map((v) => !!v.hiddenFromWebsite),
          ]
        );
      }
    }

    await client.query('COMMIT');
    const finalRes = await pool.query('SELECT p.*, c.slug AS category_slug FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = $1', [id]);
    const [withIngredients] = await attachIngredients(finalRes.rows);
    res.json(withIngredients);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// PATCH /api/products/:id/stock — محمي، تحديث سريع لحالة التوفر (يستخدم من زر "نفذت الكمية" باللوحة)
router.patch('/:id/stock', requireAnyAuth, asyncHandler(async (req, res) => {
  const { in_stock, stock_quantity, out_for_today } = req.body || {};
  // out_for_today: "خلص لليوم" — غير متوفر، وبيرجع لحاله بأول يوم العمل الجاي
  // أي تغيير تاني يدوي بيلغي الرجوع التلقائي
  const result = out_for_today
    ? await pool.query(
        `UPDATE products SET in_stock = false, restock_on = ai_data.business_day(now()) + 1, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [req.params.id]
      )
    : await pool.query(
        `UPDATE products SET in_stock = COALESCE($1, in_stock), stock_quantity = $2, restock_on = NULL, updated_at = now()
         WHERE id = $3 RETURNING *`,
        [in_stock, stock_quantity ?? null, req.params.id]
      );
  if (result.rows.length === 0) return res.status(404).json({ error: 'الصنف مش موجود' });
  res.json(result.rows[0]);
}));

// DELETE /api/products/:id — محمي
router.delete('/:id', requireAnyAuth, asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM products WHERE id = $1 RETURNING id', [req.params.id]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'الصنف مش موجود' });
  res.json({ success: true });
}));

// PUT /api/products/:id/modifier-groups — محمي: يحدد قائمة مجموعات الـ Modifiers المرتبطة بالمنتج (استبدال كامل)
router.put('/:id/modifier-groups', requireAnyAuth, asyncHandler(async (req, res) => {
  const { groupIds } = req.body || {};
  if (!Array.isArray(groupIds)) return res.status(400).json({ error: 'قائمة المجموعات مطلوبة' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM product_modifier_groups WHERE product_id = $1', [req.params.id]);
    for (const groupId of groupIds) {
      await client.query(
        'INSERT INTO product_modifier_groups (product_id, modifier_group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [req.params.id, groupId]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true, groupIds });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// PUT /api/products/:id/recipe — محمي: يحدد وصفة المنتج (استبدال كامل)
router.put('/:id/recipe', requireAnyAuth, asyncHandler(async (req, res) => {
  const { ingredients } = req.body || {}; // [{ inventoryItemId, quantity }]
  if (!Array.isArray(ingredients)) return res.status(400).json({ error: 'قائمة المكونات مطلوبة' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM recipe_ingredients WHERE product_id = $1', [req.params.id]);
    for (const ing of ingredients) {
      await client.query(
        'INSERT INTO recipe_ingredients (product_id, inventory_item_id, quantity) VALUES ($1,$2,$3)',
        [req.params.id, ing.inventoryItemId, ing.quantity]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true, ingredients });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
module.exports.attachIngredients = attachIngredients;
