const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const settingsRoutes = require('./routes/settings');
const categoriesRoutes = require('./routes/categories');
const productsRoutes = require('./routes/products');
const ordersRoutes = require('./routes/orders');
const couponsRoutes = require('./routes/coupons');
const bannersRoutes = require('./routes/banners');
const shiftsRoutes = require('./routes/shifts');
const staffRoutes = require('./routes/staff');
const modifiersRoutes = require('./routes/modifiers');
const inventoryRoutes = require('./routes/inventory');
const tablesRoutes = require('./routes/tables');
const attendanceRoutes = require('./routes/attendance');
const customersRoutes = require('./routes/customers');
const suppliersRoutes = require('./routes/suppliers');
const withdrawalsRoutes = require('./routes/withdrawals');
const cashAuditRoutes = require('./routes/cashAudit');

const app = express();

app.use(helmet());
// عدّاد النقل الطالع من السيرفر (لتنبيهات الاستهلاك لصاحب النظام)
app.use(require('./usageAlerts').countBytes);

// نسخة الكاشير لبرنامج الويندوز — البرنامج بيفحص manifest.json كل ما يفتح وبيحمّل الجديد لحاله،
// هيك تحديث السيرفر بيحدّث الويندوز معه (بتنبنى بـ npm run build:desktop-ui بمشروع الكاشير)
const path = require('path');
const desktopStatic = (dir) =>
  express.static(path.join(__dirname, '..', dir), {
    fallthrough: false,
    setHeaders: (res, file) => res.setHeader('Cache-Control', /\.(json|html)$/.test(file) || dir === 'desktop-shell' ? 'no-store' : 'public, max-age=31536000, immutable'),
  });
app.use('/desktop-ui', desktopStatic('desktop-ui'));
// "المحرّك" تبع برنامج الويندوز (طباعة، ملفات...) — موقّع بمفتاح صاحبة البرنامج، والبرنامج ما بيقبله بدون توقيع صحيح
app.use('/desktop-shell', desktopStatic('desktop-shell'));
app.use(express.json({ limit: '6mb' }));
// أي طلب بيرجع خطأ (4xx) — منسجّل سببه بالـ Logs، حتى لما الكاشير يشتكي "طلعت رسالة خطأ" نعرف شو صار بالضبط
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 401 && body && body.error) {
      console.log(`⚠️ ${res.statusCode} ${req.method} ${req.originalUrl.split('?')[0]} — ${body.error}${req.staff?.name ? ` (${req.staff.name})` : ''}`);
    }
    return json(body);
  };
  next();
}); // مرفوع من 1mb لاستيعاب صور المنتجات (base64) بعد ضغطها بالمتصفح

// CORS: بس النطاقات المسموحة (موقع الطلب ولوحة التحكم) تقدر تتواصل مع الـ API
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('غير مسموح لهاد النطاق يوصل للـ API (CORS)'));
    }
  }
}));

// حماية بسيطة من هجمات القوة العمياء (brute force) على تسجيل الدخول
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'محاولات كتيرة، حاولي بعد شوي' }
});
app.use('/api/auth/login', loginLimiter);

// حد عام لكل الـ API حتى ما حدا يقدر يغرقه بطلبات
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  message: { error: 'طلبات كتيرة بوقت قصير، حاولي بعد شوي' }
});
app.use('/api/', generalLimiter);

app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));
// نبضة من الكاشير كل كم دقيقة وهو مفتوح — بتخلّي السيرفر صاحي (ما بينام وأول طلب بعد هدوء ما بيتأخر)
app.get('/api/ping', (req, res) => res.json({ ok: true }));
// فحص قاعدة البيانات (بيستعمله الكاشير يعرف إذا السيرفر "واقف" — مثلاً Neon خلص الحد): 503 لو القاعدة مش شغّالة
app.get('/api/health/db', async (req, res) => {
  const timer = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000));
  try {
    await Promise.race([require('./db/pool').query('SELECT 1'), timer]);
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ ok: false, error: 'قاعدة البيانات مش متاحة' });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/categories', categoriesRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/coupons', couponsRoutes);
app.use('/api/banners', bannersRoutes);
app.use('/api/shifts', shiftsRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/modifiers', modifiersRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/tables', tablesRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/customers', customersRoutes);
app.use('/api/suppliers', suppliersRoutes);
app.use('/api/withdrawals', withdrawalsRoutes);
app.use('/api/cash-audit', cashAuditRoutes);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/whatsapp', require('./routes/whatsapp')); // رسائل للزبائن عبر Evolution API
app.use('/api/inbox', require('./routes/inbox')); // صندوق رسائل الواتساب
app.use('/api/delivery', require('./routes/delivery')); // رسائل الديلفري على الواتساب
app.use('/api/combos', require('./routes/combos')); // الوجبات (أكتر من صنف بزر واحد)
app.use('/api/eta', require('./routes/eta')); // الوقت المقدّر: اقتراح تلقائي + تغيير الوقت
// نبضة التقرير اليومي — لخدمة خارجية (مثلاً cron-job.org) تصحّي السيرفر بعد السكّرة. محمية بنفس سر الـ webhook
app.get('/api/ai-tick', async (req, res) => {
  const secret = process.env.WA_WEBHOOK_SECRET;
  if (!secret || req.query.secret !== secret) return res.status(403).json({ error: 'forbidden' });
  try {
    res.json(await require('./ai/dailyReport').tick());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.use('/api/ai', require('./routes/ai')); // المساعد الذكي وتحليل البيانات

// أي مسار مش موجود
app.use((req, res) => {
  res.status(404).json({ error: 'المسار مش موجود' });
});

// معالج أخطاء مركزي — أي خطأ بأي route (حتى لو async) بيوصل لهون
app.use((err, req, res, next) => {
  console.error('❌ خطأ:', err.message);
  console.error(err.stack);
  if (err.message && err.message.includes('CORS')) {
    return res.status(403).json({ error: err.message });
  }
  if (err.code === '23505') {
    return res.status(409).json({ error: 'هاي البيانات موجودة مسبقاً (تكرار غير مسموح)' });
  }
  res.status(500).json({ error: 'صار خطأ غير متوقع بالسيرفر' });
});

module.exports = app;
