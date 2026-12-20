const http = require('http');
const app = require('./app');
const { initRealtime } = require('./realtime');
const autoMigrate = require('./db/autoMigrate');

if (!process.env.JWT_SECRET) {
  console.error('❌ متغير JWT_SECRET مش موجود بملف .env — لازم تحطي نص سري طويل حتى يشتغل تسجيل الدخول.');
  process.exit(1);
}

// شبكة أمان: أي خطأ ما انمسك (مثلاً قاعدة البيانات وقفت فجأة) بينكتب باللوج بدل ما يوقّع السيرفر كله.
// السيرفر لو ضل يوقع ويقوم، Render بيوقفه نهائياً ("suspended ... repeated crashes")
process.on('unhandledRejection', (err) => {
  console.error('⚠️ unhandledRejection:', err && err.stack ? err.stack : err);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ uncaughtException:', err && err.stack ? err.stack : err);
});

const PORT = process.env.PORT || 4000;

// بنستخدم http.createServer بدل app.listen العادي حتى نقدر نلصق Socket.IO على نفس البورت
// (بث لحظي لشاشة المطبخ والطلبات — بدون ما نحتاج بورت أو سيرفر منفصل)
const server = http.createServer(app);
initRealtime(server);

// منحدّث قاعدة البيانات أول (أعمدة/جداول جديدة) وبعدين منشغّل السيرفر —
// لو التحديث فشل منكمّل نشغّل، حتى ما يوقف الموقع كله بسبب عمود ناقص
autoMigrate()
  .catch((err) => console.error('⚠️ التحديث التلقائي لقاعدة البيانات فشل:', err.message))
  .finally(() => {
    require('./waConfirm').startExpiryJob(); // طلبات الموقع يلي ما وصلت رسالتها بتنلغى بعد ساعة
    require('./ai/store').startCleanupJob(); // رسائل الصندوق القديمة بتنمسح (حسب الإعدادات)
    require('./usageAlerts').start(); // تنبيهات واتساب لصاحب النظام قبل ما يخلص الحد المجاني (Render / Neon)
    require('./ai/dailyReport').startScheduler(); // التقرير اليومي على الواتساب بعد السكّرة
    server.listen(PORT, () => {
      console.log(`🚀 السيرفر شغال على البورت ${PORT} (مع اتصال لحظي Socket.IO)`);
    });
  });
