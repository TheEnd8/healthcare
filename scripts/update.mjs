// 由 GitHub Actions 執行：官方藥監 RSS + Gemini(含 Google 搜尋) 整理生醫藥監、重大政策與追蹤個股進展
// 已整合新版 index.html 格式：移除 Yahoo 股價查詢、直接合併寫入 data/daily_hub.json
import fs from 'node:fs';
import path from 'node:path';

const KEY = process.env.GEMINI_KEY || process.env.GEMINI_API_KEY;
const DAYS = +(process.env.DAYS || 1);
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAXCALLS = +(process.env.AI_MAX_CALLS || 30);
const FALLBACK = process.env.GEMINI_FALLBACK ?? ''; // 備援模型（選用）
const DAILY_HUB_FILE = 'data/daily_hub.json';
const MAX_DAYS_KEPT = 60;

if (!KEY) {
  console.error('❌ 缺少 GEMINI_KEY 或 GEMINI_API_KEY');
  process.exit(1);
}

const rd = (f, d) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch { return d; }
};

const T = rd('tickers.json', []);
const dailyHub = rd(DAILY_HUB_FILE, []);
if (!Array.isArray(dailyHub)) {
  console.error('❌ data/daily_hub.json 格式異常，預期為陣列');
  process.exit(1);
}

const TZ = 'Asia/Taipei';
const ymdSlash = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ }).replace(/-/g, '/');
const toIsoDate = d => String(d || '').replace(/\//g, '-').slice(0, 10);
const today = ymdSlash(Date.now());
const from = ymdSlash(Date.now() - DAYS * 864e5);
const okd = d => /^\d{4}[\/-]\d{2}[\/-]\d{2}$/.test(d || '');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nImp = x => { const n = Math.round(+x); return n >= 1 && n <= 5 ? n : 3; };

// 確保每則訊息（summary + analysis）最多只有 1 個 [[+正向]] 或 [[-負向]] 紅綠粗體標記
function enforceSingleHighlight(summaryText, analysisText = '') {
  let used = false;
  const regex = /\[\[[+-−]([^\]]+)\]\]/g;
  const replacer = (match, inner) => {
    if (!used) { used = true; return match; }
    return inner;
  };
  return {
    summary: String(summaryText || '').replace(regex, replacer).trim(),
    analysis: String(analysisText || '').replace(regex, replacer).trim()
  };
}

function mapCountry(orgOrMarket, sym = '') {
  const s = String(orgOrMarket || '').toUpperCase();
  if (s === 'TFDA' || s === '臺' || s === '台' || /\.(TW|TWO)$/i.test(sym)) return 'TW';
  if (s === 'FDA' || s === '美') return 'US';
  if (s === 'EMA' || s === 'MHRA' || s === '歐') return 'EU';
  if (s === 'NMPA' || s === '中' || /\.(HK|SH|SZ)$/i.test(sym)) return 'CN';
  if (s === 'PMDA' || s === 'TGA' || s === '日' || s === '澳' || /\.(T|JP|AX|KS)$/i.test(sym)) return 'JP';
  return 'GL';
}

function getOrCreateDayBucket(daysArray, isoDate) {
  let bucket = daysArray.find(d => d && (d.date === isoDate || d.id === isoDate));
  if (!bucket) {
    bucket = { date: isoDate, items: [], briefs: [] };
    daysArray.push(bucket);
  }
  if (!Array.isArray(bucket.items)) bucket.items = [];
  if (!Array.isArray(bucket.briefs)) bucket.briefs = [];
  return bucket;
}

// ---------- Gemini（含 Google 搜尋與重試／備援機制）----------
let calls = 0;
function extract(t) {
  const i = t.search(/[\[{]/);
  if (i < 0) return null;
  let depth = 0, str = false, esc = false;
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    if (str) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') str = false;
      continue;
    }
    if (c === '"') str = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth === 0) return t.slice(i, j + 1);
    }
  }
  return null;
}

let quotaDead = false, fbBad = false;
async function gem(prompt, search = true) {
  if (quotaDead) return null;
  if (calls >= MAXCALLS) { console.error('已達 AI 呼叫上限', MAXCALLS); return null; }
  calls++;
  for (let i = 0; i < 3; i++) {
    const useFb = i >= 1 && FALLBACK && !fbBad;
    const model = useFb ? FALLBACK : MODEL;
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 },
        ...(search ? { tools: [{ google_search: {} }] } : {})
      })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const t = (j.candidates?.[0]?.content?.parts || [])
        .map(p => p.text || '')
        .join('')
        .replace(/```json|```/g, '')
        .trim();
      try { return JSON.parse(extract(t)); } catch { continue; }
    }
    const msg = JSON.stringify(j.error || {});
    if (r.status === 404 && useFb) {
      fbBad = true;
      console.error(`備援模型 ${FALLBACK} 不可用，改回主要模型：`, (j.error?.message || '').slice(0, 100));
      continue;
    }
    if (r.status === 429) {
      if (/PerDay|per day|daily/i.test(msg)) {
        quotaDead = true;
        console.error('Gemini 每日額度已用完，本次不再呼叫 AI');
        return null;
      }
      const m = msg.match(/"retryDelay":"(\d+)/);
      const wait = Math.min(90, (m ? +m[1] : 20 * (i + 1)) + 3);
      console.error(`Gemini 429（請求過於頻繁），${wait} 秒後重試`);
      await sleep(wait * 1000);
      continue;
    }
    if (r.status >= 500) {
      console.error('Gemini 暫時失敗 HTTP', r.status, `，${20 * (i + 1)} 秒後重試`);
      await sleep(20000 * (i + 1));
      continue;
    }
    console.error('Gemini 錯誤 HTTP', r.status, (j.error?.message || '').slice(0, 200));
    return null;
  }
  console.error('Gemini 連續失敗，這一批略過');
  return null;
}

async function pool(fns, n = 2) {
  const o = [];
  for (let i = 0; i < fns.length; i += n) {
    if (i) await sleep(8000);
    o.push(...await Promise.all(fns.slice(i, i + n).map(f => f())));
  }
  return o;
}

// ---------- 官方來源 RSS / Atom ----------
const FEEDS = [
  { n: 'FDA 新聞稿', org: 'FDA', u: 'https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml' },
  { n: 'FDA 藥品最新消息', org: 'FDA', u: 'https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/drugs/rss.xml' },
  { n: 'FDA 生物製劑', org: 'FDA', u: 'https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/biologics/rss.xml' },
  { n: 'EMA 人用藥品重點', org: 'EMA', u: 'https://www.ema.europa.eu/en/human-medicine-highlights-newsletter.xml' },
  { n: 'MHRA', org: 'MHRA', u: 'https://www.gov.uk/government/organisations/medicines-and-healthcare-products-regulatory-agency.atom' }
];
const tag = (s, t) => { const m = s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')); return m ? m[1] : ''; };
const clean = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/\s+/g, ' ').trim();

function parseFeed(x) {
  return (x.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || []).map(it => ({
    t: clean(tag(it, 'title')),
    l: (it.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || clean(tag(it, 'link')),
    d: Date.parse(clean(tag(it, 'pubDate') || tag(it, 'updated') || tag(it, 'published') || tag(it, 'dc:date'))) || 0
  }));
}

const srcs = [], offi = [];
for (const f of FEEDS) {
  try {
    const r = await fetch(f.u, { headers: { 'User-Agent': 'Mozilla/5.0 (report-bot)' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const l = parseFeed(await r.text()).filter(x => x.t && x.l && x.d && ymdSlash(x.d) >= from);
    srcs.push({ n: f.n, ok: 1, count: l.length });
    l.slice(0, 25).forEach(x => offi.push({ ...x, org: f.org, date: ymdSlash(x.d) }));
  } catch (e) {
    srcs.push({ n: f.n, ok: 0, err: String(e.message || e).slice(0, 60) });
  }
}
console.log('官方來源：', srcs.map(s => `${s.n}:${s.ok ? s.count : '失敗(' + s.err + ')'}`).join('；'));

// ---------- 從現有 daily_hub.json 建立近期去重清單（最近 150 筆生醫項目）----------
const existingBioItems = dailyHub
  .flatMap(d => (d.items || []).filter(it => it.industry === '生醫產業'))
  .slice(0, 150);

const recent = existingBioItems
  .map(it => `${it.title}:${String(it.summary || '').slice(0, 20)}`)
  .join('；') || '無';

const seenDeep = existingBioItems
  .filter(it => it.bioType === '重大政策')
  .slice(0, 40)
  .map(it => it.title)
  .join('；') || '無';

// ---------- 提示詞（對齊新版 Info Hub 極簡與紅綠關鍵字規範）----------
const base = `現在時間：${new Date().toLocaleString('zh-TW', { timeZone: TZ, hour12: false })}（台北）。報導區間：${from} ～ ${today}（含）。` +
  '規則：只收錄此區間內實際發生、且已用搜尋找到來源佐證的事件；日期一律 YYYY/MM/DD，無法確認者不得收錄；不可捏造；url 須為實際搜尋到的網址；不查詢即時股價。' +
  '涵蓋美國、歐洲、日本、中國、澳洲、臺灣及其他重要地區最新動態；板塊含生技醫藥、醫療科技(MedTech)、智慧醫療、醫療服務、醫藥通路。' +
  `以下事項已收錄，除非有實質新進展，否則不得重複：${recent}。只回傳純 JSON。`;

const STYLE = '格式要求：禁止 1. 2. 3. 編號；summary 開頭一律加正負向符號（🔺利多／🔻利空／🔹中性）；summary 與 analysis 各自精簡至 100 字內（絕不超過 150 字）；整筆（summary 與 analysis 合計）最多標示 1 個最關鍵詞彙，正向用 [[+關鍵字]]、負向用 [[-關鍵字]]。';
const FRESH = '重要：事件日期必須是事件本身發生或公告的日期，非網頁更新或彙整日；舊聞重報請勿收錄。每筆加 "fresh":true。';
const IMP = 'imp 為重要性 1–5 的整數（5=足以改變產業格局，3=一般，1=次要）。';

const EV = '只輸出區間內有「實質重大進展」的公司（略過純股價漲跌異動），沒有就不要輸出。回傳陣列，每筆 {"sym":"代號(須與提供者一致)","name":"公司名稱","market":"市場(美/臺/歐/中/日/澳)","date":"YYYY/MM/DD","summary":"🔺/🔻/🔹 精簡重大進展與數據","analysis":"精簡後續催化劑與影響評估","imp":3,"fresh":true,"url":""}。' + STYLE + IMP + FRESH;
const fmt = l => l.map(x => `${x.n}(${x.s})`).join('、');

// 追蹤旗標：ai=1 每次；ai=2 依市場收盤時段每日一次（美=0、亞洲=1、歐=2）；回補(DAYS>1)則全部執行
const h = new Date().getUTCHours(), slot = (h >= 20 || h < 3) ? 0 : h < 10 ? 1 : 2;
const SLOT = { 美: 0, 歐: 2, 日: 1, 中: 1, 臺: 1, 澳: 1 };
const ai = T.filter(t => t.ai && (t.ai === 1 || t.ai === true || DAYS > 1 || (SLOT[t.m] ?? 1) === slot));
const chunks = [];
for (let i = 0; i < ai.length; i += 10) chunks.push(ai.slice(i, i + 10));
console.log(`本次時段 ${slot}，AI 追蹤 ${ai.length} 檔，分 ${chunks.length} 批`);

const offList = offi.slice(0, 60).map((x, i) => `[${i}] ${x.org}｜${x.date}｜${x.t}`).join('\n') || '（官方來源本次無可用公告）';
const regPrompt = base + `\n任務：各國藥監機關動態。以下為官方來源近期公告（可信）：\n${offList}\n` +
  '請從中挑出與生技醫藥、醫療器材相關者（新核准、優先審查、政策、規定、審議、安全警訊等），以編號填入 ref；另請搜尋 NMPA、TFDA、PMDA、TGA 及 FDA/EMA 的重大事項（ref 填 null）。' +
  '回傳陣列，最多 20 筆，每筆 {"ref":編號或null,"org":"FDA|EMA|MHRA|NMPA|TFDA|PMDA|其他","name":"藥品/醫材/政策主題","company":"藥廠/單位","ticker":"股票代號(無則填—)","date":"YYYY/MM/DD","summary":"🔺/🔻/🔹 精簡核准/審查/警訊內容與適應症","analysis":"精簡商業與臨床價值評估","imp":3,"fresh":true,"url":""}。' + STYLE + IMP + FRESH;

const dFrom = ymdSlash(Date.now() - Math.max(DAYS, 14) * 864e5);
const deepPrompt = `現在時間：${new Date().toLocaleString('zh-TW', { timeZone: TZ, hour12: false })}（台北）。請搜尋 ${dFrom} ～ ${today} 全球生技醫療產業的「重大政策變化（法規、藥價、醫保、關稅）」與「產業重大事件／技術突破（大型併購、新機轉臨床突破）」。` +
  '規則：只收錄已搜尋到來源佐證的事實，不可捏造；日期一律 YYYY/MM/DD；略過戰爭與政治爭議。' +
  `已收錄標題（無實質新進展勿重複）：${seenDeep}。回傳陣列，最多 8 筆依重要性排序，每筆 {"title":"簡明標題","ticker":"相關上市公司代號以 / 分隔(無則填—)","country":"US|TW|EU|CN|JP|GL","date":"YYYY/MM/DD","summary":"🔺/🔻/🔹 精簡事實與背景","analysis":"精簡趨勢預測與產業影響","imp":4,"fresh":true,"url":"實際搜尋到的網址"}。` + STYLE + IMP + FRESH + '只回傳純 JSON。';

const [reg, deepNew, ...cos] = await pool([
  () => gem(regPrompt),
  () => gem(deepPrompt),
  ...chunks.map((c, i) => () => gem(
    base + `\n任務：${fmt(c)}。` + EV +
    (i === 0 ? '另可補充至多 5 家其他有重大進展的生醫公司（sym 用 Yahoo Finance 格式）。' : '')
  ))
]);

const aiFail = !reg && cos.every(x => !x) && !deepNew;
if (aiFail) console.error('⚠️ AI 全部失敗：本次僅收錄官方 RSS 公告');

// ---------- 正規化與連結／舊聞驗證 ----------
const isFresh = x => x && x.fresh !== false && x.fresh !== 'false';

const newReg = (reg || (aiFail ? offi.slice(0, 20).map((o, i) => ({
  ref: i, name: o.t, company: o.org, ticker: '—', summary: `🔹 ${o.t}`, analysis: `${o.org} 官方最新公告。`, imp: 3, fresh: true
})) : [])).filter(isFresh).map(x => {
  const o = Number.isInteger(x.ref) ? offi[x.ref] : null;
  return {
    ...x,
    ...(o ? { date: o.date, url: o.l, org: o.org, v: 1 } : {}),
    imp: nImp(x.imp),
    _kind: 'reg'
  };
}).filter(x => x.name && okd(x.date) && x.date >= from);

const newCo = cos.flatMap(x => x || [])
  .filter(e => e && e.sym && okd(e.date) && e.date >= from && e.date <= today && isFresh(e))
  .map(e => ({ ...e, imp: nImp(e.imp), _kind: 'co' }));

const newDeep = (deepNew || [])
  .filter(x => x && okd(x.date) && x.date >= dFrom && x.date <= today && x.title && isFresh(x))
  .map(x => ({ ...x, imp: nImp(x.imp), _kind: 'deep' }));

const toDateMs = d => { const t = Date.parse(String(d).replace(/\//g, '-')); return Number.isFinite(t) ? t : 0; };
async function readHead(r, max = 150000) {
  try {
    const reader = r.body.getReader();
    let txt = '', n = 0;
    const dec = new TextDecoder();
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      txt += dec.decode(value, { stream: true });
    }
    await reader.cancel();
    return txt;
  } catch { return ''; }
}
function pubTime(h) {
  const m = h.match(/"datePublished"\s*:\s*"([^"]+)"/) ||
    h.match(/property=["']article:published_time["'][^>]*content=["']([^"']+)/i) ||
    h.match(/content=["']([^"']+)["'][^>]*property=["']article:published_time["']/i) ||
    h.match(/<meta[^>]+name=["'](?:pubdate|publishdate|date)["'][^>]*content=["']([^"']+)/i) ||
    h.match(/<time[^>]+datetime=["']([^"']+)/i);
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? t : 0;
}

let dropOld = 0;
async function verify(e) {
  if (e.v === 1) return;
  if (!/^https?:\/\//.test(e.url || '')) { e.url = ''; e.v = -1; return; }
  try {
    const r = await fetch(e.url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404 || r.status === 410) { await r.body?.cancel(); e.url = ''; e.v = -1; return; }
    if (!r.ok) { await r.body?.cancel(); e.v = 0; return; }
    e.url = r.url || e.url;
    e.v = 1;
    if (/html/i.test(r.headers.get('content-type') || '')) {
      const pub = pubTime(await readHead(r));
      const ev = toDateMs(e.date);
      if (pub && ev && ev - pub > 45 * 864e5) { e._old = 1; dropOld++; }
    } else {
      await r.body?.cancel();
    }
  } catch { e.v = 0; }
}

const toCheck = [...newReg, ...newCo, ...newDeep].filter(e => e.v === undefined).slice(0, 80);
for (let i = 0; i < toCheck.length; i += 8) await Promise.all(toCheck.slice(i, i + 8).map(verify));
console.log('連結驗證：', toCheck.length, '筆，失效', toCheck.filter(e => e.v === -1 && !e.url).length, '，舊聞剔除', dropOld);

// ---------- 合併寫入 data/daily_hub.json ----------
let addedCount = 0;

function pushHubItem(isoDate, entry) {
  const bucket = getOrCreateDayBucket(dailyHub, isoDate);
  const dup = bucket.items.some(x =>
    x.id === entry.id ||
    (x.title === entry.title && String(x.summary || '').slice(0, 20) === String(entry.summary || '').slice(0, 20))
  );
  if (dup) return;
  bucket.items.unshift(entry);
  addedCount++;
}

for (const x of newReg.filter(i => !i._old)) {
  const isoDate = toIsoDate(x.date);
  const hl = enforceSingleHighlight(x.summary, x.analysis);
  const title = x.company && x.company !== x.org ? `${x.name}（${x.company}）` : x.name;
  pushHubItem(isoDate, {
    id: `upd-reg-${isoDate}-${String(x.name).slice(0, 24).replace(/\s+/g, '_')}`,
    date: isoDate,
    industry: '生醫產業',
    bioType: '藥監機關',
    country: mapCountry(x.org, x.ticker),
    importance: x.imp,
    title: String(title || '').trim(),
    ticker: String(x.ticker || '—').trim() || '—',
    summary: hl.summary,
    analysis: hl.analysis,
    links: x.url ? [{ label: x.org || '藥監來源', url: x.url }] : []
  });
}

for (const e of newCo.filter(i => !i._old)) {
  const isoDate = toIsoDate(e.date);
  const hl = enforceSingleHighlight(e.summary, e.analysis);
  pushHubItem(isoDate, {
    id: `upd-co-${isoDate}-${String(e.sym).replace(/[^A-Za-z0-9]/g, '')}`,
    date: isoDate,
    industry: '生醫產業',
    bioType: '公司動態',
    country: mapCountry(e.market, e.sym),
    importance: e.imp,
    title: String(e.name || e.sym).trim(),
    ticker: String(e.sym || '—').trim(),
    summary: hl.summary,
    analysis: hl.analysis,
    links: e.url ? [{ label: '來源', url: e.url }] : []
  });
}

for (const d of newDeep.filter(i => !i._old)) {
  const isoDate = toIsoDate(d.date);
  const hl = enforceSingleHighlight(d.summary, d.analysis);
  const validCountries = ['TW', 'US', 'EU', 'CN', 'JP', 'GL'];
  pushHubItem(isoDate, {
    id: `upd-deep-${isoDate}-${String(d.title).slice(0, 24).replace(/\s+/g, '_')}`,
    date: isoDate,
    industry: '生醫產業',
    bioType: '重大政策',
    country: validCountries.includes(d.country) ? d.country : 'GL',
    importance: d.imp,
    title: String(d.title || '').trim(),
    ticker: String(d.ticker || '—').trim() || '—',
    summary: hl.summary,
    analysis: hl.analysis,
    links: d.url ? [{ label: '來源', url: d.url }] : []
  });
}

if (addedCount > 0) {
  dailyHub.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  fs.mkdirSync(path.dirname(DAILY_HUB_FILE), { recursive: true });
  fs.writeFileSync(DAILY_HUB_FILE, JSON.stringify(dailyHub.slice(0, MAX_DAYS_KEPT), null, 2), 'utf8');
  console.log(`🚀 已同步更新 ${DAILY_HUB_FILE}：新增 ${addedCount} 筆生醫情報（AI 呼叫 ${calls} 次）`);
} else {
  console.log(`✅ 掃描完畢，無新增生醫情報（AI 呼叫 ${calls} 次）`);
}
