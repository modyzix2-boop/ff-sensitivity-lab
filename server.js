const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const API = process.env.AI_BASE || 'https://masaedi-web.onrender.com';
const KEY = (process.env.AI_KEY || '').trim();
const PORT = +process.env.PORT || 7860;
const HTML = fs.readFileSync(__dirname + '/index.html');

// ---------- rate limiting (protects the owner's free quota) ----------
const hits = new Map();
function limited(ip, kind, max, windowMs) {
  const k = kind + '|' + ip, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(k, arr); return true; }
  arr.push(now); hits.set(k, arr); return false;
}
let dayCount = 0, dayStamp = new Date().toDateString();
function dailyCap() {
  const d = new Date().toDateString();
  if (d !== dayStamp) { dayStamp = d; dayCount = 0; }
  return ++dayCount > 400;
}

// ---------- upstream helpers ----------
async function up(path, body, timeoutMs) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(API + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs || 60000),
      });
      const t = await r.text();
      if (r.status === 502 || r.status === 503 || r.status === 429) { await sleep(2500 * (attempt + 1)); continue; }
      if (!r.ok) throw new Error('upstream ' + r.status + ' ' + t.slice(0, 120));
      return JSON.parse(t);
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(1500);
    }
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function chat(messages, opts = {}) {
  const _t=Date.now();
  const j = await up('/v1/chat/completions', { model: 'auto', messages, temperature: opts.temperature ?? 0.3, max_tokens: opts.max_tokens || 2200 }, 45000);
  console.log('chat', Date.now()-_t, 'ms', j.model, JSON.stringify(j.usage||{}).slice(0,100));
  return { text: j.choices?.[0]?.message?.content || '', model: j.model || 'auto' };
}
async function search(q) {
  try {
    const j = await up('/v1/search', { query: q, max_results: 5 }, 40000);
    return (j.results || []).map(r => ({ title: r.title, url: r.url, content: String(r.content || '').replace(/\s+/g, ' ').slice(0, 1400) }));
  } catch (e) { return []; }
}
function domain(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }
function extractJSON(s) {
  s = s.replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('no json');
  return JSON.parse(s.slice(a, b + 1));
}
const clamp = (v, lo, hi) => { v = Math.round(Number(v)); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null; };

function fixDpi(o, native) {
  let rec = clamp(o?.recommended, 120, 800), note = String(o?.note || '');
  if (native && (!rec || rec < native * 0.85 || rec > native * 1.25)) {
    rec = native;
    note = 'الأفضل تسيب الـDPI على الافتراضي بتاع جهازك (' + native + '). تغييره من خيارات المطور (الأصغر عرض) ممكن يبوظ شكل الواجهة وفري فاير مفيهاش إعداد DPI جواها، فالتغيير اختياري وعلى مسؤوليتك.';
  } else if (!/اختياري|حذر|مسؤولية/.test(note)) note += ' (تغيير الـDPI اختياري ومن خيارات المطور، وممكن يبوظ شكل الواجهة.)';
  return { recommended: rec, note };
}
// ---------- jobs ----------
const jobs = new Map();
setInterval(() => { const n = Date.now(); for (const [k, j] of jobs) if (n - j.t0 > 30 * 60000) jobs.delete(k); }, 60000);
function stage(job, id, label, state, extra) {
  const ex = job.stages.find(s => s.id === id);
  if (ex) { ex.state = state; if (label) ex.label = label; if (extra) ex.extra = extra; }
  else job.stages.push({ id, label, state, extra });
}

async function runGenerate(job, d) {
  try {
    const name = d.name;
    const specs = `الجهاز: ${name}
الشاشة: ${d.screen || 'غير معروف'} | معدل التحديث: ${d.hz || 'غير معروف'}Hz
المعالج: ${d.chip || 'غير معروف'} | الرام: ${d.ram || 'غير معروف'}GB | كثافة الشاشة: ${d.dpi || 'غير معروف'}dpi
النوع: ${d.kind === 'tablet' ? 'تابلت' : 'موبايل'}`;
    stage(job, 'dev', 'تحليل مواصفات جهازك', 'done', specs.split('\n').slice(0, 3).join(' | '));
    stage(job, 'search', 'البحث في الإنترنت (يوتيوب، تيك توك، ريديت، ديسكورد، مواقع الحساسية)', 'run');
    const base = `${name} Free Fire sensitivity`;
    const queries = [
      `${base} settings headshot`,
      `${name} free fire best sensitivity DPI fire button size`,
      `${name} free fire sensitivity youtube`,
      `${name} free fire sensitivity tiktok`,
      `${name} free fire sensitivity reddit discord`,
      `حساسية فري فاير ${name}`,
      `free fire sensitivity ${d.kind === 'tablet' ? 'tablet' : (d.chip || 'phone')} ${d.ram ? d.ram + 'GB' : ''} ${d.hz || ''}Hz`,
    ];
    if (d.feedback) queries.push(`free fire sensitivity ${d.feedback}`);
    const res = await Promise.all(queries.map(search));
    const seen = new Set(), srcs = [];
    res.forEach(arr => arr.forEach(r => { if (!seen.has(r.url)) { seen.add(r.url); srcs.push(r); } }));
    job.sources = srcs.slice(0, 14).map(s => ({ title: s.title, url: s.url, domain: domain(s.url) }));
    const doms = [...new Set(job.sources.map(s => s.domain))];
    stage(job, 'search', `بحثت في ${queries.length} استعلام ولقيت ${srcs.length} مصدر من ${doms.length} موقع`, 'done', doms.slice(0, 8).join(' · '));
    if (!srcs.length) throw new Error('محرك البحث ماردّش دلوقتي. جرب تاني بعد شوية.');

    stage(job, 'read', 'قراءة المصادر واستخراج الأرقام اللي بتتكرر', 'run');
    let ctx = '';
    srcs.slice(0, 12).forEach((s, i) => { ctx += `[${i + 1}] ${s.title} (${domain(s.url)})\n${s.content}\n\n`; });
    ctx = ctx.slice(0, 11000);
    stage(job, 'read', 'قرأت المصادر', 'done');

    stage(job, 'think', 'الذكاء الاصطناعي بيقارن المصادر ويبني الحساسية على مواصفات جهازك', 'run');
    const sys = `أنت خبير حساسية Free Fire. هتبني إعدادات حساسية للجهاز ده اعتمادًا على نتايج البحث المرفقة ومواصفات الجهاز. ممنوع تخترع أرقام من غير أساس: لو المصادر بتذكر أرقام لنفس الجهاز أو جهاز قريب، استخدمها وخد المتوسط/المتكرر. لو مفيش، استنتج بمنطق من نوع الجهاز (حجم الشاشة، معدل التحديث، المعالج) وقول ده صراحة في confidence.
قواعد: مقياس الحساسية في اللعبة 0-200 (الإصدارات الجديدة). كل حساسية رقم صحيح من 0 لـ 200، والأرقام لازم تختلف من نوع لنوع (العام والريد دوت أعلى عادة، والسكوب 4x وAWM أقل). ممنوع تحط كل الأرقام نفس القيمة أو 200 للكل. لو المصادر بتستخدم مقياس 0-100 القديم حوله للمقياس الجديد وقول ده في confidence.reason. الشاشة الكبيرة (تابلت) غالبًا تحتاج حساسية أعلى شوية لأن المسافة اللي الصباع بيقطعها أطول بس مع تحكم أدق. الشاشة 90/120Hz بتتحمل حساسية أعلى. الجهاز الضعيف مع FPS قليل محتاج حساسية أقل شوية للدقة.
رجّع JSON فقط بدون أي كلام برا، بالشكل ده بالظبط:
{"summary":"جملة أو اتنين بالمصري عن منطق الحساسية دي","sensitivity":{"general":0,"red_dot":0,"scope_2x":0,"scope_4x":0,"awm":0,"free_look":0},"dpi":{"recommended":0,"note":"ملاحظة عن الـDPI وإنه اختياري وإزاي يتغير بأمان"},"fire_button":{"size_percent":0,"opacity_percent":0,"placement":"مكان وشكل زر الضرب"},"aim":{"zone":"head|neck|chest","explanation":"إزاي تظبط الايم: عالي شوية للراس، ولا في الصدر/البطن، وليه","drag_tips":["نصيحة سحب 1","نصيحة 2"]},"hud_tips":["نصيحة تظبيط الأزرار والـHUD"],"graphics_tips":["نصيحة الجرافيك/FPS لجهازك"],"confidence":{"level":"high|medium|low","reason":"ليه، وكام مصدر ذكر أرقام قريبة"},"sources_used":[1,2]}
dpi.recommended = كثافة الشاشة الأصلية للجهاز لو ما فيش سبب قوي لتغييرها. اكتب كل النصوص بالعامية المصرية المبسطة.`;
    const usr = `${specs}\n${d.feedback ? 'مشكلة المستخدم / طلبه: ' + d.feedback + '\n' : ''}${d.prev ? 'الحساسية السابقة: ' + JSON.stringify(d.prev) + '\n' : ''}\nنتايج البحث:\n${ctx}`;
    let out, model;
    for (let i = 0; i < 4; i++) {
      try {
        const c = await chat([{ role: 'system', content: sys }, { role: 'user', content: usr + (i ? '\nرجّع JSON صالح فقط.' : '') }], { max_tokens: 2600, temperature: 0.25 + i * 0.1 });
        out = extractJSON(c.text); model = c.model;
        if (out.sensitivity && out.sensitivity.general != null) break;
      } catch (e) { console.log('gen fail', i, e.message); out = null; }
    }
    if (!out) throw new Error('الذكاء الاصطناعي ماطلعش نتيجة مفهومة. جرب تاني.');
    stage(job, 'think', 'الذكاء الاصطناعي حلل وبنى الحساسية', 'done', 'النموذج اللي رد: ' + model);

    stage(job, 'verify', 'مراجعة الأرقام والتأكد إنها في الحدود الصحيحة', 'run');
    const s = out.sensitivity || {};
    const keys = ['general', 'red_dot', 'scope_2x', 'scope_4x', 'awm', 'free_look'];
    const clean = {};
    keys.forEach(k => clean[k] = clamp(s[k], 0, 200));
    if (keys.some(k => clean[k] == null)) throw new Error('الأرقام اللي رجعت ناقصة. جرب تاني.');
    if (new Set(keys.map(k => clean[k])).size < 3) throw new Error('الأرقام اللي رجعت مش منطقية (متشابهة). جرب تاني.');
    const fb = out.fire_button || {};
    const result = {
      summary: String(out.summary || ''),
      sensitivity: clean,
      dpi: fixDpi(out.dpi, d.dpi),
      fire_button: { size_percent: clamp(fb.size_percent, 30, 100), opacity_percent: clamp(fb.opacity_percent, 10, 100), placement: String(fb.placement || '') },
      aim: { zone: ['head', 'neck', 'chest'].includes(out.aim?.zone) ? out.aim.zone : 'head', explanation: String(out.aim?.explanation || ''), drag_tips: (out.aim?.drag_tips || []).slice(0, 5).map(String) },
      hud_tips: (out.hud_tips || []).slice(0, 5).map(String),
      graphics_tips: (out.graphics_tips || []).slice(0, 5).map(String),
      confidence: { level: out.confidence?.level === 'low' ? 'low' : 'medium', reason: String(out.confidence?.reason || '') },
      sources: (Array.isArray(out.sources_used) ? out.sources_used : []).map(i => srcs[i - 1]).filter(Boolean).map(x => ({ title: x.title, url: x.url, domain: domain(x.url) })),
      all_sources: job.sources,
      model, device: name, made_at: new Date().toISOString(),
    };
    stage(job, 'verify', 'راجعت الأرقام', 'done');
    job.result = result; job.status = 'done';
  } catch (e) {
    job.status = 'error'; job.error = e.message || 'حصل خطأ';
    job.stages.forEach(s => { if (s.state === 'run') s.state = 'fail'; });
  }
}

// ---------- http ----------
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 40000) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } }); }); }
const str = (v, n) => String(v ?? '').slice(0, n);

http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(HTML);
    }
    if (u.pathname === '/api/health') return json(res, 200, { ok: true, key: !!KEY });
    if (req.method === 'POST' && u.pathname === '/api/generate') {
      if (!KEY) return json(res, 503, { error: 'السيرفر مش متظبط' });
      if (limited(ip, 'gen', 8, 3600000) || dailyCap()) return json(res, 429, { error: 'وصلت للحد المسموح دلوقتي. جرب بعد شوية.' });
      const b = await body(req);
      const d = { name: str(b.name, 80), screen: str(b.screen, 60), hz: clamp(b.hz, 30, 240), chip: str(b.chip, 60), ram: clamp(b.ram, 1, 24), dpi: clamp(b.dpi, 100, 800), kind: b.kind === 'tablet' ? 'tablet' : 'phone', feedback: str(b.feedback, 400), prev: b.prev && typeof b.prev === 'object' ? b.prev : null };
      if (!d.name.trim()) return json(res, 400, { error: 'اختار جهازك الأول' });
      const id = crypto.randomBytes(8).toString('hex');
      const job = { id, t0: Date.now(), status: 'run', stages: [], sources: [] };
      jobs.set(id, job); runGenerate(job, d);
      return json(res, 200, { id });
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/job/')) {
      const j = jobs.get(u.pathname.split('/').pop());
      if (!j) return json(res, 404, { error: 'الطلب انتهى. ابدأ من جديد.' });
      return json(res, 200, { status: j.status, stages: j.stages, error: j.error, result: j.status === 'done' ? j.result : undefined, elapsed: Math.round((Date.now() - j.t0) / 1000) });
    }
    if (req.method === 'POST' && u.pathname === '/api/ask') {
      if (!KEY) return json(res, 503, { error: 'السيرفر مش متظبط' });
      if (limited(ip, 'ask', 30, 3600000) || dailyCap()) return json(res, 429, { error: 'وصلت للحد المسموح دلوقتي.' });
      const b = await body(req);
      const hist = (Array.isArray(b.history) ? b.history : []).slice(-6).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: str(m.content, 1500) }));
      const sys = `أنت مساعد Free Fire خبير بتتكلم بالمصري. المستخدم عنده الجهاز: ${str(b.device, 80)}. الحساسية الحالية اللي اتولدت له: ${JSON.stringify(b.result || {}).slice(0, 2500)}.
جاوب على مشكلته بدقة وبشكل عملي (مثلاً لو الايم بيعدي الراس، قوله يقلل رقم إيه كام نقطة وليه). ماتخترعش حقايق عن اللعبة. لو مش متأكد قول كده. لو محتاج حساسية جديدة كلها قوله يدوس زرار "ولّد حساسية جديدة".`;
      const c = await chat([{ role: 'system', content: sys }, ...hist, { role: 'user', content: str(b.question, 800) }], { max_tokens: 900, temperature: 0.4 });
      return json(res, 200, { answer: c.text.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), model: c.model });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { json(res, 500, { error: 'حصل خطأ، جرب تاني' }); }
}).listen(PORT, '0.0.0.0', () => console.log('up', PORT));
