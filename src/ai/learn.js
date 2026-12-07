/**
 * "علّم المساعد من محادثات قديمة": الذكاء الاصطناعي بيقرأ محادثات فيها ردود الموظفين (أو ردود مساعد انقيّمت 👍)،
 * وبيطلع منها اقتراحات للدليل: أسئلة متكررة + أجوبتها، أمثلة ردود، وقواعد.
 * ما بينحفظ إشي لحاله — الموظف بيختار شو يضيف.
 */
const pool = require('../db/pool');
const ai = require('./providers');
const store = require('./store');

async function pickProvider() {
  const cfg = await store.getConfig();
  let p = cfg.analysis?.provider || cfg.chat.provider;
  let m = cfg.analysis?.provider ? cfg.analysis.model : cfg.chat.model;
  if (!ai.hasKey(p)) {
    p = ['anthropic', 'openai', 'gemini'].find((x) => ai.hasKey(x));
    m = '';
  }
  if (!p) throw Object.assign(new Error('ما في مفتاح ذكاء اصطناعي على السيرفر'), { status: 400 });
  return { p, m };
}

const SYSTEM = `إنت بتساعد مطعم يعلّم مساعده الذكي على الواتساب من محادثات حقيقية قديمة.
رح توصلك محادثات بين زبائن وموظفين المطعم (وأحياناً المساعد). تعلّم من **ردود الموظفين** أكثر اشي — هي الأسلوب الصح.
طلّع اقتراحات للدليل:
- faqs: أسئلة بتتكرر أو مهمة + الجواب الصح حسب ما رد الموظف (معلومة ثابتة: أوقات، توصيل، أسعار توصيل، دفع، مكان...). ما تخترع معلومة مش موجودة بالمحادثة.
- examples: أمثلة "الزبون حكى ← الرد المناسب" بأسلوب الموظفين (لهجتهم، طول الرد، الإيموجي).
- rules: قواعد سلوك عامة لاحظتها (مثلاً "دايماً اسأل عن العنوان قبل تأكيد التوصيل").
ممنوع: أسماء زبائن، أرقام تلفونات، عناوين بيوت، أسعار طلبات محددة لشخص، أو أي معلومة خاصة.
إذا ما في اشي مفيد رجّع قوائم فاضية.
رجّع JSON بس بهالشكل بدون أي كلام زيادة:
{"faqs":[{"q":"...","a":"..."}],"examples":[{"customer":"...","reply":"..."}],"rules":["..."]}`;

function parseJsonObject(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try {
    return JSON.parse(t.slice(s, e + 1));
  } catch {
    return null;
  }
}
const scrub = (s) => String(s || '').replace(/\+?\d[\d\s-]{6,}\d/g, '[رقم]').trim();

/** نص المحادثات للموديل (بدون أرقام تلفونات) */
async function transcripts(conversationIds) {
  const out = [];
  for (const id of conversationIds) {
    const { rows } = await pool.query(
      `SELECT direction, sender, body, media_note, rating FROM wa_messages
        WHERE conversation_id = $1 AND direction IN ('in', 'out') AND (body <> '' OR media_note IS NOT NULL)
        ORDER BY id DESC LIMIT 60`,
      [id]
    );
    const lines = rows.reverse().map((m) => {
      const who = m.direction === 'in' ? 'الزبون' : m.sender === 'ai' ? `المساعد${m.rating === 1 ? ' (رد ممتاز 👍)' : m.rating === -1 ? ' (رد غلط 👎 — لا تتعلم منه)' : ''}` : m.sender === 'system' ? 'رسالة تلقائية' : 'الموظف';
      return `${who}: ${scrub(m.body || m.media_note).slice(0, 400)}`;
    });
    if (lines.length >= 2) out.push(`--- محادثة ---\n${lines.join('\n')}`);
  }
  return out;
}

/** المحادثات يلي فيها ردود موظفين (من الكاشير أو الموبايل) — الأحدث أول */
async function recentHumanConversations(limit) {
  const { rows } = await pool.query(
    `SELECT c.id FROM wa_conversations c
      WHERE c.name NOT LIKE '🛵%'
        AND EXISTS (SELECT 1 FROM wa_messages m WHERE m.conversation_id = c.id AND m.direction = 'out' AND m.sender IN ('staff', 'phone'))
      ORDER BY c.last_message_at DESC NULLS LAST LIMIT $1`,
    [limit]
  );
  return rows.map((r) => r.id);
}

function dedupe(sug, guide) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const haveQ = new Set((guide.faqs || []).map((f) => norm(f.q)));
  const haveR = new Set((guide.rules || []).map(norm));
  const haveE = new Set((guide.examples || []).map((e) => norm(e.customer)));
  return {
    faqs: (sug.faqs || []).filter((f) => f?.q && f?.a && !haveQ.has(norm(f.q))).map((f) => ({ q: scrub(f.q).slice(0, 300), a: scrub(f.a).slice(0, 1000) })).slice(0, 40),
    examples: (sug.examples || []).filter((e) => e?.customer && e?.reply && !haveE.has(norm(e.customer))).map((e) => ({ customer: scrub(e.customer).slice(0, 500), reply: scrub(e.reply).slice(0, 1000) })).slice(0, 30),
    rules: (sug.rules || []).filter((r) => typeof r === 'string' && r.trim() && !haveR.has(norm(r))).map((r) => scrub(r).slice(0, 500)).slice(0, 20),
  };
}

/** conversationIds: محادثة وحدة (من الصندوق) — أو فاضي = آخر N محادثة فيها ردود موظفين */
async function suggest({ conversationIds, limit = 20 } = {}) {
  const ids = conversationIds?.length ? conversationIds.slice(0, 30) : await recentHumanConversations(Math.min(Math.max(Number(limit) || 20, 1), 40));
  const texts = await transcripts(ids);
  if (!texts.length) return { faqs: [], examples: [], rules: [], conversations: 0 };
  const { p, m } = await pickProvider();
  // دفعات حتى ما يطول النص على الموديل
  const merged = { faqs: [], examples: [], rules: [] };
  for (let i = 0; i < texts.length; i += 8) {
    const r = await ai.runAgent({ provider: p, model: m, kind: 'analysis', maxTokens: 3000, system: SYSTEM, history: [{ role: 'user', text: texts.slice(i, i + 8).join('\n\n') }] });
    const o = parseJsonObject(r.text) || {};
    merged.faqs.push(...(o.faqs || []));
    merged.examples.push(...(o.examples || []));
    merged.rules.push(...(o.rules || []));
  }
  const guide = (await store.getGuide()).content;
  return { ...dedupe(merged, guide), conversations: texts.length };
}

/** بيضيف يلي اختاره الموظف للدليل (نسخة جديدة — القديمة بتضل بالسجل) */
async function apply({ faqs = [], examples = [], rules = [] }, by) {
  const guide = await store.getGuide();
  const c = { ...guide.content };
  c.faqs = [...(c.faqs || []), ...faqs];
  c.examples = [...(c.examples || []), ...examples];
  c.rules = [...(c.rules || []), ...rules];
  const n = faqs.length + examples.length + rules.length;
  return store.saveGuide(c, by, `تعلّم من محادثات قديمة (${n})`);
}

module.exports = { suggest, apply };
