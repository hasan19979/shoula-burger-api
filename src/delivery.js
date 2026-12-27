/**
 * رسائل الديلفري على الواتساب — كل طلب توصيل بيوصل لموبايل الديلفري لحاله (من رقم المطعم المربوط بـEvolution).
 *
 * الرسالة تفاعلية: تفاصيل التوصيل (بدون الأصناف ولا رابط خريطة) + استفتاء فيه "✅ استلام" و"⛔ مشغول".
 *  - أول ديلفري بيختار "استلام" بياخد الطلب: بيوصله "الطلب إلك"، والباقي بيوصلهم "فلان أخده — لا تطلع".
 *  - "مشغول": بينشال من الطلب. لو كلهم مشغولين، الطلب بيتعلّم أحمر بالكاشير.
 *  - لو الاستفتاء ما وصل صوته (حسب نسخة Evolution)، الديلفري بيقدر يكتب "استلام" أو "مشغول" (أو 1 / 2) — نفس الشي.
 * بعد ما حدا ياخده: "جاهز / تعديل / إلغاء / وقت جديد" بتروح إله بس.
 * الإرسال بالخلفية — ما بيأخّر حفظ الطلب ولا طباعته. لو فشل، السبب بينحفظ على الطلب وبيبين بالكاشير.
 */
const crypto = require('crypto');
const pool = require('./db/pool');
const wa = require('./whatsapp');
const { TZ } = require('./businessDay');
const { broadcast } = require('./realtime');

const OPT_TAKE = '✅ استلام';
const OPT_BUSY = '⛔ مشغول';

const DEFAULT_CONFIG = {
  enabled: false,
  drivers: [], // [{ id, name, phone }]
  defaultDriver: 'all', // لطلبات الموقع والواتساب (يلي ما حدا اختارلها ديلفري): 'all' أو id
  sources: { pos: true, online: true },
  readyMessage: true, // لما المطبخ يعلّم الطلب "جاهز"
  updates: true, // رسالة لما الطلب ينعدّل أو ينلغى أو يتغيّر وقته
  claimMinutes: 5, // بعدها لو ما حدا أخد الطلب بيطلع أحمر بالكاشير
};

// الإعدادات بالذاكرة (زي إعدادات المساعد) — حتى ما نصحّي قاعدة البيانات مع كل طلب
let cache = null;
let cacheAt = 0;
function normalize(c = {}) {
  const drivers = (Array.isArray(c.drivers) ? c.drivers : [])
    .map((d) => ({
      id: String(d.id || crypto.randomBytes(4).toString('hex')).slice(0, 20),
      name: String(d.name || '').trim().slice(0, 40),
      phone: wa.latinDigits(String(d.phone || '')).replace(/[^\d+]/g, '').slice(0, 20),
      // الرقم يلي زبط عليه الواتساب (970 أو 972) — بيتثبّت بعد أول رسالة، وبينمسح لو الرقم تغيّر
      waNumber: /^\d{10,15}$/.test(String(d.waNumber || '')) && d.waFor === d.phone ? String(d.waNumber) : undefined,
      waFor: d.waFor === d.phone ? d.phone : undefined,
    }))
    .filter((d) => d.name || d.phone)
    .slice(0, 20);
  const def = c.defaultDriver === 'all' || drivers.some((d) => d.id === c.defaultDriver) ? c.defaultDriver : 'all';
  const claim = Math.round(Number(c.claimMinutes));
  return {
    enabled: !!c.enabled,
    drivers,
    defaultDriver: def,
    sources: { pos: c.sources?.pos !== false, online: c.sources?.online !== false },
    readyMessage: c.readyMessage !== false,
    updates: c.updates !== false,
    claimMinutes: Number.isFinite(claim) && claim >= 1 && claim <= 60 ? claim : 5,
  };
}
async function getConfig() {
  if (cache && Date.now() - cacheAt < 6 * 60 * 60 * 1000) return cache;
  const { rows } = await pool.query('SELECT delivery_config FROM settings WHERE id = 1');
  cache = normalize({ ...DEFAULT_CONFIG, ...(rows[0]?.delivery_config || {}) });
  cacheAt = Date.now();
  return cache;
}
async function saveConfig(patch) {
  const current = await getConfig();
  const next = normalize({ ...current, ...patch, sources: { ...current.sources, ...(patch.sources || {}) } });
  for (const d of next.drivers) {
    if (d.phone && !wa.normalizePhone(d.phone)) {
      const e = new Error(`رقم ${d.name || 'الديلفري'} مش صالح (${d.phone})`);
      e.status = 400;
      throw e;
    }
  }
  await pool.query('UPDATE settings SET delivery_config = $1 WHERE id = 1', [JSON.stringify(next)]);
  cache = next;
  cacheAt = Date.now();
  return next;
}

/* ---------------- نص الرسائل ---------------- */
function clock(date) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}
function money(n) {
  return Number(n || 0).toFixed(2).replace(/\.00$/, '');
}
function realPhone(p) {
  const v = String(p || '').trim();
  return v && v !== '-' ? v : '';
}
function realName(n) {
  const v = String(n || '').trim();
  return v && !['زبون الكاشير', 'زبون', '-'].includes(v) ? v : '';
}
/** الطلب مدفوع؟ — طلبات الموقع/الواتساب "كاش" يعني الدفع عند الاستلام (بيحصّلها الديلفري) */
function isPaid(o) {
  if (o.payment_method === 'pay-later') return false;
  if (o.paid_at) return true;
  if (o.order_source === 'pos') return true;
  return o.payment_method !== 'cash' || o.amount_paid != null;
}
function etaLine(o) {
  if (!o.eta_minutes) return '';
  const at = o.eta_at ? new Date(o.eta_at) : new Date((o.eta_sent_at ? new Date(o.eta_sent_at) : new Date(o.created_at)).getTime() + o.eta_minutes * 60000);
  return `⏰ جاهز تقريباً: *${clock(at)}*`;
}
/** تفاصيل التوصيل — بدون الأصناف (الديلفري بيحتاج يعرف لوين وكم يحصّل بس) */
function details(o, cfg, currency) {
  const L = [];
  const name = realName(o.customer_name);
  const phone = realPhone(o.customer_phone);
  if (name) L.push(`👤 ${name}`);
  if (phone) L.push(`📞 ${phone}`);
  if (o.address) L.push(`📍 ${o.address}`);
  if (o.notes) L.push(`📝 ملاحظة: ${o.notes}`);
  L.push('');
  L.push(isPaid(o) ? `✅ *مدفوع — لا تحصّل اشي* (${money(o.total)} ${currency})` : `💵 *حساب الطلب: ${money(o.total)} ${currency}*`);
  return L;
}
function tidy(lines) {
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
}
/** صياغة متغيرة شوي بكل مرة — حتى الرسايل ما تكون نسخة طبق الأصل (واتساب بيلاحظ الرسايل المتطابقة) */
const pick = (list) => list[Math.floor(Math.random() * list.length)];
function newMessage(o, cfg, currency) {
  // سطر الرد مكتوب دايماً — حتى لو الاستفتاء ما ظهر عند الديلفري، بيقدر يكتب الرد
  const head = pick([`🛵 *طلب توصيل جديد #${o.order_no}*`, `🛵 *في طلب توصيل #${o.order_no}*`, `🛵 *طلب #${o.order_no} — توصيل*`, `🛵 *توصيل جديد: طلب #${o.order_no}*`]);
  const tail = pick(['👇 اختار من الاستفتاء، أو اكتب: *استلام* / *مشغول*', '👇 ردّ من الاستفتاء أو اكتب *استلام* أو *مشغول*', '👇 بتاخده؟ اختار تحت أو اكتب *استلام* / *مشغول*']);
  return tidy([head, etaLine(o), '', ...details(o, cfg, currency), '', tail]);
}
/** بصمة يلي بيهم الديلفري — لو ما تغيّرت، ما في داعي لرسالة "تعديل" */
function fingerprint(o, cfg, currency) {
  return { details: tidy(details(o, cfg, currency)), eta: etaLine(o) };
}

/* ---------------- مساعدات ---------------- */
async function loadOrder(id) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  return rows[0] || null;
}
async function currencyOf() {
  const { rows } = await pool.query('SELECT currency FROM settings WHERE id = 1');
  return rows[0]?.currency || '₪';
}
function targetsFor(cfg, driverId) {
  const pick = driverId || cfg.defaultDriver;
  const list = pick === 'all' ? cfg.drivers : cfg.drivers.filter((d) => d.id === pick);
  return list.filter((d) => wa.normalizePhone(d.phone));
}
/** آخر 9 أرقام — حتى 0599.. و 970599.. و 972599.. يطلعوا نفس الرقم */
function tail9(p) {
  return String(p || '').replace(/\D/g, '').slice(-9);
}
function nameOf(d) {
  return d.name || d.phone;
}
/** بيثبّت الرقم يلي زبط عليه الواتساب — المرة الجاية ما منجرّب 970 و972 من جديد */
function pinNumber(id, phone, number) {
  getConfig()
    .then((cfg) => {
      const drivers = cfg.drivers.map((x) => (x.id === id && x.phone === phone ? { ...x, waNumber: number, waFor: phone } : x));
      return pool.query("UPDATE settings SET delivery_config = jsonb_set(COALESCE(delivery_config,'{}'::jsonb), '{drivers}', $1::jsonb) WHERE id = 1", [JSON.stringify(drivers)]).then(() => {
        cache = { ...cfg, drivers };
        cacheAt = Date.now();
      });
    })
    .catch((err) => console.warn('[delivery] pin number:', err.message));
}
/** بيبعت نص لكل ديلفري — بيرجّع { ok: [{...driver, number}], failed: [{name, error}] } */
async function sendAll(targets, text) {
  const ok = [];
  const failed = [];
  for (const d of targets) {
    try {
      const number = await wa.sendToCustomer(d.number || d.waNumber || d.phone, text);
      ok.push({ ...d, number });
      if (d.id && d.phone && d.waNumber !== number && !d.number) pinNumber(d.id, d.phone, number);
    } catch (err) {
      failed.push({ name: nameOf(d), error: err.message });
    }
  }
  return { ok, failed };
}
function errText(failed) {
  return failed.length ? failed.map((f) => `${f.name}: ${f.error}`).join(' • ').slice(0, 300) : null;
}
const STATUS_COLS = 'id, driver_name, driver_sent_at, driver_error, driver_status, driver_claimed_at, driver_offers';
function publish(row) {
  if (!row) return row;
  const out = {
    id: row.id,
    driver_name: row.driver_name,
    driver_sent_at: row.driver_sent_at,
    driver_error: row.driver_error,
    driver_status: row.driver_status,
    driver_claimed_at: row.driver_claimed_at,
    driver_busy: (row.driver_offers || []).filter((x) => x.status === 'busy').map((x) => x.name),
  };
  broadcast('order-driver', out);
  return out;
}

/* ---------------- طلب جديد → للديلفري ---------------- */
/**
 * driverId: يلي اختارته الكاشير ('all' = للكل)، فاضي = الافتراضي من الإعدادات.
 * force = إعادة إرسال يدوية / تحويل لديلفري تاني (حتى لو انبعت قبل أو المصدر مطفي).
 */
async function sendNew(orderId, { driverId, force = false } = {}) {
  const cfg = await getConfig();
  if (!force && !cfg.enabled) return null;
  const order = await loadOrder(orderId);
  if (!order) return null;
  if (order.order_type !== 'delivery' || order.status === 'cancelled') {
    if (force) throw Object.assign(new Error('هاد مش طلب توصيل فعّال'), { status: 400 });
    return null;
  }
  if (!force) {
    if (order.driver_sent_at) return null;
    if (!cfg.sources[order.order_source === 'pos' ? 'pos' : 'online']) return null;
  }
  const targets = targetsFor(cfg, driverId);
  if (!targets.length) {
    if (force) throw Object.assign(new Error('ما في ديلفري برقم صالح — ضيفي أرقام الديلفري من الإعدادات'), { status: 400 });
    const { rows } = await pool.query(`UPDATE orders SET driver_error = $2 WHERE id = $1 RETURNING ${STATUS_COLS}`, [order.id, 'ما في رقم ديلفري بالإعدادات']);
    return publish(rows[0]);
  }

  const text = newMessage(order, cfg, await currencyOf());
  const { ok, failed } = await sendAll(targets, (force && order.driver_sent_at ? '🔁 ' : '') + text);
  // الاستفتاء (استلام / مشغول) لكل واحد وصلته الرسالة
  const offers = [];
  const pollErrors = [];
  for (const d of ok) {
    let pollId = null;
    try {
      const r = await wa.sendPoll(d.number, `طلب #${order.order_no} — بتاخده؟`, [OPT_TAKE, OPT_BUSY]);
      pollId = r?.key?.id || null;
    } catch (err) {
      // الاستفتاء ما انبعت (نسخة Evolution) — الرسالة الأولى فيها سطر "اكتب استلام / مشغول"، فالرد بيضل شغال
      pollErrors.push(`الاستفتاء ما انبعت لـ${nameOf(d)}: ${err.message}`);
      console.warn('[delivery] poll failed:', err.message);
    }
    offers.push({ id: d.id, name: nameOf(d), phone: d.phone, number: d.number, pollId, status: 'pending' });
  }

  // تحويل لديلفري تاني: يلي كان واصله الطلب قبل (وما رجع انختار) بيوصله إنه تحوّل
  if (force && ok.length && Array.isArray(order.driver_offers)) {
    const now = new Set(ok.map((d) => tail9(d.phone)));
    const dropped = order.driver_offers.filter((x) => x.status !== 'busy' && !now.has(tail9(x.phone)));
    if (dropped.length) await sendAll(dropped, `↪️ *طلب #${order.order_no} تحوّل لـ${ok.map(nameOf).join('، ')}* — لا تطلع عليه`);
  }

  if (!ok.length) {
    const { rows } = await pool.query(`UPDATE orders SET driver_error = $2 WHERE id = $1 RETURNING ${STATUS_COLS}`, [order.id, errText(failed)]);
    return publish(rows[0]);
  }
  const { rows } = await pool.query(
    `UPDATE orders SET driver_offers = $2::jsonb, driver_status = 'sent', driver_name = $3,
            driver_phones = $4::jsonb, driver_sent_at = now(), driver_claimed_at = NULL, driver_error = $5, driver_last_text = $6::jsonb
      WHERE id = $1 RETURNING ${STATUS_COLS}`,
    [order.id, JSON.stringify(offers), ok.map(nameOf).join('، '), JSON.stringify(ok.map((d) => d.number)), [errText(failed), ...pollErrors].filter(Boolean).join(' • ').slice(0, 300) || null, JSON.stringify(fingerprint(order, cfg, await currencyOf()))]
  );
  return publish(rows[0]);
}

/* ---------------- رد الديلفري: استلام / مشغول ---------------- */
async function claim(order, offer) {
  const others = (order.driver_offers || []).filter((x) => x !== offer);
  // ذرّي: أول واحد بس بياخده (لو ردّوا الاثنين بنفس اللحظة)
  const updatedOffers = (order.driver_offers || []).map((x) =>
    x === offer ? { ...x, status: 'accepted' } : x.status === 'pending' ? { ...x, status: 'lost' } : x
  );
  const { rows } = await pool.query(
    `UPDATE orders SET driver_status = 'claimed', driver_claimed_at = now(), driver_name = $2,
            driver_phones = $3::jsonb, driver_offers = $4::jsonb, driver_error = NULL
      WHERE id = $1 AND driver_status IN ('sent', 'all_busy') AND status <> 'cancelled'
      RETURNING ${STATUS_COLS}`,
    [order.id, offer.name, JSON.stringify([offer.number || offer.phone]), JSON.stringify(updatedOffers)]
  );
  if (!rows.length) {
    const fresh = await loadOrder(order.id);
    const msg = fresh?.status === 'cancelled' ? `❌ طلب #${order.order_no} انلغى` : `↪️ طلب #${order.order_no} أخده ${fresh?.driver_name || 'غيرك'} — لا تطلع عليه`;
    await sendAll([offer], msg).catch(() => {});
    return { result: 'too-late' };
  }
  await sendAll([offer], `✅ *طلب #${order.order_no} إلك* — بالتوفيق${order.eta_minutes ? `\n${etaLine(order)}` : ''}`);
  const losers = others.filter((x) => x.status === 'pending');
  if (losers.length) await sendAll(losers, `↪️ *${offer.name} أخد طلب #${order.order_no}* — لا تطلع عليه`);
  publish(rows[0]);
  return { result: 'claimed' };
}

async function busy(order, offer) {
  const offers = (order.driver_offers || []).map((x) => (x === offer ? { ...x, status: 'busy' } : x));
  const stillOpen = offers.some((x) => x.status === 'pending');
  const { rows } = await pool.query(
    `UPDATE orders SET driver_offers = $2::jsonb,
            driver_status = CASE WHEN driver_status = 'claimed' THEN driver_status ELSE $3 END
      WHERE id = $1 RETURNING ${STATUS_COLS}`,
    [order.id, JSON.stringify(offers), stillOpen ? 'sent' : 'all_busy']
  );
  await sendAll([offer], `👍 تمام — طلب #${order.order_no} مش إلك`).catch(() => {});
  publish(rows[0]);
  return { result: 'busy' };
}

function sha(s) {
  return crypto.createHash('sha256').update(s).digest();
}
/** بيقرأ صوت الاستفتاء من شكل Evolution (مفكوك: أسماء الخيارات / مجمّع: name+voters / هاشات) */
function readVote(payload, senderTail) {
  const picked = new Set();
  const hashes = new Map([OPT_TAKE, OPT_BUSY].map((o) => [o, sha(o)]));
  const asBuf = (v) => {
    if (!v) return null;
    if (Buffer.isBuffer(v)) return v;
    if (Array.isArray(v?.data)) return Buffer.from(v.data);
    if (typeof v === 'string' && /^[A-Fa-f0-9]{64}$/.test(v)) return Buffer.from(v, 'hex');
    if (typeof v === 'string' && v.length >= 40) {
      try { return Buffer.from(v, 'base64'); } catch { return null; }
    }
    return null;
  };
  const visit = (node, depth) => {
    if (!node || depth > 12) return;
    if (Array.isArray(node)) return node.forEach((n) => visit(n, depth + 1));
    if (typeof node !== 'object') return;
    // شكل مجمّع: { name, voters: [...] }
    if (typeof node.name === 'string' && Array.isArray(node.voters)) {
      const mine = node.voters.some((v) => !senderTail || tail9(v) === senderTail || /@lid$/.test(String(v)));
      if (mine && node.voters.length) picked.add(node.name);
    }
    // شكل مفكوك: selectedOptions: ['✅ استلام'] أو [{ name }] أو هاشات
    if (Array.isArray(node.selectedOptions)) {
      for (const so of node.selectedOptions) {
        if (typeof so === 'string' && (so === OPT_TAKE || so === OPT_BUSY)) picked.add(so);
        else if (so && typeof so.name === 'string') picked.add(so.name);
        else {
          const b = asBuf(so);
          if (b) for (const [opt, h] of hashes) if (b.equals(h)) picked.add(opt);
        }
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v, depth + 1);
  };
  visit(payload, 0);
  if (picked.has(OPT_TAKE)) return 'take';
  if (picked.has(OPT_BUSY)) return 'busy';
  return null;
}
function readText(text) {
  const t = wa.latinDigits(String(text || '')).trim().replace(/[.!؟?]+$/, '');
  if (/^(1|✅|استلام|استلم|بستلم|اخدته|أخدته|اخذته|أخذته|انا|أنا|ماشي|تمام اخدته)$/.test(t) || t === OPT_TAKE) return 'take';
  if (/^(2|⛔|مشغول|مش فاضي|لا)$/.test(t) || t === OPT_BUSY) return 'busy';
  return null;
}
function pollIdsIn(payload) {
  const ids = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 10) return;
    if (Array.isArray(node)) return node.forEach((n) => visit(n, depth + 1));
    if (node.pollCreationMessageKey?.id) ids.add(String(node.pollCreationMessageKey.id));
    if (node.key?.id) ids.add(String(node.key.id));
    if (node.keyId) ids.add(String(node.keyId));
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v, depth + 1);
  };
  visit(payload, 0);
  return [...ids];
}
function senderOf(d) {
  const key = d?.key || {};
  let jid = key.remoteJid || d?.remoteJid || '';
  if (/@lid$/.test(jid)) jid = key.senderPn || key.remoteJidAlt || d?.senderPn || jid;
  return String(jid);
}

/**
 * بيتنادى من webhook الواتساب لكل رسالة/تحديث. لو المرسل ديلفري → منعالج رده وما بيروح للمساعد ولا للصندوق.
 * بيرجّع { driver: true, ... } لو الرسالة من ديلفري (حتى لو ما فهمنا ردّه)، أو null.
 */
async function onWebhook(d, text) {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.drivers.length) return null;
  const sender = senderOf(d);
  const st = tail9(sender);
  const driver = cfg.drivers.find((x) => tail9(x.phone) === st);
  if (!driver) return null;
  // رسائلنا نحنا للديلفري (أو علامات القراءة) — ما بتدخل صندوق الزبائن
  if (d?.key?.fromMe || d?.fromMe) return { driver: true, driverInfo: driver, ignored: 'own' };

  const vote = readVote(d, st);
  const action = vote || readText(text);
  const base = { driver: true, driverInfo: driver, viaPoll: !!vote, action };
  if (!action) return { ...base, ignored: 'no-action' };

  // الطلب: من رقم الاستفتاء، وإلا آخر طلب مستني هالديلفري (آخر 6 ساعات)
  let order = null;
  const ids = pollIdsIn(d);
  if (ids.length) {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE created_at > now() - interval '12 hours'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(driver_offers, '[]'::jsonb)) x WHERE x->>'pollId' = ANY($1::text[]))
        ORDER BY driver_sent_at DESC LIMIT 1`,
      [ids]
    );
    order = rows[0] || null;
  }
  if (!order) {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE driver_sent_at > now() - interval '6 hours' AND status <> 'cancelled'
          AND driver_status IN ('sent', 'all_busy')
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(driver_offers, '[]'::jsonb)) x
                       WHERE right(regexp_replace(x->>'phone', '\\D', '', 'g'), 9) = $1 AND x->>'status' = ANY($2::text[]))
        ORDER BY driver_sent_at DESC LIMIT 1`,
      [st, action === 'take' ? ['pending', 'busy'] : ['pending']]
    );
    order = rows[0] || null;
  }
  if (!order) return { ...base, orderNo: order?.order_no, ignored: 'no-open-order' };
  const offer = (order.driver_offers || []).find((x) => tail9(x.phone) === st);
  if (!offer) return { ...base, orderNo: order?.order_no, ignored: 'not-offered' };
  if (order.status === 'cancelled') {
    await sendAll([offer], `❌ طلب #${order.order_no} انلغى`).catch(() => {});
    return { ...base, orderNo: order?.order_no, result: 'cancelled' };
  }
  if (action === 'take') {
    if (order.driver_status === 'claimed') {
      if (offer.status !== 'accepted') await sendAll([offer], `↪️ طلب #${order.order_no} أخده ${order.driver_name} — لا تطلع عليه`).catch(() => {});
      return { ...base, orderNo: order?.order_no, result: 'already' };
    }
    return { ...base, orderNo: order.order_no, ...(await claim(order, offer)) };
  }
  if (offer.status === 'accepted') {
    // كان آخده وهلأ بيحكي مشغول → الطلب برجع مفتوح للكاشير (أحمر) لتبعته لغيره
    const offers = order.driver_offers.map((x) => (x === offer ? { ...x, status: 'busy' } : x));
    const { rows } = await pool.query(
      `UPDATE orders SET driver_offers = $2::jsonb, driver_status = 'all_busy', driver_claimed_at = NULL WHERE id = $1 RETURNING ${STATUS_COLS}`,
      [order.id, JSON.stringify(offers)]
    );
    await sendAll([offer], `👍 تمام — طلب #${order.order_no} رجع للمطعم`).catch(() => {});
    publish(rows[0]);
    return { ...base, orderNo: order?.order_no, result: 'released' };
  }
  if (offer.status !== 'pending') return { ...base, orderNo: order?.order_no, ignored: 'answered' };
  return { ...base, orderNo: order.order_no, ...(await busy(order, offer)) };
}

/* ---------------- للمساعد الذكي: محادثة الديلفري ---------------- */
/** هاد الرقم ديلفري؟ (رسائل الديلفري بتنفهم بسياق طلباته، مش كزبون) */
async function driverForJid(jid) {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.drivers.length) return null;
  const st = tail9(String(jid || '').split('@')[0]);
  if (!st) return null;
  return cfg.drivers.find((x) => tail9(x.phone) === st) || null;
}
/** طلبات الديلفري المفتوحة (آخر 12 ساعة): يلي أخدها أو يلي انعرضت عليه */
async function driverOrders(driver) {
  const st = tail9(driver.phone);
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE order_type = 'delivery' AND driver_sent_at > now() - interval '12 hours'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(driver_offers, '[]'::jsonb)) x
                     WHERE right(regexp_replace(x->>'phone', '\\D', '', 'g'), 9) = $1)
      ORDER BY driver_sent_at DESC LIMIT 8`,
    [st]
  );
  const currency = await currencyOf();
  return rows.map((o) => {
    const offer = (o.driver_offers || []).find((x) => tail9(x.phone) === st) || {};
    const ready = o.kitchen_status === 'ready' || o.kitchen_status === 'served' || !!o.ready_sent_at;
    return {
      order_no: o.order_no,
      الحالة: o.status === 'cancelled' ? 'ملغي' : ready ? 'جاهز للاستلام' : 'بالتحضير',
      إله: offer.status === 'accepted' ? 'أخده هو' : o.driver_status === 'claimed' ? `أخده ${o.driver_name}` : offer.status === 'busy' ? 'حكى مشغول' : 'لسا ما رد',
      الزبون: realName(o.customer_name) || null,
      تلفون_الزبون: realPhone(o.customer_phone) || null,
      العنوان: o.address || null,
      ملاحظة: o.notes || null,
      الحساب: isPaid(o) ? `مدفوع (${money(o.total)} ${currency}) — لا يحصّل` : `يحصّل ${money(o.total)} ${currency}`,
      جاهز_تقريباً: etaLine(o).replace(/[*⏰]/g, '').replace('جاهز تقريباً:', '').trim() || null,
    };
  });
}
/** المساعد بينفّذ رد الديلفري (استلام / مشغول) لما يفهمه من كلام عادي */
async function driverAct(driver, orderNo, action) {
  const st = tail9(driver.phone);
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE order_no = $1 AND driver_sent_at > now() - interval '12 hours' ORDER BY id DESC LIMIT 1`,
    [String(orderNo || '').replace(/^#/, '').trim()]
  );
  const order = rows[0];
  if (!order) return { error: 'ما لقيت هالطلب بطلبات الديلفري' };
  const offer = (order.driver_offers || []).find((x) => tail9(x.phone) === st);
  if (!offer) return { error: 'هاد الطلب ما انعرض على هاد الديلفري' };
  if (order.status === 'cancelled') return { error: 'الطلب ملغي' };
  if (action === 'take') {
    if (order.driver_status === 'claimed') return offer.status === 'accepted' ? { ok: true, note: 'هو آخده أصلاً' } : { error: `الطلب أخده ${order.driver_name}` };
    const r = await claim(order, offer);
    return r.result === 'claimed' ? { ok: true, note: 'الطلب صار إله وانبعتله تأكيد' } : { error: 'الطلب راح لغيره' };
  }
  if (action === 'busy') {
    if (offer.status === 'busy') return { ok: true, note: 'مسجّل مشغول أصلاً' };
    await busy(order, offer);
    return { ok: true, note: 'انسجّل إنه مشغول' };
  }
  return { error: 'action لازم take أو busy' };
}

/* ---------------- رسائل المتابعة ---------------- */
/** للديلفري يلي أخد الطلب — أو قبل ما حدا ياخده: لكل يلي لسا ما حكوا "مشغول" */
async function sendFollowUp(orderId, kind) {
  const cfg = await getConfig();
  if (!cfg.enabled) return null;
  if (kind === 'ready' ? !cfg.readyMessage : !cfg.updates) return null;
  const order = await loadOrder(orderId);
  if (!order || !order.driver_sent_at || order.order_type !== 'delivery') return null;
  const offers = Array.isArray(order.driver_offers) ? order.driver_offers : [];
  let targets;
  if (order.driver_status === 'claimed') targets = offers.filter((x) => x.status === 'accepted');
  else targets = offers.filter((x) => x.status === 'pending');
  if (!targets.length) {
    // طلبات قديمة (قبل الاستفتاء): على الأرقام المحفوظة
    const phones = Array.isArray(order.driver_phones) ? order.driver_phones : [];
    targets = order.driver_status ? [] : phones.map((p) => ({ name: p, phone: p, number: p }));
  }
  if (!targets.length) return null;
  const currency = await currencyOf();
  const fp = fingerprint(order, cfg, currency);
  const prev = order.driver_last_text || null;
  let text;
  if (kind === 'ready') text = pick([`✅ *طلب #${order.order_no} جاهز — تعال خده*`, `✅ *طلب #${order.order_no} جاهز*، تعال خده`, `✅ جاهز: *طلب #${order.order_no}* — تعال`]);
  else if (kind === 'cancel') text = `❌ *طلب #${order.order_no} انلغى — لا تطلع عليه*${order.cancel_reason ? `\nالسبب: ${order.cancel_reason}` : ''}`;
  else {
    // تعديل / وقت جديد: بس لو تغيّر إشي بيهم الديلفري (العنوان، الرقم، المبلغ، الملاحظة، الوقت).
    // تعديل الأصناف لحاله ما بيوصله — هو أصلاً ما بيشوف الأصناف
    const detailsChanged = !prev || prev.details !== fp.details;
    const etaChanged = !prev || prev.eta !== fp.eta;
    if (kind === 'update' && detailsChanged) {
      text = tidy([pick([`✏️ *تعديل على طلب #${order.order_no}* — هاي النسخة الجديدة:`, `✏️ *طلب #${order.order_no} تعدّل* — التفاصيل الجديدة:`]), fp.eta, '', ...details(order, cfg, currency)]);
    } else if (etaChanged && fp.eta) {
      text = pick([`⏰ *وقت جديد لطلب #${order.order_no}*`, `⏰ *طلب #${order.order_no} — تغيّر الوقت*`]) + `\n${fp.eta.replace('⏰ ', '')}`;
    } else {
      return null;
    }
  }
  const { failed } = await sendAll(targets, text);
  if (kind !== 'ready' && kind !== 'cancel') await pool.query('UPDATE orders SET driver_last_text = $2::jsonb WHERE id = $1', [order.id, JSON.stringify(fp)]);
  if (failed.length) {
    const { rows } = await pool.query(`UPDATE orders SET driver_error = $2 WHERE id = $1 RETURNING ${STATUS_COLS}`, [order.id, errText(failed)]);
    publish(rows[0]);
  }
  return true;
}

/** تشغيل بالخلفية — الطلب بيتحفظ ويطبع بدون ما يستنى الواتساب */
function later(fn) {
  setImmediate(() => {
    Promise.resolve()
      .then(fn)
      .catch((err) => console.error('⚠️ رسالة الديلفري ما انبعتت:', err.message));
  });
}
const notifyNew = (id, opts) => later(() => sendNew(id, opts));
/**
 * التعديلات وتغيير الوقت بتستنى 45 ثانية: لو صار كذا تعديل ورا بعض، بتطلع رسالة وحدة بآخر نسخة.
 * "جاهز" و"انلغى" بيطلعوا على طول (والإلغاء بيلغي أي تعديل كان مستني).
 */
const COALESCE_MS = Number(process.env.WA_DRIVER_COALESCE_MS) || 45000;
const pendingFollowUps = new Map(); // orderId → { timer, kind }
function notifyFollowUp(id, kind) {
  const p = pendingFollowUps.get(id);
  if (kind === 'update' || kind === 'eta') {
    const merged = p && p.kind === 'update' ? 'update' : kind;
    if (p) clearTimeout(p.timer);
    const timer = setTimeout(() => {
      pendingFollowUps.delete(id);
      later(() => sendFollowUp(id, merged));
    }, COALESCE_MS);
    timer.unref?.();
    pendingFollowUps.set(id, { timer, kind: merged });
    return;
  }
  if (kind === 'cancel' && p) {
    clearTimeout(p.timer);
    pendingFollowUps.delete(id);
  }
  later(() => sendFollowUp(id, kind));
}

module.exports = { getConfig, saveConfig, sendNew, sendFollowUp, notifyNew, notifyFollowUp, onWebhook, driverForJid, driverOrders, driverAct, newMessage, readVote, readText, DEFAULT_CONFIG, OPT_TAKE, OPT_BUSY };
