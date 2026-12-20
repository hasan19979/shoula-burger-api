/**
 * تنبيهات الاستهلاك لصاحب النظام شخصياً (مش للموظفين ولا بالبرنامج):
 * قبل ما يخلص الحد المجاني بـ Render أو Neon بتوصله رسالة واتساب على رقمه الخاص.
 *
 * الإعداد كله على Render (Environment) — ما حدا من البرنامج بيشوفه ولا بيغيّره:
 *   ALERT_PHONE      رقم الواتساب الشخصي (مثلاً 9725xxxxxxxx) — بدونه ما في تنبيهات
 *   NEON_API_KEY     (اختياري) مفتاح Neon — حتى نعرف ساعات التشغيل والنقل الشهري بالضبط
 *   RENDER_API_KEY   (اختياري) مفتاح Render — حتى نعرف النقل (Bandwidth) ودقائق البناء بالضبط
 *   الحدود (لو غيّرت الخطة): RENDER_BANDWIDTH_GB=5  RENDER_BUILD_MIN=500  RENDER_HOURS=750
 *                            NEON_CU_HOURS=100  NEON_STORAGE_GB=1  NEON_EGRESS_GB=5
 *
 * بدون المفاتيح: منقيس لحالنا (تقريبي) — حجم قاعدة البيانات، النقل اللي طلع من السيرفر، ساعات التشغيل، الذاكرة.
 * التنبيه بيوصل مرة وحدة لكل مستوى (70% ثم 85% ثم 95%) بكل شهر، ولما يوصل لـ 100%.
 * وصاحب النظام بيقدر يبعت "استهلاك" من رقمه لواتساب المطعم → بيوصله تقرير فوري.
 */
const pool = require('./db/pool');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const num = (k, d) => Number(env(k, d)) || d;
const LEVELS = [70, 85, 95, 100];
const GB = 1e9;

// ===== عدّادات محلية (بدون مفاتيح) =====
let bytesOut = 0; // اللي طلع من السيرفر منذ آخر حفظ
let started = false;

function monthKey(d = new Date()) {
  return d.toISOString().slice(0, 7); // شهر Render (UTC، من أول الشهر)
}
function monthStart(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

async function ensureTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_counters (period TEXT NOT NULL, metric TEXT NOT NULL, value BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (period, metric));
    CREATE TABLE IF NOT EXISTS usage_alerts_sent (period TEXT NOT NULL, metric TEXT NOT NULL, level INT NOT NULL, sent_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (period, metric, level));
  `);
}

async function addCounter(metric, value) {
  if (!value) return;
  await pool.query(
    `INSERT INTO usage_counters (period, metric, value) VALUES ($1, $2, $3)
     ON CONFLICT (period, metric) DO UPDATE SET value = usage_counters.value + EXCLUDED.value`,
    [monthKey(), metric, Math.round(value)]
  );
}

/** middleware: بيعدّ حجم كل رد طالع من السيرفر (تقريب للـ Bandwidth لو ما في مفتاح Render) */
function countBytes(req, res, next) {
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  const len = (c, enc) => (c ? (Buffer.isBuffer(c) ? c.length : Buffer.byteLength(String(c), typeof enc === 'string' ? enc : 'utf8')) : 0);
  res.write = (c, enc, cb) => { bytesOut += len(c, enc); return write(c, enc, cb); };
  res.end = (c, enc, cb) => { bytesOut += len(c, enc) + 300; return end(c, enc, cb); }; // +الهيدرز تقريباً
  next();
}

// ===== قراءة الاستهلاك =====
async function neonProject() {
  const key = env('NEON_API_KEY');
  if (!key) return null;
  const h = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  let id = env('NEON_PROJECT_ID');
  if (!id) {
    const r = await fetch('https://console.neon.tech/api/v2/projects?limit=10', { headers: h });
    if (!r.ok) throw new Error(`Neon ${r.status}`);
    const list = (await r.json()).projects || [];
    // المشروع اللي فيه قاعدة البيانات تبعتنا: اسم السيرفر بالرابط فيه معرّف الـ endpoint، بس الأسهل: لو في مشروع واحد
    if (list.length !== 1) throw new Error(`لقيت ${list.length} مشاريع بـ Neon — حطّ NEON_PROJECT_ID`);
    id = list[0].id;
  }
  const r = await fetch(`https://console.neon.tech/api/v2/projects/${id}`, { headers: h });
  if (!r.ok) throw new Error(`Neon ${r.status}`);
  return (await r.json()).project;
}

async function renderGet(path) {
  const r = await fetch(`https://api.render.com/v1${path}`, { headers: { Authorization: `Bearer ${env('RENDER_API_KEY')}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`Render ${r.status}`);
  return r.json();
}

/** مجموع النقل من Render (الشكل: سلاسل فيها values [{timestamp, value}] ووحدة unit) */
function sumRenderSeries(data) {
  let total = 0;
  for (const s of Array.isArray(data) ? data : [data]) {
    const unit = String(s?.unit || 'MB').toLowerCase();
    const mult = unit.startsWith('g') ? 1e9 : unit.startsWith('k') ? 1e3 : unit === 'b' || unit.startsWith('byte') ? 1 : 1e6;
    for (const v of s?.values || []) total += (Number(v.value) || 0) * mult;
  }
  return total;
}

/** كل المقاييس: [{ key, label, used, limit, fmt, note }] */
async function collect() {
  const out = [];
  const errors = [];
  const fmtGB = (b) => (b < GB ? `${Math.round(b / 1e6)} MB` : `${(b / GB).toFixed(2)} GB`);
  const svc = env('RENDER_SERVICE_ID'); // بيحطه Render لحاله
  const since = monthStart();

  // --- Render: النقل (Bandwidth) ---
  let bw = null;
  if (env('RENDER_API_KEY') && svc) {
    try {
      const q = `?resource=${svc}&startTime=${Math.floor(since.getTime() / 1000)}&endTime=${Math.floor(Date.now() / 1000)}`;
      bw = sumRenderSeries(await renderGet(`/metrics/bandwidth${q}`));
    } catch (e) {
      errors.push(`Render: ${e.message}`);
    }
  }
  const { rows: cnt } = await pool.query('SELECT metric, value FROM usage_counters WHERE period = $1', [monthKey()]);
  const counter = (m) => Number(cnt.find((r) => r.metric === m)?.value || 0);
  out.push({
    key: 'render_bandwidth',
    label: 'Render — النقل الشهري (Bandwidth)',
    used: bw ?? counter('bytes_out') + bytesOut,
    limit: num('RENDER_BANDWIDTH_GB', 5) * GB,
    fmt: fmtGB,
    note: bw == null ? 'تقريبي (من عدّاد السيرفر)' : '',
    stop: 'Render بيوقّف السيرفر لآخر الشهر',
  });

  // --- Render: دقائق البناء (كل رفع تحديث) ---
  if (env('RENDER_API_KEY') && svc) {
    try {
      const deps = await renderGet(`/services/${svc}/deploys?limit=100`);
      let mins = 0;
      for (const x of deps) {
        const d = x.deploy || x;
        const s = Date.parse(d.createdAt || d.startedAt);
        const f = Date.parse(d.finishedAt || '');
        if (s >= since.getTime() && f > s) mins += (f - s) / 60000;
      }
      out.push({ key: 'render_build', label: 'Render — دقائق البناء (التحديثات)', used: mins, limit: num('RENDER_BUILD_MIN', 500), fmt: (v) => `${Math.round(v)} دقيقة`, stop: 'ما بتقدر ترفع تحديثات لآخر الشهر' });
    } catch (e) {
      errors.push(`Render deploys: ${e.message}`);
    }
  }

  // --- Render: ساعات التشغيل المجانية ---
  out.push({
    key: 'render_hours',
    label: 'Render — ساعات التشغيل المجانية',
    used: counter('uptime_min') / 60,
    limit: num('RENDER_HOURS', 750),
    fmt: (v) => `${Math.round(v)} ساعة`,
    note: 'لهاد السيرفر بس',
    stop: 'Render بيوقّف السيرفر لآخر الشهر',
  });

  // --- Neon ---
  let np = null;
  try {
    np = await neonProject();
  } catch (e) {
    errors.push(`Neon: ${e.message}`);
  }
  if (np) {
    out.push({ key: 'neon_compute', label: 'Neon — ساعات تشغيل قاعدة البيانات', used: Number(np.compute_time_seconds || 0) / 3600, limit: num('NEON_CU_HOURS', 100), fmt: (v) => `${v.toFixed(1)} CU-ساعة`, stop: 'قاعدة البيانات بتوقف لآخر الشهر — النظام كله بيوقف' });
    if (np.data_transfer_bytes != null) {
      out.push({ key: 'neon_egress', label: 'Neon — النقل الشهري', used: Number(np.data_transfer_bytes), limit: num('NEON_EGRESS_GB', 5) * GB, fmt: fmtGB, stop: 'قاعدة البيانات بتوقف لآخر الشهر — النظام كله بيوقف' });
    }
  }
  // حجم قاعدة البيانات (من القاعدة نفسها — ما بدها مفتاح)
  const { rows: sz } = await pool.query('SELECT pg_database_size(current_database())::bigint AS b');
  const storage = Math.max(Number(sz[0].b), Number(np?.synthetic_storage_size || 0));
  out.push({ key: 'neon_storage', label: 'Neon — حجم قاعدة البيانات', used: storage, limit: num('NEON_STORAGE_GB', 1) * GB, fmt: fmtGB, stop: 'ما بتقدر تسجّل طلبات جديدة', continuous: true });

  // ذاكرة السيرفر (لحظية) — لو قربت من 512MB السيرفر ممكن يوقع
  const rss = process.memoryUsage().rss;
  out.push({ key: 'render_memory', label: 'ذاكرة السيرفر', used: rss, limit: num('RENDER_MEMORY_MB', 512) * 1e6, fmt: (v) => `${Math.round(v / 1e6)} MB`, stop: 'السيرفر ممكن يوقع ويعيد التشغيل', instant: true });

  return { metrics: out, errors };
}

function daysLeftInMonth() {
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return Math.max(0, (end - now) / 86400000);
}

/** لو ضل نفس معدّل الاستهلاك — إمتى بيخلص؟ */
function projection(m) {
  if (m.continuous || m.instant || m.used <= 0) return '';
  const now = new Date();
  const elapsedDays = (now - monthStart(now)) / 86400000;
  if (elapsedDays < 1) return '';
  const perDay = m.used / elapsedDays;
  const daysToLimit = (m.limit - m.used) / perDay;
  if (daysToLimit >= daysLeftInMonth()) return 'بهالمعدّل ما رح يخلص هالشهر ✓';
  const d = new Date(now.getTime() + Math.max(0, daysToLimit) * 86400000);
  return `بهالمعدّل بيخلص تقريباً ${d.toISOString().slice(5, 10).split('-').reverse().join('/')}`;
}

function line(m) {
  const pct = Math.round((m.used / m.limit) * 100);
  const icon = pct >= 95 ? '🔴' : pct >= 70 ? '🟠' : '🟢';
  return `${icon} ${m.label}: ${m.fmt(m.used)} من ${m.fmt(m.limit)} (${pct}%)${m.note ? ` — ${m.note}` : ''}`;
}

function report({ metrics, errors }) {
  const lines = ['📊 *استهلاك النظام هالشهر*', '', ...metrics.map(line)];
  if (errors.length) lines.push('', `⚠️ ما قدرت أقرأ: ${errors.join(' | ')}`);
  return lines.join('\n');
}

async function send(text) {
  const phone = require('./whatsapp').normalizePhone(env('ALERT_PHONE', ''));
  if (!phone) return false;
  await require('./whatsapp').sendText(phone, text);
  return true;
}

/** الفحص الدوري: بيبعت تنبيه بس لما مقياس يعدّي مستوى جديد (70/85/95/100%) لأول مرة بهالشهر */
async function check() {
  if (!env('ALERT_PHONE')) return { skipped: 'no ALERT_PHONE' };
  const data = await collect();
  const period = monthKey();
  const fresh = [];
  for (const m of data.metrics) {
    const pct = (m.used / m.limit) * 100;
    const level = [...LEVELS].reverse().find((l) => pct >= l);
    if (!level) continue;
    // الذاكرة لحظية: تنبيه مرة باليوم بالأكثر. الباقي: مرة لكل مستوى بالشهر
    const per = m.instant ? new Date().toISOString().slice(0, 10) : period;
    const { rowCount } = await pool.query('SELECT 1 FROM usage_alerts_sent WHERE period = $1 AND metric = $2 AND level = $3', [per, m.key, level]);
    if (!rowCount) fresh.push({ m, level, per });
  }
  if (!fresh.length) return { sent: false };
  const top = fresh.sort((a, b) => b.level - a.level)[0];
  const lines = [
    top.level >= 100 ? '🚨 *وصلنا للحد!*' : top.level >= 95 ? '🔴 *تنبيه: قربنا كثير من الحد*' : '🟠 *تنبيه استهلاك*',
    '',
    ...fresh.map(({ m }) => `${line(m)}\n   ${projection(m) || ''}${projection(m) ? '\n   ' : ''}لو خلص: ${m.stop}`),
    '',
    'الحل: ترقية الخطة أو ربط بطاقة دفع قبل ما يخلص. ابعت "استهلاك" لهاد الرقم بأي وقت لتشوف التقرير الكامل.',
  ];
  await send(lines.join('\n')); // لو فشل الإرسال (الواتساب مفصول) ما منسجّل — بنعيد المحاولة بالفحص الجاي
  for (const f of fresh) {
    await pool.query('INSERT INTO usage_alerts_sent (period, metric, level) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [f.per, f.m.key, f.level]);
  }
  return { sent: true, alerts: fresh.map((f) => `${f.m.key}:${f.level}`) };
}

/** رسالة "استهلاك" من رقم صاحب النظام → تقرير فوري. بترجّع true لو انعالجت (ما تروح للمساعد) */
async function onOwnerMessage(m) {
  const owner = require('./whatsapp').normalizePhone(env('ALERT_PHONE', ''));
  if (!owner || m.fromMe) return false;
  const from = String(m.jid || '').split('@')[0].replace(/\D/g, '');
  if (from !== owner) return false;
  if (!/^\s*(استهلاك|الاستهلاك|usage)\s*[؟?]?\s*$/i.test(m.text || '')) return false;
  const data = await collect();
  const proj = data.metrics.filter((x) => projection(x)).map((x) => `• ${x.label.split(' — ')[1] || x.label}: ${projection(x)}`);
  await send(proj.length ? `${report(data)}\n\n${proj.join('\n')}` : report(data));
  return true;
}

function start() {
  if (started) return;
  started = true;
  ensureTables()
    .then(async () => {
      // أول تشغيل بعد ما انحط الرقم: رسالة ترحيب فيها الاستهلاك الحالي — حتى تتأكد إنه التنبيهات واصلة
      if (env('ALERT_PHONE')) {
        const { rowCount } = await pool.query("SELECT 1 FROM usage_alerts_sent WHERE period = 'setup' AND metric = $1", [env('ALERT_PHONE')]);
        if (!rowCount) {
          const data = await collect();
          try {
            await send(`✅ تم تفعيل تنبيهات الاستهلاك على رقمك.\nرح توصلك رسالة لما أي حد يوصل 70% و85% و95%.\n\n${report(data)}`);
            await pool.query("INSERT INTO usage_alerts_sent (period, metric, level) VALUES ('setup', $1, 0) ON CONFLICT DO NOTHING", [env('ALERT_PHONE')]);
          } catch (e) {
            console.error('[usage] welcome failed:', e.message); // بتنبعت بالتشغيل الجاي
          }
        }
      }
    })
    .catch((e) => console.error('[usage] setup failed:', e.message));

  // كل 5 دقايق: منحفظ العدّادات (النقل + دقائق التشغيل)
  setInterval(async () => {
    const b = bytesOut;
    bytesOut = 0;
    try {
      await addCounter('bytes_out', b);
      await addCounter('uptime_min', 5);
    } catch {
      bytesOut += b;
    }
  }, 5 * 60 * 1000).unref();

  // الفحص: بعد 3 دقايق من التشغيل، وبعدها كل 3 ساعات
  const run = () => check().catch((e) => console.error('[usage] check failed:', e.message));
  setTimeout(run, 3 * 60 * 1000).unref();
  setInterval(run, 3 * 60 * 60 * 1000).unref();
}

module.exports = { start, check, collect, report, countBytes, onOwnerMessage };
