-- ============================================================
-- شعلة برجر — مخطط قاعدة البيانات (PostgreSQL)
-- شغّلي هاد الملف مرة وحدة بس على قاعدة البيانات (شرح الخطوات بالـ README)
-- ============================================================

CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',      -- owner | staff
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  id INT PRIMARY KEY DEFAULT 1,
  restaurant_name TEXT NOT NULL DEFAULT 'شعلة برجر',
  tagline TEXT NOT NULL DEFAULT '',
  logo_letter TEXT NOT NULL DEFAULT 'ش',
  logo_image TEXT NOT NULL DEFAULT '',
  tagline_image TEXT NOT NULL DEFAULT '',
  receipt_item_font_size INT NOT NULL DEFAULT 14,
  receipt_col_qty_width INT NOT NULL DEFAULT 7,
  receipt_col_price_width INT NOT NULL DEFAULT 9,
  receipt_col_total_width INT NOT NULL DEFAULT 10,
  hours_text TEXT NOT NULL DEFAULT '',
  open_time TEXT NOT NULL DEFAULT '13:00', -- HH:MM 24h
  close_time TEXT NOT NULL DEFAULT '00:00',
  whatsapp_number TEXT NOT NULL DEFAULT '',
  maps_url TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT '₪',
  delivery_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  min_order NUMERIC(10,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT single_row CHECK (id = 1)
);

CREATE TABLE IF NOT EXISTS categories (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'ti-circle-dot',
  sort_order INT NOT NULL DEFAULT 0,
  print_order INT NOT NULL DEFAULT 999, -- ترتيب الطباعة على الفاتورة — منفصل تماماً عن ترتيب عرض المنيو (sort_order)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  category_id INT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  icon TEXT NOT NULL DEFAULT 'ti-circle-dot',
  image_url TEXT NOT NULL DEFAULT '',
  start_mode TEXT NOT NULL DEFAULT 'pick', -- pick | remove (تخصيص المكونات)
  is_featured BOOLEAN NOT NULL DEFAULT false,
  is_popular BOOLEAN NOT NULL DEFAULT false,
  in_stock BOOLEAN NOT NULL DEFAULT true,
  stock_quantity INT,                       -- NULL = غير محدود
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS product_ingredients (
  id SERIAL PRIMARY KEY,
  product_id INT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  default_included BOOLEAN NOT NULL DEFAULT true -- true = مكوّن أساسي (يبلش مفعّل، الزبون يقدر يشيله) | false = إضافة اختيارية (تبلش مطفية، الزبون يقدر يضيفها)
);

-- خيارات نوع/حجم الصنف (زي عادي/دبل/تربل) بسعر مختلف لكل خيار — منفصل تماماً عن نظام المكونات
CREATE TABLE IF NOT EXISTS product_variants (
  id SERIAL PRIMARY KEY,
  product_id INT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_delta NUMERIC(10,2) NOT NULL DEFAULT 0, -- فرق السعر عن السعر الأساسي للصنف (٠ للخيار الافتراضي عادةً)
  is_default BOOLEAN NOT NULL DEFAULT false,
  hidden_from_website BOOLEAN NOT NULL DEFAULT false, -- يظهر بالكاشير بس، مخفي عن موقع الطلبات
  sort_order INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  discount_type TEXT NOT NULL DEFAULT 'percent', -- percent | fixed
  discount_value NUMERIC(10,2) NOT NULL CHECK (discount_value >= 0),
  min_order NUMERIC(10,2) NOT NULL DEFAULT 0,
  max_uses INT,                                   -- NULL = بلا حد
  used_count INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  loyalty_points INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  order_no TEXT UNIQUE NOT NULL,
  customer_id INT REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  order_type TEXT NOT NULL DEFAULT 'dine-in', -- dine-in | delivery | takeaway | pos
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | accepted | preparing | ready | delivered | cancelled
  payment_method TEXT NOT NULL DEFAULT 'cash', -- cash | card (يستخدم بشكل أساسي لطلبات الكاشير)
  notes TEXT NOT NULL DEFAULT '',
  coupon_code TEXT,
  subtotal NUMERIC(10,2) NOT NULL DEFAULT 0,
  discount NUMERIC(10,2) NOT NULL DEFAULT 0,
  delivery_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  total NUMERIC(10,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY,
  order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INT REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,     -- ننسخ الاسم وقت الطلب حتى يضل صحيح حتى لو تغيّر المنتج بعدين
  quantity INT NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL,
  included_ingredients JSONB NOT NULL DEFAULT '[]',
  line_total NUMERIC(10,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS banners (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  link_url TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cash_shifts (
  id SERIAL PRIMARY KEY,
  opened_by INT REFERENCES admins(id) ON DELETE SET NULL,
  opened_by_name TEXT NOT NULL DEFAULT '',
  opening_cash NUMERIC(10,2) NOT NULL DEFAULT 0,
  closing_cash_expected NUMERIC(10,2),
  closing_cash_actual NUMERIC(10,2),
  difference NUMERIC(10,2),
  status TEXT NOT NULL DEFAULT 'open', -- open | closed
  notes TEXT NOT NULL DEFAULT '',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- تحديث آمن للجداول الموجودة مسبقاً (ما بأثر على البيانات الحالية، بس بيضيف العمود الجديد لو ناقص)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'cash';

-- ============================================================
-- إضافات نظام الكاشير (POS) — الموظفين، Modifiers، المخزون، الطاولات
-- ============================================================

-- الموظفين وأدوارهم (تسجيل دخول بـ PIN، منفصل عن حسابات admins القديمة اللي بتستخدم إيميل/كلمة سر)
CREATE TABLE IF NOT EXISTS staff_users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL, -- admin | manager | cashier | kitchen | waiter
  pin_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  hourly_rate NUMERIC(10,2), -- أجر الساعة (اختياري) — يستخدم لحساب الأجر التقريبي من ساعات الحضور
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- حضور وانصراف
CREATE TABLE IF NOT EXISTS time_entries (
  id SERIAL PRIMARY KEY,
  staff_id INT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  clock_in TIMESTAMPTZ NOT NULL DEFAULT now(),
  clock_out TIMESTAMPTZ, -- فاضي = لسا بالدوام
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_time_entries_staff ON time_entries(staff_id);

-- مجموعات التعديلات (Modifiers)
CREATE TABLE IF NOT EXISTS modifier_groups (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  selection_type TEXT NOT NULL DEFAULT 'multiple', -- single | multiple
  required BOOLEAN NOT NULL DEFAULT false,
  min_select INT NOT NULL DEFAULT 0,
  max_select INT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS modifier_options (
  id SERIAL PRIMARY KEY,
  group_id INT NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price NUMERIC(10,2) NOT NULL DEFAULT 0,
  default_included BOOLEAN NOT NULL DEFAULT false,
  sort_order INT NOT NULL DEFAULT 0
);

-- ربط منتج بمجموعة تعديلات (منتج ممكن يرتبط بأكتر من مجموعة، ومجموعة ممكن تتربط بأكتر من منتج)
CREATE TABLE IF NOT EXISTS product_modifier_groups (
  product_id INT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  modifier_group_id INT NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, modifier_group_id)
);

-- المخزون (مواد خام)
CREATE TABLE IF NOT EXISTS inventory_items (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'piece', -- g | kg | ml | l | piece
  quantity NUMERIC(12,2) NOT NULL DEFAULT 0,
  min_threshold NUMERIC(12,2) NOT NULL DEFAULT 0,
  cost_per_unit NUMERIC(10,4)
);

-- الوصفة: كمية من مادة خام تُستهلك عند بيع وحدة واحدة من منتج معيّن
CREATE TABLE IF NOT EXISTS recipe_ingredients (
  product_id INT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  inventory_item_id INT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  quantity NUMERIC(10,3) NOT NULL,
  PRIMARY KEY (product_id, inventory_item_id)
);

-- الموردين
CREATE TABLE IF NOT EXISTS suppliers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  contact_person TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id SERIAL PRIMARY KEY,
  inventory_item_id INT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  supplier_id INT REFERENCES suppliers(id) ON DELETE SET NULL, -- فاضي إذا الحركة مش شراء (هدر، تعديل، خصم بيع)
  type TEXT NOT NULL, -- purchase | sale-deduction | waste | adjustment
  quantity NUMERIC(12,2) NOT NULL, -- موجب = زيادة، سالب = نقصان
  unit_cost NUMERIC(10,4), -- تكلفة الوحدة وقت الشراء (اختياري، لتتبع تغيّر الأسعار عبر الزمن)
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- الطاولات
CREATE TABLE IF NOT EXISTS restaurant_tables (
  id SERIAL PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  seats INT NOT NULL DEFAULT 4,
  status TEXT NOT NULL DEFAULT 'available', -- available | occupied | reserved | needs-cleaning
  party_size INT,
  opened_at TIMESTAMPTZ,
  cashier_name TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true
);

-- توسيع جدول المنتجات ليدعم حقول الكاشير (تكلفة، SKU، باركود)
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost NUMERIC(10,2);
ALTER TABLE products ADD COLUMN IF NOT EXISTS sku TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode TEXT;

-- توسيع جدول الطلبات: حالة تحضير بالمطبخ، مصدر الطلب، رقم طاولة
ALTER TABLE orders ADD COLUMN IF NOT EXISTS kitchen_status TEXT NOT NULL DEFAULT 'served'; -- new | preparing | ready | served
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_source TEXT NOT NULL DEFAULT 'online'; -- online | pos
ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cashier_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_modifier_options_group ON modifier_options(group_id);
CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_product ON recipe_ingredients(product_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON stock_movements(inventory_item_id);

ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS hourly_rate NUMERIC(10,2);
-- شاشات خاصة بموظف معيّن: زيادة على دوره أو ممنوعة عنه
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS extra_pages TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS blocked_pages TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS loyalty_points INT NOT NULL DEFAULT 0;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS supplier_id INT REFERENCES suppliers(id) ON DELETE SET NULL;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(10,4);

-- ترتيب الطباعة بالفاتورة (منفصل عن ترتيب عرض المنيو) — أي تصنيف بدون قيمة محددة بيضل 999 (آخر شي تلقائياً)
ALTER TABLE categories ADD COLUMN IF NOT EXISTS print_order INT NOT NULL DEFAULT 999;
UPDATE categories SET print_order = 10 WHERE name = 'برجر لحمة';
UPDATE categories SET print_order = 20 WHERE name = 'سندويشات دجاج';
UPDATE categories SET print_order = 30 WHERE name = 'أجنحة دجاج';
UPDATE categories SET print_order = 40 WHERE name = 'إضافات وبطاطا';

-- تحديث لاحق: الدجاج يطبع أول بالفاتورة
UPDATE categories SET print_order = 10 WHERE name = 'سندويشات دجاج';
UPDATE categories SET print_order = 20 WHERE name = 'أجنحة دجاج';
UPDATE categories SET print_order = 30 WHERE name = 'برجر لحمة';

-- صورة زخرفية للشعار/الجملة التسويقية (خط يدوي جاهز كصورة) — تُستخدم بالفاتورة بدل النص العادي
ALTER TABLE settings ADD COLUMN IF NOT EXISTS tagline_image TEXT NOT NULL DEFAULT '';

-- تحديث اسم المطعم
UPDATE settings SET restaurant_name = 'سوبر برجر' WHERE id = 1;

-- إعدادات قابلة للتعديل بشاشة الإعدادات: حجم خط اسم الصنف بالفاتورة، وعرض أعمدة الكمية/السعر/المجموع (بالمليمتر)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_item_font_size INT NOT NULL DEFAULT 14;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_col_qty_width INT NOT NULL DEFAULT 7;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_col_price_width INT NOT NULL DEFAULT 9;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_col_total_width INT NOT NULL DEFAULT 10;

-- إعدادات نقاط الولاء — قابلة للتعديل بشاشة الإعدادات بدل ما تكون ثابتة بالكود
ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_earn_amount NUMERIC(10,2) NOT NULL DEFAULT 10; -- المبلغ اللازم لكسب نقطة وحدة
ALTER TABLE settings ADD COLUMN IF NOT EXISTS loyalty_redeem_value NUMERIC(10,2) NOT NULL DEFAULT 0.5; -- قيمة النقطة الواحدة عند الاستبدال

-- تفعيل/تعطيل طاولة من إعدادات النظام
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;

-- مكوّن أساسي (يبلش مفعّل) مقابل إضافة اختيارية (تبلش مطفية) — المكونات القديمة الموجودة تضل "أساسية" بشكل افتراضي، ما بتغيّر سلوكها الحالي
ALTER TABLE product_ingredients ADD COLUMN IF NOT EXISTS default_included BOOLEAN NOT NULL DEFAULT true;

-- سجل السحوبات النقدية من الصندوق
CREATE TABLE IF NOT EXISTS cash_withdrawals (
  id SERIAL PRIMARY KEY,
  amount NUMERIC(10,2) NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  staff_name TEXT,
  recipient_type TEXT, -- 'supplier' | 'staff' | null (سحبة عامة بدون مستلم محدد)
  recipient_id INT,
  recipient_name TEXT, -- نسخة من اسم المستلم وقت السحبة، حتى يضل السجل واضح حتى لو انحذف المورد/الموظف لاحقاً
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- جرد الصندوق — سجل مطابقة يومي بين المتوقع بالصندوق والفعلي. الحقول غير الرصيد الافتتاحي
-- تصير معروفة بس وقت إكمال الجرد الكامل — ممكن نسجّل الرصيد الافتتاحي لحاله الصبح قبل ما نعمل الجرد
CREATE TABLE IF NOT EXISTS cash_register_audits (
  id SERIAL PRIMARY KEY,
  audit_date DATE NOT NULL UNIQUE,
  opening_balance NUMERIC(10,2) NOT NULL,
  orders_total NUMERIC(10,2),
  withdrawals_total NUMERIC(10,2),
  expected_amount NUMERIC(10,2),
  actual_amount NUMERIC(10,2),
  difference NUMERIC(10,2),
  staff_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- سحوبات مرتبطة بمورد أو موظف محدد
ALTER TABLE cash_withdrawals ADD COLUMN IF NOT EXISTS recipient_type TEXT;
ALTER TABLE cash_withdrawals ADD COLUMN IF NOT EXISTS recipient_id INT;
ALTER TABLE cash_withdrawals ADD COLUMN IF NOT EXISTS recipient_name TEXT;

-- السماح بحفظ الرصيد الافتتاحي لحاله (بدون باقي حقول الجرد) لقواعد البيانات الموجودة أصلاً
ALTER TABLE cash_register_audits ALTER COLUMN orders_total DROP NOT NULL;
ALTER TABLE cash_register_audits ALTER COLUMN withdrawals_total DROP NOT NULL;
ALTER TABLE cash_register_audits ALTER COLUMN expected_amount DROP NOT NULL;
ALTER TABLE cash_register_audits ALTER COLUMN actual_amount DROP NOT NULL;
ALTER TABLE cash_register_audits ALTER COLUMN difference DROP NOT NULL;

-- خيار نوع/حجم يظهر بالكاشير بس، ومخفي عن موقع الطلبات (زي "دبل" لو بدك تبيعيها بالمحل بس)
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS hidden_from_website BOOLEAN NOT NULL DEFAULT false;

-- عناصر تصميم الفاتورة المطبوعة (قابلة للتعديل من الإعدادات)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_header_slogan_image TEXT NOT NULL DEFAULT ''; -- صورة جملة مزخرفة بأعلى الفاتورة (جنب الشعار)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_header_lines TEXT NOT NULL DEFAULT ''; -- أسطر قصيرة تحت الجملة (كل سطر لحاله)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_subtitle_delivery TEXT NOT NULL DEFAULT 'نصلك أينما كنت';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_subtitle_takeaway TEXT NOT NULL DEFAULT 'جاهز للاستلام';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_subtitle_dinein TEXT NOT NULL DEFAULT 'صحتين وعافية';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_qr_image TEXT NOT NULL DEFAULT ''; -- صورة رمز QR بالتذييل
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_qr_url TEXT NOT NULL DEFAULT ''; -- رابط رمز QR (بيترسم بدقة الطابعة — أوضح من الصورة)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_thanks_text TEXT NOT NULL DEFAULT 'شكراً لثقتكم وتشجيعكم';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_bottom_text TEXT NOT NULL DEFAULT ''; -- سطر أخير بآخر الفاتورة

-- نقاط الولاء لكل طلب — حتى تنطبع صح بكل نسخ الفاتورة (حتى إعادة الطباعة بعدين من شاشة الطلبات)
-- فاضية (NULL) للطلبات بدون رقم زبون أو لما نظام النقاط مطفي
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_earned INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_redeemed INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_balance INT; -- رصيد الزبون بعد هاد الطلب

-- سعر الإضافة (للمكونات الاختيارية) — زي "جبنة إضافية +3". صفر = إضافة مجانية
ALTER TABLE product_ingredients ADD COLUMN IF NOT EXISTS price NUMERIC(10,2) NOT NULL DEFAULT 0;

-- تعديل الطلبات بعد الطباعة
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS item_meta JSONB; -- تفاصيل الصنف كما انطلب (النوع، الإضافات، المكونات المشالة، الملاحظة) — لإعادة فتحه للتعديل بدقة
ALTER TABLE orders ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS edited_by TEXT;

-- المبلغ يلي دفعه الزبون فعلياً (نقدي) — حتى إعادة طباعة الفاتورة تعرض "المدفوع / الباقي" زي الأصلية
ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(10,2);

-- إعدادات موسّعة لطباعة الفاتورة (كلها قابلة للتعديل من الإعدادات). الأحجام بالبكسل، والأبعاد بالمليمتر على تصميم 56مم
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_notes_font_size INT NOT NULL DEFAULT 10;          -- خط ملاحظات الصنف
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_table_number_font_size INT NOT NULL DEFAULT 12;   -- خط أرقام الجدول (السعر والمجموع)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_order_number_font_size INT NOT NULL DEFAULT 15;   -- خط رقم الطلب
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_customer_font_size INT NOT NULL DEFAULT 14;       -- خط الهاتف والعنوان
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_total_font_size INT NOT NULL DEFAULT 13;          -- خط المجموع الكلي
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_logo_size INT NOT NULL DEFAULT 24;                -- حجم الشعار
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_qr_size INT NOT NULL DEFAULT 18;                  -- حجم رمز QR

-- ضبط ذكي لاسم الصنف بالفاتورة (سطر واحد لو بيتسع، وإلا سطرين، والكلمة ما بتنقسم)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_name_autofit BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_name_min_font_size INT NOT NULL DEFAULT 11; -- أقل حجم خط بيصغّر لإله الضبط الذكي
ALTER TABLE settings ADD COLUMN IF NOT EXISTS receipt_show_item_icon BOOLEAN NOT NULL DEFAULT true; -- أيقونة بجانب اسم الصنف (بتاخد حوالي 5مم)

-- طلبات انعملت بدون نت: معرّفها المحلي — حتى لو انبعتت مرتين (الرد ضاع بالطريق) ما تنحفظ مرتين
ALTER TABLE orders ADD COLUMN IF NOT EXISTS offline_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS orders_offline_ref_uniq ON orders(offline_ref) WHERE offline_ref IS NOT NULL;

-- رقم الطلب = تاريخ + تسلسل يومي (مثلاً 1106-023). نفس الرقم ممكن يرجع بعد سنة، فالتفرّد صار على (اليوم + التسلسل)
CREATE TABLE IF NOT EXISTS order_counters (
  day DATE PRIMARY KEY,
  last INT NOT NULL DEFAULT 0
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_day DATE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS daily_seq INT;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS orders_day_seq_uniq ON orders(order_day, daily_seq) WHERE order_day IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_order_no_idx ON orders(order_no);

-- رسائل واتساب للزبون (عبر Evolution API): الوقت المقدّر و"طلبك جاهز"
ALTER TABLE orders ADD COLUMN IF NOT EXISTS eta_minutes INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS eta_sent_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS eta_sent_by TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_sent_at TIMESTAMPTZ;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS wa_eta_template TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS wa_ready_template TEXT NOT NULL DEFAULT '';

-- تأكيد طلبات الموقع بالواتساب: الطلب بيستنى لحد ما توصل رسالة الزبون على واتساب المطعم
ALTER TABLE orders ADD COLUMN IF NOT EXISTS awaiting_wa BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_confirmed_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_jid TEXT; -- حساب الواتساب يلي بعت الطلب (منرد عليه بالضبط)
CREATE INDEX IF NOT EXISTS orders_awaiting_wa_idx ON orders(created_at) WHERE awaiting_wa = true;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS wa_require_confirm BOOLEAN NOT NULL DEFAULT false;

-- ===== صندوق رسائل الواتساب + المساعد الذكي =====
CREATE TABLE IF NOT EXISTS wa_conversations (
  id SERIAL PRIMARY KEY,
  jid TEXT NOT NULL UNIQUE,              -- حساب الواتساب (منرد عليه بالضبط)
  phone TEXT,                            -- الرقم (لو معروف)
  name TEXT,                             -- اسم الزبون بالواتساب
  customer_id INT,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_preview TEXT NOT NULL DEFAULT '',
  unread INT NOT NULL DEFAULT 0,
  ai_enabled BOOLEAN NOT NULL DEFAULT true,  -- المساعد بيرد بهاي المحادثة؟ (بيطفى لحاله لما موظف يرد)
  needs_human BOOLEAN NOT NULL DEFAULT false,
  needs_human_reason TEXT,
  draft_order JSONB,                     -- الطلب يلي المساعد عم يجهزه مع الزبون
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_conversations_last_idx ON wa_conversations(last_message_at DESC);

CREATE TABLE IF NOT EXISTS wa_messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id INT NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,               -- in / out
  kind TEXT NOT NULL DEFAULT 'text',     -- text / image / audio / other
  body TEXT NOT NULL DEFAULT '',
  media_note TEXT,                       -- وصف الصورة / نص الفويس
  sender TEXT NOT NULL DEFAULT 'customer', -- customer / staff / ai / phone
  sender_name TEXT,
  ai_status TEXT,                        -- suggested / sent / rejected (ردود المساعد)
  rating SMALLINT,                       -- 1 / -1
  wa_id TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_messages_conv_idx ON wa_messages(conversation_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS wa_messages_waid_uniq ON wa_messages(wa_id) WHERE wa_id IS NOT NULL;

-- دليل المساعد (شخصيته، قواعده، أسئلة وأجوبة، أمثلة) — كل حفظ نسخة جديدة، فبترجعي لأي نسخة
CREATE TABLE IF NOT EXISTS ai_guide_versions (
  id SERIAL PRIMARY KEY,
  content JSONB NOT NULL,
  note TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- استهلاك الذكاء الاصطناعي باليوم (للحد اليومي وصفحة الأداء)
CREATE TABLE IF NOT EXISTS ai_usage (
  day DATE NOT NULL,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,                    -- chat / vision / audio / analysis
  requests INT NOT NULL DEFAULT 0,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, kind)
);

ALTER TABLE settings ADD COLUMN IF NOT EXISTS ai_config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ai_created BOOLEAN NOT NULL DEFAULT false;


-- حجز الطاولات: مين حاجز ورقمه وإمتى
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS reserved_name TEXT;
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS reserved_phone TEXT;
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS reserved_for TIMESTAMPTZ;
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS reserved_party INT;
ALTER TABLE restaurant_tables ADD COLUMN IF NOT EXISTS reserved_note TEXT;

-- جرد الصندوق: الكاش لحاله والفيزا لحالها، وطلبات من برا النظام (تطبيقات توصيل...)
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS cash_orders_total NUMERIC(10,2);
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS card_orders_total NUMERIC(10,2);
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS card_actual NUMERIC(10,2);      -- مجموع ماكينة الفيزا (اختياري)
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS card_difference NUMERIC(10,2);
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS external_orders JSONB NOT NULL DEFAULT '[]'; -- [{source, amount, count, method: cash|card|later}]
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS external_cash NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS external_card NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE cash_register_audits ADD COLUMN IF NOT EXISTS external_later NUMERIC(10,2) NOT NULL DEFAULT 0;

-- تتبّع "الدفع لاحقاً" (مطفي = الطلب بينحسب كأنه انقبض كاش وقت الطلب، زي قبل)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS track_pay_later BOOLEAN NOT NULL DEFAULT true;
-- الدفع لاحقاً: لما الزبون يرجع يدفع (كاش أو فيزا) — المصاري بتنحسب بيوم الدفع، مش بيوم الطلب
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_by TEXT;
CREATE INDEX IF NOT EXISTS orders_pay_later_idx ON orders(created_at) WHERE payment_method = 'pay-later';

-- ===== التقرير اليومي على الواتساب =====
CREATE TABLE IF NOT EXISTS daily_reports (
  day DATE PRIMARY KEY,           -- يوم العمل
  sent_at TIMESTAMPTZ,
  sent_to TEXT,
  text TEXT NOT NULL DEFAULT '',
  data JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE daily_reports ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;

-- ===== بيانات للذكاء الاصطناعي (قراءة بس) =====
-- نسخة "نظيفة" من بيانات النظام: بدون أسماء الزبائن، تلفوناتهم، عناوينهم، ولا رموز الموظفين.
-- المحلل بيقدر يستعلم منها بحرية (SELECT بس، داخل معاملة للقراءة فقط)، وما بيوصل للجداول الأصلية.
DROP SCHEMA IF EXISTS ai_data CASCADE;
CREATE SCHEMA ai_data;

-- دقيقة بداية يوم العمل (نص الفترة بين السكّرة والفتحة) — نفس منطق السيرفر
CREATE FUNCTION ai_data.cutoff_minutes() RETURNS int LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT
      COALESCE(NULLIF(split_part(open_time, ':', 1), '')::int * 60 + NULLIF(split_part(open_time, ':', 2), '')::int, 780) % 1440 AS o,
      COALESCE(NULLIF(split_part(close_time, ':', 1), '')::int * 60 + NULLIF(split_part(close_time, ':', 2), '')::int, 0) % 1440 AS c
    FROM public.settings WHERE id = 1
  )
  SELECT ((c + ((o - c + 1440) % 1440) / 2) % 1440)::int FROM s
$$;
CREATE FUNCTION ai_data.business_day(ts timestamptz) RETURNS date LANGUAGE sql STABLE AS $$
  SELECT ((ts AT TIME ZONE 'Asia/Hebron') - make_interval(mins => ai_data.cutoff_minutes()))::date
$$;

CREATE VIEW ai_data.orders AS
  SELECT id, order_no, COALESCE(order_day, ai_data.business_day(created_at)) AS business_day,
         created_at AT TIME ZONE 'Asia/Hebron' AS local_time,
         order_type, status, payment_method,
         CASE WHEN ai_created THEN 'whatsapp_ai' ELSE order_source END AS source,
         subtotal, discount, delivery_fee, total, amount_paid, coupon_code,
         cashier_name, table_number, customer_id, points_earned, points_redeemed,
         cancelled_by, cancelled_at AT TIME ZONE 'Asia/Hebron' AS cancelled_local_time, cancel_reason,
         edited_by, edited_at AT TIME ZONE 'Asia/Hebron' AS edited_local_time,
         kitchen_status, eta_minutes, awaiting_wa,
         paid_at AT TIME ZONE 'Asia/Hebron' AS paid_local_time, paid_by,
         ai_data.business_day(COALESCE(paid_at, created_at)) AS money_day -- يوم دخول المصاري (للدفع لاحقاً = يوم الدفع)
    FROM public.orders;
CREATE VIEW ai_data.order_items AS
  SELECT oi.id, oi.order_id, oi.product_id, oi.product_name, oi.quantity, oi.unit_price, oi.line_total,
         v.name AS variant_name,
         oi.item_meta->'removedIngredients' AS removed_ingredients,
         oi.item_meta->'addedIngredients' AS added_ingredients,
         (oi.item_meta ? 'priceOverride') AS price_changed_by_cashier,
         (oi.item_meta->>'originalUnitPrice')::numeric AS original_unit_price
    FROM public.order_items oi
    LEFT JOIN public.product_variants v ON v.id = NULLIF(oi.item_meta->>'variantId', '')::int;
CREATE VIEW ai_data.products AS
  SELECT id, category_id, name, description, price, cost, in_stock, is_featured, is_popular, sort_order,
         created_at AT TIME ZONE 'Asia/Hebron' AS created_local_time
    FROM public.products;
CREATE VIEW ai_data.categories AS SELECT id, name, sort_order FROM public.categories;
CREATE VIEW ai_data.product_variants AS SELECT id, product_id, name, price_delta, is_default, hidden_from_website FROM public.product_variants;
CREATE VIEW ai_data.product_ingredients AS SELECT * FROM public.product_ingredients;
CREATE VIEW ai_data.customers AS
  SELECT id, loyalty_points, created_at AT TIME ZONE 'Asia/Hebron' AS created_local_time FROM public.customers;
CREATE VIEW ai_data.coupons AS SELECT * FROM public.coupons;
CREATE VIEW ai_data.staff AS SELECT id, name, role, active, hourly_rate FROM public.staff_users;
CREATE VIEW ai_data.time_entries AS
  SELECT t.id, t.staff_id, s.name AS staff_name, s.role,
         t.clock_in AT TIME ZONE 'Asia/Hebron' AS clock_in_local, t.clock_out AT TIME ZONE 'Asia/Hebron' AS clock_out_local,
         ROUND(EXTRACT(EPOCH FROM (COALESCE(t.clock_out, now()) - t.clock_in)) / 3600.0, 2) AS hours
    FROM public.time_entries t LEFT JOIN public.staff_users s ON s.id = t.staff_id;
CREATE VIEW ai_data.inventory_items AS SELECT * FROM public.inventory_items;
CREATE VIEW ai_data.recipe_ingredients AS SELECT * FROM public.recipe_ingredients;
CREATE VIEW ai_data.stock_movements AS
  SELECT id, inventory_item_id, supplier_id, type, quantity, unit_cost, note,
         created_at AT TIME ZONE 'Asia/Hebron' AS local_time, ai_data.business_day(created_at) AS business_day
    FROM public.stock_movements;
CREATE VIEW ai_data.suppliers AS SELECT id, name FROM public.suppliers;
CREATE VIEW ai_data.cash_withdrawals AS
  SELECT id, amount, reason, staff_name, recipient_type, recipient_name,
         created_at AT TIME ZONE 'Asia/Hebron' AS local_time, ai_data.business_day(created_at) AS business_day
    FROM public.cash_withdrawals;
CREATE VIEW ai_data.cash_register_audits AS SELECT * FROM public.cash_register_audits;
CREATE VIEW ai_data.restaurant_tables AS SELECT id, number, seats, status, enabled FROM public.restaurant_tables;
CREATE VIEW ai_data.whatsapp_conversations AS
  SELECT id, customer_id, ai_enabled, needs_human, created_at AT TIME ZONE 'Asia/Hebron' AS created_local_time,
         last_message_at AT TIME ZONE 'Asia/Hebron' AS last_message_local_time
    FROM public.wa_conversations;
CREATE VIEW ai_data.daily_reports AS SELECT day, sent_at, text FROM public.daily_reports;

-- رسائل الديلفري على الواتساب: الإعدادات (أرقام الديلفري...) + مين وصله الطلب وإمتى
ALTER TABLE settings ADD COLUMN IF NOT EXISTS delivery_config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_phones JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_sent_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_error TEXT;
-- الرسالة التفاعلية (استلام/مشغول): لمين انبعت الطلب وشو رد كل واحد، ومين أخده
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_offers JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_claimed_at TIMESTAMPTZ;

-- الوقت المقدّر: إعدادات الاقتراح التلقائي (قدرة المطبخ) + وقت الجاهزية الفعلي (بيتغيّر لما الكاشير تغيّر الوقت)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS eta_config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS eta_at TIMESTAMPTZ;

-- البيع من الكاشير حتى لو الصنف "غير متوفر" (الموقع والمساعد بيضلوا ملتزمين بالتوفر)
ALTER TABLE settings ADD COLUMN IF NOT EXISTS pos_allow_out_of_stock BOOLEAN NOT NULL DEFAULT false;

-- "خلص لليوم": الصنف غير متوفر لحد يوم العمل هاد، وبيرجع متوفر لحاله بأول يوم العمل الجاي
ALTER TABLE products ADD COLUMN IF NOT EXISTS restock_on DATE;

-- الوجبات (شاشة الكاشير بالشكل السريع): زر واحد بينزّل أكتر من صنف بسعر الوجبة.
-- items = [{ productId, quantity, variantId? }] — الأصناف نفسها بتنطلب، فالمطبخ والمخزون والتقارير بيشوفوها عادي
CREATE TABLE IF NOT EXISTS combos (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  price NUMERIC(10,2) NOT NULL DEFAULT 0,
  items JSONB NOT NULL DEFAULT '[]',
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);

-- رسائل الديلفري: آخر نسخة انبعتت (تفاصيل + وقت) — رسالة "تعديل" بتطلع بس لو تغيّر إشي بيهم الديلفري
ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_last_text JSONB;
