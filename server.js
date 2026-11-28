const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const API = process.env.AI_BASE || 'https://masaedi-web.onrender.com';
const KEY = (process.env.AI_KEY || '').trim();
const PORT = +process.env.PORT || 7860;
const HTML = fs.readFileSync(__dirname + '/index.html');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => { v = Math.round(Number(v)); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null; };
const str = (v, n) => String(v ?? '').slice(0, n);
const median = a => { a = a.filter(x => typeof x === 'number' && isFinite(x)).sort((x, y) => x - y); if (!a.length) return null; const m = a.length >> 1; return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2); };
function domain(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }

// ---------- rate limit ----------
const hits = new Map();
function limited(ip, kind, max, windowMs) {
  const k = kind + '|' + ip, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(k, arr); return true; }
  arr.push(now); hits.set(k, arr); return false;
}
let dayCount = 0, dayStamp = new Date().toDateString();
function dailyCap() { const d = new Date().toDateString(); if (d !== dayStamp) { dayStamp = d; dayCount = 0; } return ++dayCount > 500; }

// ---------- upstream ----------
async function up(path, body, timeoutMs, tries = 4) {
  let lastErr;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs || 45000) });
      const t = await r.text();
      if ([401, 429, 500, 502, 503, 504].includes(r.status)) { lastErr = new Error('upstream ' + r.status); await sleep(1500 * (a + 1)); continue; }
      if (!r.ok) throw new Error('upstream ' + r.status);
      return JSON.parse(t);
    } catch (e) { lastErr = e; await sleep(1200 * (a + 1)); }
  }
  throw lastErr || new Error('upstream');
}
async function chat(messages, o = {}) {
  const j = await up('/v1/chat/completions', { model: 'auto', messages, temperature: o.temperature ?? 0.2, max_tokens: o.max_tokens || 1500 }, o.timeout || 45000, o.tries || 4);
  return { text: (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(), model: j.model || 'auto' };
}
function extractJSON(s) { const a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a < 0 || b < 0) throw new Error('nojson'); return JSON.parse(s.slice(a, b + 1)); }
async function jchat(messages, o) {
  for (let i = 0; i < 3; i++) { try { const c = await chat(messages, { ...o, temperature: (o?.temperature ?? 0.2) + i * 0.1 }); return { json: extractJSON(c.text), model: c.model }; } catch (e) { } }
  throw new Error('ai');
}
async function search(q) {
  try {
    const j = await up('/v1/search', { query: q, max_results: 8 }, 30000, 3);
    return (j.results || []).map(r => ({ title: String(r.title || ''), url: r.url, snippet: String(r.content || '').replace(/\s+/g, ' ').slice(0, 1500) }));
  } catch (e) { return []; }
}
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-A135F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
function htmlText(h) {
  h = h.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ');
  h = h.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return h.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length > 2).join('\n');
}
async function readJina(url) {
  try {
    const r = await fetch('https://r.jina.ai/' + url, { headers: { Accept: 'text/plain', 'X-Return-Format': 'text' }, signal: AbortSignal.timeout(16000) });
    if (!r.ok) return null;
    const t = (await r.text()).replace(/\s+\n/g, '\n');
    if (/(blocked by network security|Target URL returned error (401|403|404|429))/.test(t.slice(0, 600)) && t.length < 3000) return null;
    return t.length > 300 ? t.slice(0, 200000) : null;
  } catch (e) { return null; }
}
async function readPage(url) {
  const direct = await readDirect(url);
  return direct || await readJina(url);
}
async function readDirect(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en,ar;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(9000) });
    if (!r.ok) return null;
    const ct = r.headers.get('content-type') || '';
    if (!/html|text/.test(ct)) return null;
    const t = htmlText((await r.text()).slice(0, 600000));
    return t.length > 300 ? t : null;
  } catch (e) { return null; }
}
// find text windows around "sensitivity" keywords so long pages keep the useful part
function relevant(t, name) {
  const keys = /(sensi|حساسية|general|red ?dot|2x|4x|awm|scope|dpi|fire button|free look)/i;
  const lines = t.split('\n'); const out = []; let n = 0;
  for (let i = 0; i < lines.length && n < 7000; i++) if (keys.test(lines[i])) { const s = lines.slice(Math.max(0, i - 1), i + 2).join(' | '); out.push(s); n += s.length; i += 1; }
  return (out.join('\n') || t).slice(0, 7000);
}

// ---------- deterministic number extraction ----------
const LABELS = {
  general: '(?:general|جنرال|عام)',
  red_dot: '(?:red\\s*-?dot|ريد\\s*دوت|ريد)',
  scope_2x: '(?:2\\s*[x×]\\s*(?:scope)?|2x\\s*scope|سكوب\\s*2|2\\s*سكوب)',
  scope_4x: '(?:4\\s*[x×]\\s*(?:scope)?|4x\\s*scope|سكوب\\s*4|4\\s*سكوب)',
  awm: '(?:awm(?:\\s*scope)?|sniper(?:\\s*scope)?|سنايبر|اي\\s*دبليو\\s*ام)',
  free_look: '(?:free\\s*-?look|الرؤية\\s*الحرة|فري\\s*لوك)',
};
function regexExtract(text) {
  const t = text.replace(/[\u0660-\u0669]/g, c => String(c.charCodeAt(0) - 0x660));
  const vals = {};
  for (const k of FIELDS) {
    const re = new RegExp(LABELS[k] + '(?:\\s*(?:sensitivity|sens|scope))?\\s*(?:[:：=\\-–—]|is|to|at|=>|→|\\|)?\\s*(?:is|to|at)?\\s*(\\d{1,3})(?!\\d)(?!\\s*(?:x|×|hz|gb|mb|inch|in\\b|\\.))', 'gi');
    const found = []; let m;
    while ((m = re.exec(t))) { const v = +m[1]; if (v >= 1 && v <= 200) found.push(v); }
    if (found.length) vals[k] = found[0];
  }
  const dm = t.match(/\bdpi\b[^\d]{0,20}(\d{3,4})(?!\d)/i) || t.match(/(\d{3,4})\s*dpi/i);
  const fm = t.match(/(?:fire\s*button|زر\s*(?:الضرب|النار)|button\s*size)[^\d]{0,25}(\d{2,3})\s*%?/i);
  return { vals, dpi: dm ? +dm[1] : null, fb: fm ? +fm[1] : null, scaleHint: /0\s*(?:-|–|to|إلى)\s*200/i.test(t) ? 200 : null };
}
// ---------- jobs ----------
const jobs = new Map();
setInterval(() => { const n = Date.now(); for (const [k, j] of jobs) if (n - j.t0 > 30 * 60000) jobs.delete(k); }, 60000);
function stage(job, id, label, state, extra) {
  let s = job.stages.find(x => x.id === id);
  if (!s) { s = { id, label, state, t0: Date.now() }; job.stages.push(s); }
  s.state = state; if (label) s.label = label; if (extra !== undefined) s.extra = extra;
  if (state !== 'run') s.sec = Math.round((Date.now() - s.t0) / 100) / 10;
}
const FIELDS = ['general', 'red_dot', 'scope_2x', 'scope_4x', 'awm', 'free_look'];

function deviceTokens(name) {
  return name.toLowerCase().replace(/samsung|galaxy|xiaomi|redmi|realme|infinix|tecno|apple/g, ' ').split(/[\s\-_/]+/).filter(x => x.length >= 2);
}
async function runGenerate(job, d) {
  const T = Date.now();
  try {
    const name = d.name;
    stage(job, 'dev', 'تحليل مواصفات جهازك', 'done',
      `${name} · ${d.screen || '?'} · ${d.hz || '?'}Hz · ${d.chip || '?'} · ${d.ram || '?'}GB RAM${d.dpi ? ' · DPI الحالي ' + d.dpi : ''}`);
    // 1) searches
    stage(job, 'search', 'بحث حقيقي في جوجل ويوتيوب وتيك توك وريديت وفيسبوك وإنستا ومنتديات سامسونج', 'run');
    const nm = name;
    const queries = [
      `${nm} free fire sensitivity settings`,
      `${nm} free fire best sensitivity dpi fire button size`,
      `site:youtube.com "${nm}" free fire sensitivity`,
      `site:youtube.com/shorts "${nm}" best sensitivity settings`,
      `site:tiktok.com "${nm}" free fire sensitivity`,
      `site:tiktok.com/discover ${nm} free fire sensitivity`,
      `site:reddit.com ${nm} free fire sensitivity`,
      `site:facebook.com OR site:instagram.com ${nm} free fire sensitivity`,
      `حساسية فري فاير ${nm}`,
      `${nm} free fire sensitivity discord OR forum OR community`,
    ];
    if (d.feedback) queries.push(`free fire sensitivity ${d.feedback}`);
    const res = []; // limited concurrency 4
    for (let i = 0; i < queries.length; i += 4) res.push(...await Promise.all(queries.slice(i, i + 4).map(search)));
    const seen = new Set(), srcs = [];
    res.forEach(arr => arr.forEach(r => { const k = r.url.split('#')[0]; if (!seen.has(k)) { seen.add(k); srcs.push(r); } }));
    const byDom = {}; srcs.forEach(s => { const dm = domain(s.url); byDom[dm] = (byDom[dm] || 0) + 1; });
    const nDom = Object.keys(byDom).length;
    if (!srcs.length) throw new Error('محرك البحث مارجعش نتايج حتى بعد إعادة المحاولة. جرب تاني كمان شوية.');
    stage(job, 'search', `لقيت ${srcs.length} نتيجة من ${nDom} موقع`, 'done', Object.entries(byDom).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => k + ' ×' + v).join(' · '));

    // 2) read pages
    stage(job, 'read', 'قراءة الصفحات نفسها (مش العناوين بس)', 'run');
    const social = /(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com)/;
    const rank = s => (social.test(s.url) ? 1 : 0) + (/(freefire|ff|sensi|samsung)/i.test(s.url + s.title) ? -1 : 0);
    const cand = [...srcs].sort((a, b) => rank(a) - rank(b));
    const toRead = [...cand.filter(s => !social.test(s.url)).slice(0, 7), ...cand.filter(s => /(youtube\.com\/watch|tiktok\.com)/.test(s.url)).slice(0, 3)];
    const pages = await Promise.all(toRead.map(async s => ({ s, t: await readPage(s.url) })));
    const sources = [];
    pages.forEach(p => { if (p.t) sources.push({ title: p.s.title, url: p.s.url, domain: domain(p.s.url), how: social.test(p.s.url) ? 'socialpage' : 'page', text: (social.test(p.s.url) ? p.s.snippet + '\n' : '') + relevant(p.t, name) }); });
    const readOk = sources.length;
    cand.forEach(s => { if (sources.some(x => x.url === s.url)) return; if (sources.length >= 22) return; if (s.snippet.length > 60) sources.push({ title: s.title, url: s.url, domain: domain(s.url), how: social.test(s.url) ? 'social' : 'snippet', text: s.snippet }); });
    stage(job, 'read', `قريت ${readOk} صفحة كاملة، و${sources.length - readOk} مصدر تاني من مقتطفات البحث (الفيديوهات: بقرا الوصف والصفحة مش بسمع الصوت)`, 'done');

    // 3) extract numbers per source
    stage(job, 'extract', 'استخراج الأرقام اللي كل مصدر قالها', 'run');
    const data = [];
    const toks = deviceTokens(name);
    sources.forEach(sx => {
      const ex = regexExtract(sx.text);
      const n = Object.keys(ex.vals).length;
      if (n < 2 && !ex.dpi) return;
      const head = (sx.title + ' ' + sx.url).toLowerCase().replace(/[-_+/]/g, ' ');
      const exact = toks.length > 0 && toks.every(tk => head.includes(tk));
      const near = !exact && toks.some(tk => tk.length > 2 && head.includes(tk));
      const mx = Math.max(0, ...Object.values(ex.vals));
      const scale = mx > 100 || ex.scaleHint === 200 ? 200 : 100;
      data.push({ s: sx, vals: ex.vals, scale, dpi: ex.dpi > 100 && ex.dpi < 1200 ? ex.dpi : null, fb: ex.fb >= 20 && ex.fb <= 100 ? ex.fb : null, exact, near, device: exact ? name : null, notes: '' });
    });
    const exactD = data.filter(x => x.exact), nearD = data.filter(x => x.near && !x.exact);
    const pool = exactD.length >= 2 ? exactD : (exactD.length ? [...exactD, ...nearD] : (nearD.length ? nearD : data));
    const poolKind = exactD.length ? 'exact' : (nearD.length ? 'near' : (data.length ? 'other' : 'none'));
    if (!data.length) throw new Error('قريت المصادر بس ملقيتش فيها أرقام حساسية واضحة لجهازك. جرب جهاز تاني أو اضغط تاني كمان شوية.');
    stage(job, 'extract', `لقيت أرقام فعلية في ${data.length} مصدر (${exactD.length} منهم لنفس جهازك بالظبط)`, 'done');

    // anchors: normalise to 0-200 (old 0-100 values x2) and take medians
    const anchors = {}; const counts = {};
    FIELDS.forEach(k => { const v = pool.filter(x => x.vals[k] != null).map(x => x.scale === 100 ? x.vals[k] * 2 : x.vals[k]); counts[k] = v.length; anchors[k] = median(v); });
    const dpiMed = median(pool.map(x => x.dpi)); const fbMed = median(pool.map(x => x.fb));
    const sourced = Object.values(counts).some(c => c >= 1);

    // 4) synthesis
    stage(job, 'think', 'الذكاء الاصطناعي بيجمع الأرقام ويظبطها على مواصفات جهازك', 'run');
    const specs = `الجهاز: ${name} (${d.kind === 'tablet' ? 'تابلت' : 'موبايل'}) | الشاشة: ${d.screen || '?'} | التحديث: ${d.hz || '?'}Hz | المعالج: ${d.chip || '?'} | الرام: ${d.ram || '?'}GB | الـDPI الحالي للمستخدم: ${d.dpi || 'غير معروف'}`;
    const aTxt = FIELDS.map(k => `${k}: ${anchors[k] ?? 'لا يوجد'} (عدد المصادر ${counts[k]})`).join('\n');
    const sys = `أنت خبير حساسية Free Fire. اكتب الحساسية النهائية لجهاز المستخدم بالاعتماد على "الأرقام المستخرجة من المصادر" (ديه أرقام حقيقية اتقرت من الإنترنت، مقياس 0-200). قواعد صارمة:
- لو فيه رقم مصدري لحقل، خليه قريب منه (±15 كحد أقصى) وعدّله بس لو مواصفات الجهاز تبرر (مثلاً شاشة أكبر أو 90Hz). لو مفيش رقم لحقل، استنتج من الحقول التانية بنسب منطقية: general > red_dot > scope_2x > scope_4x > awm عادةً، وfree_look بيتحدد لوحده.
- DPI: لو فيه dpi مصدري استخدمه، ولو لأ رجّع null واكتب "مفيش مصدر قوي، سيبه على إعدادك الحالي". ممنوع تنزل عن DPI الحالي للمستخدم أكتر من 10%.
- ممنوع الجزم بقواعد زي "لو قللت الحساسية الايم هينزل للبطن". الحساسية بتأثر على السرعة، ومكان الايم بيتحدد بالسحب والتعود. قدّم النصايح كاختبارات: "جرب كذا لمدة كام ماتش وشوف".
- اكتب بالمصري، قصير ومفيد، ومن غير حشو.
رجّع JSON فقط:
{"summary":"سطرين عن منطق الأرقام","sensitivity":{"general":0,"red_dot":0,"scope_2x":0,"scope_4x":0,"awm":0,"free_look":0},"dpi":{"recommended":null,"note":""},"fire_button":{"size_percent":0,"opacity_percent":0,"placement":""},"aim":{"zone":"head","explanation":"","drag_tips":["",""]},"hud_tips":[""],"graphics_tips":[""],"confidence_reason":"إيه اللي اتبنى على مصادر وإيه اللي اتخمن"}`;
    const usr = `${specs}\nنوع المصادر: ${{exact:'أرقام لنفس الجهاز بالظبط',near:'أرقام لأجهزة قريبة (مش نفس الجهاز)',other:'أرقام لأجهزة تانية مش لجهازه'}[poolKind]}. ${poolKind !== 'exact' ? 'لازم تعدّل الأرقام على مواصفات الجهاز وتوضح في confidence_reason إن مفيش أرقام لنفس الجهاز.' : ''}\n${d.feedback ? 'مشكلة المستخدم: ' + d.feedback + '\n' : ''}${d.prev ? 'الحساسية الحالية عنده: ' + JSON.stringify(d.prev) + '\n' : ''}\nالأرقام المستخرجة (وسيط):\n${aTxt}\nDPI مصدري: ${dpiMed ?? 'لا يوجد'} | حجم زر الضرب مصدري: ${fbMed ?? 'لا يوجد'}\nأمثلة من المصادر:\n${pool.slice(0, 6).map(x => `- ${x.s.domain}: ${JSON.stringify(x.vals)} (${x.device || '?'}, مقياس ${x.scale}) ${x.notes}`).join('\n')}`;
    let out, model, aiFail = false;
    try { const r = await jchat([{ role: 'system', content: sys }, { role: 'user', content: usr }], { max_tokens: 1800, temperature: 0.2, timeout: 60000, tries: 3 }); out = r.json; model = r.model; }
    catch (e) { aiFail = true; out = { summary: 'الذكاء الاصطناعي ماردّش في المرحلة الأخيرة، فالأرقام دي هي وسيط الأرقام اللي لقيتها في المصادر من غير تعديل على جهازك.', sensitivity: {}, aim: {}, fire_button: {}, confidence_reason: 'أرقام المصادر بس، من غير تحليل.' }; model = 'غير متاح'; }
    stage(job, 'think', aiFail ? 'الذكاء ماردّش، استخدمت وسيط أرقام المصادر' : 'الذكاء الاصطناعي بنى الحساسية', 'done', 'النموذج: ' + model);

    // 5) validate
    stage(job, 'verify', 'مراجعة الأرقام ومقارنتها بالمصادر', 'run');
    const clean = {}; const adj = [];
    FIELDS.forEach(k => {
      let v = clamp(out.sensitivity?.[k], 1, 200);
      if (v == null) v = anchors[k] != null ? Math.round(anchors[k]) : null;
      if (anchors[k] != null && counts[k] >= 1 && v != null) { const lo = anchors[k] - 20, hi = anchors[k] + 20; if (v < lo || v > hi) { adj.push(k); v = Math.max(lo, Math.min(hi, v)); } }
      clean[k] = v;
    });
    if (FIELDS.some(k => clean[k] == null)) throw new Error('الأرقام ناقصة، جرب تاني.');
    if (new Set(FIELDS.map(k => clean[k])).size < 3) throw new Error('الأرقام اللي رجعت مش منطقية، جرب تاني.');
    let dpiRec = null, dpiNote = '';
    const dN = pool.filter(x => x.dpi).length;
    if (dpiMed && (!d.dpi || (dpiMed >= d.dpi * 0.9 && dpiMed <= d.dpi * 3))) { dpiRec = dpiMed; dpiNote = `المصادر (${dN}) ذكرت DPI حوالي ${dpiMed}.` + (d.dpi ? ` إعدادك الحالي ${d.dpi}.` : '') + ' تغيير الـDPI من خيارات المطور اختياري وبيغير حجم الواجهة كلها، فجربه وارجع لو معجبكش.'; }
    else if (dpiMed) { dpiNote = `المصادر ذكرت ${dpiMed} بس ده بعيد عن إعدادك الحالي (${d.dpi})، فمش هنوصي بيه. سيب الـDPI زي ما هو.`; dpiRec = null; }
    else dpiNote = 'مفيش مصدر موثوق لـDPI معين لجهازك. سيب الـDPI على إعدادك الحالي' + (d.dpi ? ` (${d.dpi})` : '') + '.';
    const fb = out.fire_button || {};
    const fbSize = clamp(fb.size_percent, 30, 100) || (fbMed ? clamp(fbMed, 30, 100) : 55);
    const conf = exactD.length >= 3 ? 'medium' : 'low';
    const result = {
      summary: str(out.summary, 500), sensitivity: clean, anchors, counts,
      dpi: { recommended: dpiRec, current: d.dpi || null, note: dpiNote, sourced: !!dpiMed },
      fire_button: { size_percent: fbSize, opacity_percent: clamp(fb.opacity_percent, 10, 100) || 60, placement: str(fb.placement, 300) },
      aim: { zone: ['head', 'neck', 'chest'].includes(out.aim?.zone) ? out.aim.zone : 'head', explanation: str(out.aim?.explanation, 500), drag_tips: (out.aim?.drag_tips || []).slice(0, 4).map(x => str(x, 250)).filter(Boolean) },
      hud_tips: (out.hud_tips || []).slice(0, 4).map(x => str(x, 250)).filter(Boolean),
      graphics_tips: (out.graphics_tips || []).slice(0, 4).map(x => str(x, 250)).filter(Boolean),
      confidence: { level: conf, pool: poolKind, reason: str(out.confidence_reason, 400), exact_sources: exactD.length, number_sources: data.length, adjusted: adj },
      sources_read: sources.map(s => ({ title: s.title, url: s.url, domain: s.domain, how: s.how, numbers: !!data.find(x => x.s.url === s.url) })),
      extracted: data.slice(0, 12).map(x => ({ domain: x.s.domain, url: x.s.url, device: x.device, scale: x.scale, vals: x.vals, exact: x.exact })),
      model, device: name, made_at: new Date().toISOString(), seconds: Math.round((Date.now() - T) / 1000),
    };
    stage(job, 'verify', adj.length ? 'راجعت الأرقام وصححت ' + adj.length + ' رقم ابتعد عن المصادر' : 'الأرقام متسقة مع المصادر', 'done');
    job.result = result; job.status = 'done';
  } catch (e) {
    job.status = 'error'; job.error = e.message || 'حصل خطأ';
    job.stages.forEach(s => { if (s.state === 'run') s.state = 'fail'; });
  }
}

// ---------- device spec lookup (any device) ----------
const specCache = new Map();
async function lookupSpec(name) {
  const k = name.toLowerCase().trim();
  if (specCache.has(k)) return specCache.get(k);
  const r = await Promise.all([search(`${name} specifications screen size resolution refresh rate chipset RAM`), search(`${name} gsmarena`)]);
  const ctx = r.flat().slice(0, 8).map((x, i) => `[${i + 1}] ${x.title} (${domain(x.url)})\n${x.snippet}`).join('\n\n').slice(0, 9000);
  if (!ctx) throw new Error('nosearch');
  const { json } = await jchat([{ role: 'system', content: 'استخرج مواصفات الجهاز من النص. JSON فقط: {"full_name":"الاسم الرسمي","kind":"phone أو tablet","screen_in":number,"res":"WxH بالبكسل مثل 2408x1080","hz":number,"chip":"المعالج","ram_gb":number (أشهر نسخة),"density_dpi":number أو null}. استخدم null لأي قيمة مش مكتوبة في النص. ممنوع التخمين.' }, { role: 'user', content: `الجهاز: ${name}\n${ctx}` }], { max_tokens: 400, temperature: 0 });
  const o = { name: str(json.full_name || name, 80), kind: json.kind === 'tablet' ? 'tablet' : 'phone', in: Number(json.screen_in) || null, res: str(json.res, 20) || null, hz: clamp(json.hz, 30, 240), chip: str(json.chip, 60) || null, ram: clamp(json.ram_gb, 1, 24), density: clamp(json.density_dpi, 100, 800) };
  specCache.set(k, o); return o;
}

// ---------- http ----------
function jsonRes(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > 40000) { req.destroy(); no(new Error('big')); } }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } }); }); }

http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(HTML); }
    if (u.pathname === '/api/health') return jsonRes(res, 200, { ok: true, key: !!KEY });
    if (req.method === 'POST' && u.pathname === '/api/spec') {
      if (limited(ip, 'spec', 20, 3600000) || dailyCap()) return jsonRes(res, 429, { error: 'وصلت للحد المسموح دلوقتي.' });
      const b = await body(req); const n = str(b.name, 80).trim();
      if (n.length < 3) return jsonRes(res, 400, { error: 'اكتب اسم الجهاز' });
      try { return jsonRes(res, 200, await lookupSpec(n)); } catch (e) { return jsonRes(res, 502, { error: 'ماقدرتش ألاقي مواصفات الجهاز ده. أدخلها يدوي.' }); }
    }
    if (req.method === 'POST' && u.pathname === '/api/generate') {
      if (limited(ip, 'gen', 10, 3600000) || dailyCap()) return jsonRes(res, 429, { error: 'وصلت للحد المسموح دلوقتي. جرب بعد شوية.' });
      const b = await body(req);
      const d = { name: str(b.name, 80).trim(), screen: str(b.screen, 60), hz: clamp(b.hz, 30, 240), chip: str(b.chip, 60), ram: clamp(b.ram, 1, 24), dpi: clamp(b.dpi, 100, 1200), kind: b.kind === 'tablet' ? 'tablet' : 'phone', feedback: str(b.feedback, 400), prev: b.prev && typeof b.prev === 'object' ? b.prev : null };
      if (!d.name) return jsonRes(res, 400, { error: 'اختار جهازك الأول' });
      const id = crypto.randomBytes(8).toString('hex');
      const job = { id, t0: Date.now(), status: 'run', stages: [] };
      jobs.set(id, job); runGenerate(job, d);
      return jsonRes(res, 200, { id });
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/job/')) {
      const j = jobs.get(u.pathname.split('/').pop());
      if (!j) return jsonRes(res, 404, { error: 'الطلب انتهى. ابدأ من جديد.' });
      return jsonRes(res, 200, { status: j.status, stages: j.stages.map(s => ({ id: s.id, label: s.label, state: s.state, extra: s.extra, sec: s.sec })), error: j.error, result: j.status === 'done' ? j.result : undefined, elapsed: Math.round((Date.now() - j.t0) / 1000) });
    }
    if (req.method === 'POST' && u.pathname === '/api/ask') {
      if (limited(ip, 'ask', 30, 3600000) || dailyCap()) return jsonRes(res, 429, { error: 'وصلت للحد المسموح دلوقتي.' });
      const b = await body(req);
      const hist = (Array.isArray(b.history) ? b.history : []).slice(-6).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: str(m.content, 1500) }));
      const sys = `أنت مساعد Free Fire بتتكلم مصري ومباشر. الجهاز: ${str(b.device, 80)}. الإعدادات الحالية عند المستخدم: ${JSON.stringify(b.result || {}).slice(0, 2500)}.
جاوب على مشكلته بشكل عملي: قوله يغير أنهي رقم وبكام (٥ إلى ١٥ نقطة مثلاً) ويجرب كام ماتش. ممنوع تقول قواعد مطلقة زي "لو قللت هتبقى في البطن" لأن النتيجة بتتغير من لاعب للتاني ومن سلاح لسلاح. لو مش متأكد قول كده. لو محتاج إعادة توليد كاملة قوله يدوس "ولّد حساسية جديدة".`;
      const c = await chat([{ role: 'system', content: sys }, ...hist, { role: 'user', content: str(b.question, 800) }], { max_tokens: 800, temperature: 0.4 });
      return jsonRes(res, 200, { answer: c.text, model: c.model });
    }
    jsonRes(res, 404, { error: 'not found' });
  } catch (e) { jsonRes(res, 500, { error: 'حصل خطأ، جرب تاني' }); }
}).listen(PORT, '0.0.0.0', () => console.log('up', PORT));
