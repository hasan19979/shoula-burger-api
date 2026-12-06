const express = require('express');
const pool = require('../db/pool');
const asyncHandler = require('../utils/asyncHandler');
const requireStaffAuth = require('../middleware/staffAuth');
const { requireStaffRole } = requireStaffAuth;
const wa = require('../whatsapp');
const businessDay = require('../businessDay');
const { broadcast } = require('../realtime');
const waConfirm = require('../waConfirm');
const aiStore = require('../ai/store');
const ai = require('../ai/providers');
const crypto = require('crypto');

const router = express.Router();

const DEFAULT_ETA = 'أهلين {الاسم} 👋\nاستلمنا طلبك رقم {رقم_الطلب} وبيكون جاهز خلال {الدقائق} دقيقة تقريباً (حوالي الساعة {الوقت}).\nشكراً إنك اخترت {المطعم} 🔥';
const DEFAULT_READY = 'يا هلا {الاسم} 🔥\nطلبك رقم {رقم_الطلب} صار جاهز!\n{المطعم}';

/** الاسم الأول للتحية — "أبو أحمد" و"أم علي" بيضلوا كلمتين */
function firstName(name, fallback = 'يا غالي') {
  const w = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return fallback;
  return /^(أبو|ابو|أم|ام|بنت|ابن)$/.test(w[0]) && w[1] ? `${w[0]} ${w[1]}` : w[0];
}

function clockAfter(minutes) {
  const d = new Date(Date.now() + minutes * 60000);
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: businessDay.TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

async function loadOrderAndSettings(id) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!rows.length) return { order: null };
  const { rows: s } = await pool.query('SELECT * FROM settings WHERE id = 1');
  return { order: rows[0], settings: s[0] || {} };
}

/** رسائل الوقت و"جاهز" بتنحفظ كمان بصندوق الرسائل (حتى المحادثة تكون كاملة) */
async function logToInbox(order, target, text, staffName) {
  try {
    const jid = order.wa_jid || (String(target).includes('@') ? target : `${target}@s.whatsapp.net`);
    const store = require('../ai/store');
    const conv = await store.upsertConversation(jid, {});
    await store.addMessage(conv.id, { direction: 'out', body: text, sender: 'staff', sender_name: staffName || null });
  } catch {
    /* الصندوق مش ضروري لنجاح الإرسال */
  }
}

function sendError(res, err) {
  if (err instanceof wa.WhatsAppError) return res.status(err.status).json({ error: err.message });
  throw err;
}

// GET /api/whatsapp/status — هل الربط مفعّل ومتصل؟ وآخر رسالة وصلت من Evolution (للإعدادات)
router.get('/status', requireStaffAuth, asyncHandler(async (req, res) => {
  const state = await wa.connectionState();
  const out = { ...state, ...waConfirm.stats(), webhookConfigured: !!process.env.WA_WEBHOOK_SECRET };
  // المدير بيشوف رابط الـWebhook كامل (حتى ينسخه لإعدادات Evolution)
  if (['admin', 'manager'].includes(req.staff?.role) && process.env.WA_WEBHOOK_SECRET) {
    out.webhookPath = `/api/whatsapp/webhook?secret=${encodeURIComponent(process.env.WA_WEBHOOK_SECRET)}`;
  }
  res.json(out);
}));

/**
 * POST /api/whatsapp/webhook?secret=... — Evolution بيبعت هون كل رسالة بتوصل على واتساب المطعم.
 * محمي بكلمة سرية (WA_WEBHOOK_SECRET على Render). بيقبل كمان /webhook/messages-upsert
 * (لو مفعّل "Webhook by Events" بـEvolution).
 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// آخر طلب webhook انرفض وليش — بيبيّن بـ"فحص الربط" (بدون ما نخزّن محتوى الرسائل)
let lastRejected = null;
router.post(['/webhook', '/webhook/:event'], asyncHandler(async (req, res) => {
  const secret = process.env.WA_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'WA_WEBHOOK_SECRET مش محطوط على Render' });
  if (!safeEqual(req.query.secret, secret)) {
    lastRejected = { at: new Date().toISOString(), reason: 'secret' };
    return res.status(401).json({ error: 'unauthorized' });
  }
  const instance = req.body?.instance || req.body?.instanceName;
  const expected = wa.config().instance;
  if (instance && expected && instance !== expected) {
    lastRejected = { at: new Date().toISOString(), reason: 'instance', instance: String(instance).slice(0, 60) };
    return res.json({ ignored: 'instance' });
  }
  const body = req.params.event && !req.body?.event ? { ...req.body, event: req.params.event.replace(/-/g, '.') } : req.body;
  const result = await waConfirm.handleIncoming(body);
  res.json(result);
}));

/**
 * GET /api/whatsapp/diagnose — "فحص الربط": بيمشي على كل حلقة بالسلسلة ويحكي وين انقطعت.
 * Render ← Evolution ← الواتساب ← Webhook ← النظام ← المساعد
 */
router.get('/diagnose', requireStaffAuth, asyncHandler(async (req, res) => {
  if (!['admin', 'manager'].includes(req.staff?.role)) return res.status(403).json({ error: 'للمدير بس' });
  const checks = [];
  const add = (key, ok, title, detail, fix) => checks.push({ key, ok, title, detail: detail || '', fix: fix || '' });
  const c = wa.config();
  const tail9 = (s) => String(s || '').replace(/\D/g, '').slice(-9);

  add('env', c.ready, 'إعدادات Evolution على Render',
    c.ready ? `${c.url} · Instance: ${c.instance}` : 'ناقص EVOLUTION_URL أو EVOLUTION_INSTANCE أو EVOLUTION_API_KEY',
    c.ready ? '' : 'Render ← Environment: حطي القيم الثلاثة وSave');
  if (!c.ready) return res.json({ checks });

  // 1) السيرفر واصل؟
  let reach = null;
  try {
    const r = await fetch(c.url, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    reach = { ok: r.ok, version: j.version || '' };
  } catch (err) {
    reach = { ok: false, error: err.message };
  }
  add('reach', !!reach.ok, 'سيرفر Evolution شغال وواصل', reach.ok ? `نسخة ${reach.version || '?'}` : `ما قدرنا نوصل: ${reach.error || ''}`,
    reach.ok ? '' : 'تأكدي إنو الرابط صح وإنو السيرفر شغال (افتحيه بالمتصفح)');
  if (!reach.ok) return res.json({ checks });

  // 2) المفتاح + الـInstance + الاتصال
  let state = null;
  try {
    const d = await wa.evoFetch(`/instance/connectionState/${encodeURIComponent(c.instance)}`);
    state = d?.instance?.state || d?.state || null;
    add('instance', true, 'المفتاح صح والـInstance موجود', c.instance);
  } catch (err) {
    add('instance', false, 'المفتاح أو اسم الـInstance', err.message,
      /مفتاح/.test(err.message) ? 'EVOLUTION_API_KEY على Render لازم يكون نفس API Key Global تبع السيرفر' : `اسم الـInstance على Render (${c.instance}) لازم يكون نفس الاسم بالضبط على Evolution`);
    return res.json({ checks, lastWebhookAt: waConfirm.stats().lastWebhookAt, lastRejected });
  }
  add('connected', state === 'open', 'الواتساب مربوط (مسحتي الـQR)', state ? `الحالة: ${state}` : 'ما عرفنا الحالة',
    state === 'open' ? '' : 'افتحي لوحة Evolution ← Get QR Code وامسحيه من موبايل المطعم');

  // 3) أي رقم مربوط؟ (هو الرقم يلي بيشتغل عليه المساعد)
  try {
    const list = await wa.evoFetch(`/instance/fetchInstances?instanceName=${encodeURIComponent(c.instance)}`);
    const arr = Array.isArray(list) ? list : [list];
    const inst = arr.map((x) => x?.instance || x).find((x) => (x?.instanceName || x?.name) === c.instance) || arr[0]?.instance || arr[0];
    const owner = String(inst?.ownerJid || inst?.owner || inst?.number || '').split('@')[0];
    const { rows } = await pool.query('SELECT whatsapp_number FROM settings WHERE id = 1');
    const site = rows[0]?.whatsapp_number || '';
    if (owner) {
      const same = !site || tail9(owner) === tail9(site);
      add('number', same, 'الرقم المربوط هو رقم المطعم', `مربوط: ${owner}${site ? ` · رقم المطعم بالإعدادات: ${site}` : ''}`,
        same ? '' : 'الزبائن بيبعتوا على رقم الإعدادات، والمساعد على الرقم المربوط — لازم يكونوا نفس الرقم (اربطي الرقم الصح بالـQR)');
    }
  } catch { /* نسخ قديمة ما بترجّع الرقم */ }

  // 4) الـWebhook على Evolution بيأشّر علينا؟
  const secret = process.env.WA_WEBHOOK_SECRET || '';
  try {
    const w = await wa.evoFetch(`/webhook/find/${encodeURIComponent(c.instance)}`);
    const hook = w?.webhook || w || {};
    const url = String(hook.url || '');
    const events = (hook.events || []).map((e) => String(e).toUpperCase().replace(/\./g, '_'));
    const enabled = hook.enabled !== false && !!url;
    const ours = /\/api\/whatsapp\/webhook/.test(url);
    let sec = '';
    try { sec = new URL(url).searchParams.get('secret') || ''; } catch { /* رابط مش صالح */ }
    const secretOk = !!secret && sec === secret;
    add('webhook', enabled && ours && secretOk, 'رابط الـWebhook على Evolution',
      !url ? 'ما في رابط' : !enabled ? 'الـWebhook مطفي' : !ours ? 'الرابط مش لنظامك' : !secretOk ? 'الكلمة السرية بالرابط مش مطابقة' : 'صح',
      enabled && ours && secretOk ? '' : 'انسخي "رابط الـWebhook" من هون والصقيه بإعدادات الـInstance على Evolution (Enabled)');
    const hasUpsert = events.length === 0 || events.includes('MESSAGES_UPSERT');
    add('events', hasUpsert, 'حدث MESSAGES_UPSERT مفعّل (الرسائل)', events.length ? events.join('، ') : 'كل الأحداث',
      hasUpsert ? '' : 'فعّلي MESSAGES_UPSERT بإعدادات الـWebhook');
    if (events.length && !events.includes('MESSAGES_UPDATE')) add('events2', false, 'حدث MESSAGES_UPDATE (استفتاء الديلفري)', 'مش مفعّل', 'فعّليه حتى يوصل اختيار الديلفري من الاستفتاء');
    if (hook.webhookByEvents || hook.byEvents) add('byEvents', true, 'Webhook by Events', 'مفعّل — مقبول');
  } catch (err) {
    add('webhook', false, 'رابط الـWebhook على Evolution', `ما قدرنا نقرأه: ${err.message}`, 'تأكدي منه يدوياً بلوحة Evolution');
  }

  // 5) وصل اشي فعلاً؟
  const { lastWebhookAt } = waConfirm.stats();
  if (lastRejected && (!lastWebhookAt || lastRejected.at > lastWebhookAt)) {
    add('rejected', false, 'Evolution بيبعت بس النظام رافض',
      lastRejected.reason === 'secret' ? 'الكلمة السرية بالرابط غلط' : `جاي من Instance اسمه "${lastRejected.instance}" والنظام مستني "${c.instance}"`,
      lastRejected.reason === 'secret' ? 'انسخي الرابط من جديد من هون' : `غيري EVOLUTION_INSTANCE على Render لـ "${lastRejected.instance}" أو العكس`);
  }
  add('received', !!lastWebhookAt, 'وصلت رسائل من Evolution للنظام',
    lastWebhookAt ? `آخر وحدة: ${lastWebhookAt}` : 'ولا وحدة من آخر تشغيل للسيرفر',
    lastWebhookAt ? '' : 'ابعتي "مرحبا" من رقم تاني لرقم المطعم وأعيدي الفحص');

  // 6) المساعد
  const cfg = await aiStore.getConfig();
  const anyKey = ['anthropic', 'openai', 'gemini'].some((p) => ai.hasKey(p));
  add('assistant', !!cfg.enabled && anyKey, 'المساعد الذكي مفعّل وبيرد',
    !cfg.enabled ? 'المساعد مطفي' : !anyKey ? 'ما في مفتاح ذكاء اصطناعي على Render' : 'مفعّل',
    !cfg.enabled ? 'الإعدادات ← الذكاء الاصطناعي ← شغّلي المساعد' : !anyKey ? 'ضيفي مفتاح (مثلاً GEMINI_API_KEY) على Render' : '');
  res.json({ checks, lastWebhookAt, lastRejected });
}));

// POST /api/whatsapp/orders/:id/confirm — تأكيد يدوي من الكاشير (الرسالة وصلت بس ما انقرأ رقم الطلب منها)
router.post('/orders/:id/confirm', requireStaffAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT awaiting_wa FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'الطلب مش موجود' });
  const order = await waConfirm.confirmOrder(req.params.id, null);
  if (!order) return res.status(409).json({ error: 'الطلب انلغى — ما بينفع يتأكد' });
  const { rows: items } = await pool.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
  const full = { ...order, items };
  if (rows[0].awaiting_wa) { broadcast('new-order', full); require('../delivery').notifyNew(order.id); }
  res.json(full);
}));

// POST /api/whatsapp/orders/:id/eta { minutes, force? } — بيبعت للزبون الوقت المقدّر للطلب
router.post('/orders/:id/eta', requireStaffAuth, asyncHandler(async (req, res) => {
  const minutes = Math.round(Number(req.body?.minutes));
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) return res.status(400).json({ error: 'الوقت لازم يكون بين 1 و 240 دقيقة' });
  const { order, settings } = await loadOrderAndSettings(req.params.id);
  if (!order) return res.status(404).json({ error: 'الطلب مش موجود' });
  if (order.eta_sent_at && !req.body?.force) {
    return res.status(409).json({ error: `انبعت الوقت قبل (${order.eta_minutes} دقيقة). اكبسي "إرسال مرة تانية" إذا بدك تبعتي وقت جديد.`, code: 'ALREADY_SENT' });
  }
  let rows;
  try {
    rows = await sendEta(order.id, minutes, req.staff?.name, { order, settings });
  } catch (err) {
    return sendError(res, err);
  }
  require('../delivery').notifyFollowUp(order.id, 'eta'); // الديلفري كمان بيعرف الوقت الجديد
  res.json(rows[0]);
}));

// POST /api/whatsapp/orders/:id/ready { force? } — "طلبك جاهز"
router.post('/orders/:id/ready', requireStaffAuth, asyncHandler(async (req, res) => {
  const { order, settings } = await loadOrderAndSettings(req.params.id);
  if (!order) return res.status(404).json({ error: 'الطلب مش موجود' });
  if (order.ready_sent_at && !req.body?.force) {
    return res.status(409).json({ error: 'انبعتت رسالة "جاهز" قبل.', code: 'ALREADY_SENT' });
  }
  const text = wa.fillTemplate(settings.wa_ready_template || DEFAULT_READY, {
    'الاسم': firstName(order.customer_name),
    'رقم_الطلب': order.order_no,
    'المطعم': settings.restaurant_name || '',
  });
  let target;
  try {
    target = await wa.sendToCustomer(order.customer_phone, text, order.wa_jid);
  } catch (err) {
    return sendError(res, err);
  }
  logToInbox(order, target, text, req.staff?.name);
  const { rows } = await pool.query(
    'UPDATE orders SET ready_sent_at = now() WHERE id = $1 RETURNING id, eta_minutes, eta_sent_at, ready_sent_at',
    [order.id]
  );
  broadcast('order-whatsapp', rows[0]);
  res.json(rows[0]);
}));

// POST /api/whatsapp/test { phone, template? } — المدير: رسالة تجربة لرقمه
router.post('/test', requireStaffAuth, requireStaffRole('admin', 'manager'), asyncHandler(async (req, res) => {
  if (!wa.normalizePhone(req.body?.phone)) return res.status(400).json({ error: 'اكتبي رقم صالح' });
  const { rows: s } = await pool.query('SELECT * FROM settings WHERE id = 1');
  const settings = s[0] || {};
  const which = req.body?.template === 'ready' ? 'ready' : 'eta';
  const text = wa.fillTemplate(which === 'ready' ? settings.wa_ready_template || DEFAULT_READY : settings.wa_eta_template || DEFAULT_ETA, {
    'الاسم': firstName(req.staff?.name, 'تجربة'),
    'رقم_الطلب': '1106-023',
    'الدقائق': 20,
    'الوقت': clockAfter(20),
    'المطعم': settings.restaurant_name || '',
  });
  let number;
  try {
    number = await wa.sendToCustomer(req.body.phone, `🧪 رسالة تجربة\n\n${text}`);
  } catch (err) {
    return sendError(res, err);
  }
  res.json({ ok: true, number });
}));


/** بيبعت رسالة الوقت للزبون وبيحفظ الوقت على الطلب (من زر "إرسال الوقت" أو "تغيير الوقت") */
async function sendEta(orderId, minutes, staffName, preloaded) {
  const { order, settings } = preloaded || (await loadOrderAndSettings(orderId));
  if (!order) throw new wa.WhatsAppError('الطلب مش موجود', 404);
  const text = wa.fillTemplate(settings.wa_eta_template || DEFAULT_ETA, {
    'الاسم': firstName(order.customer_name),
    'رقم_الطلب': order.order_no,
    'الدقائق': minutes,
    'الوقت': clockAfter(minutes),
    'المطعم': settings.restaurant_name || '',
  });
  const target = await wa.sendToCustomer(order.customer_phone, text, order.wa_jid);
  logToInbox(order, target, text, staffName);
  const { rows } = await pool.query(
    `UPDATE orders SET eta_minutes = $1, eta_sent_at = now(), eta_sent_by = $2, eta_at = now() + make_interval(mins => $1)
      WHERE id = $3 RETURNING id, eta_minutes, eta_sent_at, eta_at, ready_sent_at`,
    [minutes, staffName || null, order.id]
  );
  broadcast('order-whatsapp', rows[0]); // باقي الأجهزة بتشوف إنه انبعت
  return rows;
}

module.exports = router;
module.exports.sendEta = sendEta;
module.exports.DEFAULT_ETA = DEFAULT_ETA;
module.exports.DEFAULT_READY = DEFAULT_READY;
