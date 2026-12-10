import fs from 'node:fs';
import path from 'node:path';

const CFG = {
  GEMINI_MODEL: 'gemini-2.5-flash',
  FETCH_LIMIT: 5,
  RSS_FETCH_LIMIT: 8,
  TG_MAX_LEN: 3800,
  SOURCES_FILE: 'data/sources.json',
  DAILY_HUB_FILE: 'data/daily_hub.json',
  PROCESSED_FILE: 'data/processed_tg_ids.json',
  MAX_DAYS_KEPT: 60,
  MAX_PROCESSED_IDS: 800,

  ALLOWED_INDUSTRIES: ['生醫產業', '總體經濟與美台股', '科技硬體、AI 與衛星', '消費、零售與傳產'],
  ALLOWED_BIO_TYPES: ['公司動態', '藥監機關', '重大政策'],
  ALLOWED_COUNTRIES: ['TW', 'US', 'EU', 'CN', 'JP', 'GL'],

  // 預設 Telegram 公開頻道清單（當 data/sources.json 尚未建立時使用）
  DEFAULT_CHANNELS: [
    { id: 'biopharm_T',                       shortName: 'BioPharm',  label: '生技快訊',   mode: 'biotech_multimodal', defaultTag: '#生技醫療', defaultIndustry: '生醫產業',           enabled: true },
    { id: 'worldnews',                        shortName: 'WorldNews', label: '總經快訊',   mode: 'macro_filtered',     defaultTag: '#總體經濟', defaultIndustry: '總體經濟與美台股',   enabled: true },
    { id: 'Technology_News_Updates',          shortName: 'TechNews',  label: '科技供應鏈', mode: 'macro_filtered',     defaultTag: '#科技產業', defaultIndustry: '科技硬體、AI 與衛星', enabled: true },
    { id: 'Science_News_Facts_Updates_daily', shortName: 'SciNews',   label: '前沿科學',   mode: 'macro_filtered',     defaultTag: '#科學技術', defaultIndustry: '科技硬體、AI 與衛星', enabled: true },
    { id: 'stockbot',                         shortName: 'StockBot',  label: '市場快訊',   mode: 'macro_filtered',     defaultTag: '#金融市場', defaultIndustry: '總體經濟與美台股',   enabled: true },
    { id: 'venture_tg',                       shortName: 'Venture',   label: '創投快訊',   mode: 'macro_filtered',     defaultTag: '#創投募資', defaultIndustry: '科技硬體、AI 與衛星', enabled: true },
    { id: 'startupsi',                        shortName: 'Startups',  label: '新創快訊',   mode: 'macro_filtered',     defaultTag: '#新創動態', defaultIndustry: '科技硬體、AI 與衛星', enabled: true }
  ],

  // 預設追蹤網站 RSS 清單（當 data/sources.json 尚未建立時使用）
  DEFAULT_RSS_FEEDS: [
    { id: 'technews_tw', shortName: '科技新報', label: '科技新報', url: 'https://technews.tw/feed/', mode: 'macro_filtered', defaultTag: '#科技產業', defaultIndustry: '科技硬體、AI 與衛星', enabled: true }
  ]
};

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TG_BOT_TOKEN   = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID     = process.env.TG_CHAT_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toTaipeiDateStr(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return new Date(valid.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function readJsonArray(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * 自動淨化 daily_hub.json：
 * 1. 剔除非標準 YYYY-MM-DD 格式的毀損日期區塊
 * 2. 剔除 AI 失敗時傾倒的未翻譯英文 FDA 官方公告雜訊
 */
function cleanDailyHub(daysArray) {
  let removedBuckets = 0;
  let removedRawFda = 0;
  const cleaned = [];

  for (const bucket of daysArray) {
    if (!bucket || !/^\d{4}-\d{2}-\d{2}$/.test(String(bucket.date || '').trim())) {
      removedBuckets++;
      continue;
    }

    const origItems = Array.isArray(bucket.items) ? bucket.items : [];
    const filteredItems = origItems.filter((it) => {
      if (!it) return false;
      const isRawFallbackFda =
        String(it.id || '').startsWith('upd-reg-') &&
        String(it.analysis || '').trim() === 'FDA 官方最新公告。';
      if (isRawFallbackFda) {
        removedRawFda++;
        return false;
      }
      return true;
    });

    const filteredBriefs = Array.isArray(bucket.briefs) ? bucket.briefs : [];
    if (filteredItems.length === 0 && filteredBriefs.length === 0) continue;

    cleaned.push({
      ...bucket,
      items: filteredItems,
      briefs: filteredBriefs
    });
  }

  return {
    cleaned,
    changed: removedBuckets > 0 || removedRawFda > 0,
    removedBuckets,
    removedRawFda
  };
}

/**
 * 優先讀取網頁管理介面儲存的 data/sources.json；若不存在則回退使用預設清單
 */
function loadActiveSources() {
  let channels = CFG.DEFAULT_CHANNELS;
  let rssFeeds = CFG.DEFAULT_RSS_FEEDS;

  try {
    if (fs.existsSync(CFG.SOURCES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CFG.SOURCES_FILE, 'utf8'));
      if (Array.isArray(parsed.channels)) channels = parsed.channels;
      if (Array.isArray(parsed.rssFeeds)) rssFeeds = parsed.rssFeeds;
      console.log(`📋 已載入自訂來源設定檔 ${CFG.SOURCES_FILE}`);
    } else {
      console.log(`ℹ️ 尚未建立 ${CFG.SOURCES_FILE}，使用內建預設來源清單`);
    }
  } catch (e) {
    console.warn(`⚠️ 讀取 ${CFG.SOURCES_FILE} 異常，改用內建預設清單：${e.message}`);
  }

  const activeChannels = channels
    .filter((c) => c && c.id && c.enabled !== false)
    .map((c) => ({
      id: String(c.id).replace(/^@+/, '').trim(),
      shortName: String(c.shortName || c.id).trim(),
      label: String(c.label || c.shortName || c.id).trim(),
      mode: c.mode === 'biotech_multimodal' ? 'biotech_multimodal' : 'macro_filtered',
      defaultTag: String(c.defaultTag || '#市場快訊').trim(),
      defaultIndustry: CFG.ALLOWED_INDUSTRIES.includes(c.defaultIndustry) ? c.defaultIndustry : '總體經濟與美台股'
    }));

  const activeRssFeeds = rssFeeds
    .filter((r) => r && r.url && r.enabled !== false)
    .map((r) => ({
      id: String(r.id || r.shortName || 'rss').trim(),
      shortName: String(r.shortName || r.id || '網站').trim(),
      label: String(r.label || r.shortName || '網站').trim(),
      url: String(r.url).trim(),
      mode: r.mode === 'biotech_multimodal' ? 'biotech_multimodal' : 'macro_filtered',
      defaultTag: String(r.defaultTag || '#科技產業').trim(),
      defaultIndustry: CFG.ALLOWED_INDUSTRIES.includes(r.defaultIndustry) ? r.defaultIndustry : '科技硬體、AI 與衛星'
    }));

  console.log(`✅ 啟用來源：Telegram 頻道 ${activeChannels.length} 個、追蹤網站 RSS ${activeRssFeeds.length} 個`);
  return { activeChannels, activeRssFeeds };
}

function getOrCreateDayBucket(daysArray, dateStr) {
  let bucket = daysArray.find((d) => d && (d.date === dateStr || d.id === dateStr));
  if (!bucket) {
    bucket = { date: dateStr, items: [], briefs: [] };
    daysArray.push(bucket);
  }
  if (!Array.isArray(bucket.items)) bucket.items = [];
  if (!Array.isArray(bucket.briefs)) bucket.briefs = [];
  return bucket;
}

function sanitizeHashtags(rawTags, fallbackTag) {
  const list = Array.isArray(rawTags) ? rawTags : [];
  const seen = new Set();
  const result = [];

  for (const item of list) {
    const tokens = String(item || '').split(/[、,，\/\\\s]+/);
    for (const tok of tokens) {
      const clean = tok
        .replace(/^#+/, '')
        .replace(/[^A-Za-z0-9_\u4e00-\u9fff]/g, '')
        .trim();
      if (!clean || clean.length < 2) continue;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(`#${clean}`);
      }
    }
  }

  if (result.length === 0 && fallbackTag) {
    const fb = String(fallbackTag).replace(/^#+/, '').replace(/[^A-Za-z0-9_\u4e00-\u9fff]/g, '');
    if (fb) result.push(`#${fb}`);
  }
  return result.slice(0, 6);
}

function enforceSingleHighlight(summaryText, analysisText = '') {
  let used = false;
  const replacer = (match, inner) => {
    if (!used) {
      used = true;
      return match;
    }
    return inner;
  };
  const regex = /\[\[[+-−]([^\]]+)\]\]/g;
  const cleanSummary = String(summaryText || '').replace(regex, replacer).trim();
  const cleanAnalysis = String(analysisText || '').replace(regex, replacer).trim();
  return { summary: cleanSummary, analysis: cleanAnalysis };
}

async function processSourcePosts(source, posts, dailyHub, processedIds, processedSet) {
  let addedItems = 0;
  let addedBriefs = 0;
  let processedUpdated = false;

  const newPosts = posts.filter((p) => !processedSet.has(p.id));
  if (newPosts.length === 0) return { addedItems, addedBriefs, processedUpdated };

  for (const post of newPosts) {
    console.log(`🔍 [${source.shortName}] 分析：${post.id} (附圖數：${post.images.length})`);
    const analysis = await analyzeWithGemini(post, source);

    if (!analysis) {
      console.warn(`⚠️ 分析失敗，保留下次重試：${post.id}`);
      continue;
    }

    if (analysis.skip === true) {
      console.log(`⏭️ [${source.shortName}] 略過非核心／純股價漲跌訊息：${post.id}`);
    } else {
      const finalTags = sanitizeHashtags(analysis.hashtags, source.defaultTag);
      const tgBody = String(analysis.telegram_summary || '').trim();

      // 1. 極簡推播至 Telegram Channel
      if (TG_BOT_TOKEN && TG_CHAT_ID && tgBody) {
        await sendMinimalTelegramCard({
          sourceUrl: post.url,
          bodyText: tgBody,
          hashtags: finalTags
        });
      }

      // 2. 寫入 daily_hub.json 對應日期
      const itemDate = toTaipeiDateStr(post.time);
      const dayBucket = getOrCreateDayBucket(dailyHub, itemDate);

      if (source.mode === 'biotech_multimodal' && Array.isArray(analysis.hub_items)) {
        analysis.hub_items.forEach((it, idx) => {
          if (!it || (!it.title && !it.summary)) return;
          const entryId = `tg-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${idx}`;
          if (dayBucket.items.some((x) => x.id === entryId)) return;

          const hl = enforceSingleHighlight(it.summary, it.analysis);
          dayBucket.items.unshift({
            id: entryId,
            date: itemDate,
            industry: '生醫產業',
            bioType: CFG.ALLOWED_BIO_TYPES.includes(it.bioType) ? it.bioType : '公司動態',
            country: CFG.ALLOWED_COUNTRIES.includes(it.country) ? it.country : 'US',
            importance: Math.min(5, Math.max(1, Number(it.importance) || 4)),
            title: String(it.title || '').trim(),
            ticker: String(it.ticker || '—').trim() || '—',
            summary: hl.summary,
            analysis: hl.analysis,
            links: [{ label: source.shortName, url: post.url }]
          });
          addedItems++;
        });
      } else if (Array.isArray(analysis.hub_briefs)) {
        analysis.hub_briefs.forEach((b, idx) => {
          if (!b || !b.text) return;
          const entryId = `br-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40)}-${idx}`;
          if (dayBucket.briefs.some((x) => x.id === entryId)) return;

          const hl = enforceSingleHighlight(b.text);
          dayBucket.briefs.unshift({
            id: entryId,
            date: itemDate,
            industry: CFG.ALLOWED_INDUSTRIES.includes(b.industry) ? b.industry : source.defaultIndustry,
            country: CFG.ALLOWED_COUNTRIES.includes(b.country) ? b.country : 'GL',
            ticker: String(b.ticker || '—').trim() || '—',
            text: hl.summary,
            source: source.shortName,
            url: post.url
          });
          addedBriefs++;
        });
      }
    }

    processedIds.push(post.id);
    processedSet.add(post.id);
    processedUpdated = true;
    await sleep(1500);
  }

  return { addedItems, addedBriefs, processedUpdated };
}

async function main() {
  if (!GEMINI_API_KEY) {
    console.error('❌ 缺少環境變數 GEMINI_API_KEY');
    process.exit(1);
  }

  const { activeChannels, activeRssFeeds } = loadActiveSources();
  const rawHub = readJsonArray(CFG.DAILY_HUB_FILE);
  const cleanRes = cleanDailyHub(rawHub);
  const dailyHub = cleanRes.cleaned;

  if (cleanRes.changed) {
    console.log(`🧹 自動清理髒資料：移除毀損日期區塊 ${cleanRes.removedBuckets} 個、未翻譯英文 FDA 雜訊 ${cleanRes.removedRawFda} 筆`);
  }

  const processedIds = readJsonArray(CFG.PROCESSED_FILE);
  const processedSet = new Set(processedIds);

  let totalAddedItems = 0;
  let totalAddedBriefs = 0;
  let anyProcessedUpdated = false;

  // 1. 抓取 Telegram 頻道
  for (const ch of activeChannels) {
    const includeImages = ch.mode === 'biotech_multimodal';
    const posts = await fetchTelegramChannelPosts(ch.id, CFG.FETCH_LIMIT, includeImages);
    const res = await processSourcePosts(ch, posts, dailyHub, processedIds, processedSet);
    totalAddedItems += res.addedItems;
    totalAddedBriefs += res.addedBriefs;
    if (res.processedUpdated) anyProcessedUpdated = true;
    await sleep(1000);
  }

  // 2. 抓取追蹤網站 RSS
  for (const feed of activeRssFeeds) {
    const posts = await fetchRssFeedPosts(feed, CFG.RSS_FETCH_LIMIT);
    const res = await processSourcePosts(feed, posts, dailyHub, processedIds, processedSet);
    totalAddedItems += res.addedItems;
    totalAddedBriefs += res.addedBriefs;
    if (res.processedUpdated) anyProcessedUpdated = true;
    await sleep(1000);
  }

  if (totalAddedItems > 0 || totalAddedBriefs > 0 || cleanRes.changed) {
    dailyHub.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    writeJsonFile(CFG.DAILY_HUB_FILE, dailyHub.slice(0, CFG.MAX_DAYS_KEPT));
    console.log(`🚀 已同步更新 ${CFG.DAILY_HUB_FILE}：新增深度研報 ${totalAddedItems} 則、市場快訊 ${totalAddedBriefs} 則。`);
  } else {
    console.log('✅ 無新增需寫入網頁的資料。');
  }

  if (anyProcessedUpdated) {
    writeJsonFile(CFG.PROCESSED_FILE, processedIds.slice(-CFG.MAX_PROCESSED_IDS));
  }
}

async function analyzeWithGemini(post, source) {
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${CFG.GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const isBiotech = source.mode === 'biotech_multimodal';

  const prompt = isBiotech
    ? `
你是專精全球生技醫藥產業的投資分析師。請同時讀取以下來自 ${source.shortName} 的「完整文字」與「所有附圖」，嚴格以 JSON 格式回傳繁體中文結果。

【嚴格略過規則（務必優先判斷）】
1. **純股價漲跌表一律略過**：若貼文或附圖僅列出多家公司的「股價漲跌幅、收盤價、成交量或盤前盤後異動排行（如 Top Gainers / Losers）」，而**沒有明確說明漲跌的臨床、法規或基本面原因**，一律直接回傳 {"skip": true}，不要硬編分析。
2. 絕對不查詢即時股價；去除無意義贅字。

【Telegram 極簡摘要規範】
- "hashtags"：3~5 個純文字標籤（必含 #生技醫療），嚴禁包含「.」、「、」、「-」、「/」或空白（例如 #VRTX、#6446TW）。
- "telegram_summary"：將貼文與附圖中的各家公司合併於同一則推播，**禁止使用 1. 2. 3. 數字編號**，不加標題或分隔線。
  - 每家公司限 1 行（30 字內），總字數壓在 150 字內。
  - 開頭一律用正負向符號：🔺（正向利多）、🔻（負向利空）、🔹（中性觀察），關鍵數據用【】包覆。

【Info Hub 網頁資料規範（不同公司分開列式）】
- "hub_items"：將每家不同公司拆成獨立物件放進陣列，確保每家公司都有自己的名稱與股票代號：
  - "title"：該公司名稱。
  - "ticker"：該公司股票代號（無則填 —）。
  - "summary"：精簡至 150 字內（開頭用 🔺/🔻/🔹）。
  - "analysis"：短評精簡至 150 字內。
  - **關鍵字上色上限**：每家公司（summary 與 analysis 合計）**最多只標示 1 個**最關鍵詞彙，正向用 [[+關鍵字]]，負向用 [[-關鍵字]]。

【JSON 輸出結構】
{
  "skip": false,
  "hashtags": ["#生技醫療", "#新藥臨床", "#VRTX"],
  "telegram_summary": "🔺 Vertex (VRTX) 三期試驗【達標】，預計【2027Q1】遞交 NDA。\\n🔻 某生技二期【未達標】，後續開發受阻。",
  "hub_items": [
    {
      "title": "Vertex",
      "ticker": "VRTX",
      "bioType": "公司動態",
      "country": "US",
      "importance": 4,
      "summary": "🔺 三期試驗[[+主要終點達標]]，預計 2027Q1 遞交 NDA。",
      "analysis": "商業化能見度大幅提升，鞏固管線護城河。"
    }
  ]
}

【原始內容】
${post.text || '(此貼文無文字，請完全依據附圖內容解析)'}
`.trim()
    : `
你是資深投資研究分析師。請分析以下來自 ${source.shortName} 的訊息，嚴格以 JSON 格式回傳繁體中文結果。

【嚴格篩選規則】
- 僅保留影響「總體經濟、能源／大宗商品、科技供應鏈、生技醫療、關鍵企業財報或重大併購」的新聞。
- **取消地緣政治與雜訊**：凡屬戰爭、軍事衝突、外交政治爭議、純股價漲跌排行（無原因）、消費開箱、娛樂、地方社會新聞或廣告，一律直接回傳 {"skip": true}。
- 去除贅字，精簡直指核心影響。

【Telegram 極簡摘要規範】
- "hashtags"：3~5 個純文字標籤（必含 ${source.defaultTag}），嚴禁包含「.」、「、」、「-」、「/」或空白。
- "telegram_summary"：1~4 點（每點 30 字內，總字數 150 字內），**禁止使用 1. 2. 3. 數字編號**，不加標題或分隔線。
  - 開頭一律用 🔺（利多）、🔻（利空）、🔹（中性觀察），關鍵數據用【】包覆。

【Info Hub 網頁資料規範】
- "hub_briefs"：供網頁「⚡ 市場快訊」顯示，每則限 1~2 句（150 字內），每則**最多只標示 1 個**關鍵字：正向用 [[+關鍵字]]，負向用 [[-關鍵字]]。

【JSON 輸出結構】
{
  "skip": false,
  "hashtags": ["${source.defaultTag}", "#科技供應鏈"],
  "telegram_summary": "🔺 重點一，關鍵數據【...】。\\n🔹 重點二，影響【...】。",
  "hub_briefs": [
    {
      "industry": "從 ['生醫產業', '總體經濟與美台股', '科技硬體、AI 與衛星', '消費、零售與傳產'] 擇一",
      "country": "US / TW / EU / CN / JP / GL 擇一",
      "ticker": "相關股票代號（無則填 —）",
      "text": "🔺 一句精簡快訊（含至多 1 個 [[+正向]] 或 [[-負向]] 標記）"
    }
  ]
}

【原始內容】
${post.text || ''}
`.trim();

  const parts = [{ text: prompt }];

  if (isBiotech && post.images.length > 0) {
    for (const imgUrl of post.images) {
      const imgData = await fetchImageAsBase64(imgUrl);
      if (imgData) {
        parts.push({ inline_data: { mime_type: imgData.mimeType, data: imgData.base64 } });
      }
    }
  }

  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
      })
    });

    if (!res.ok) {
      console.error(`Gemini API 錯誤 (${res.status}): ${await res.text()}`);
      return null;
    }

    const json = await res.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    return rawText ? JSON.parse(rawText) : null;
  } catch (e) {
    console.error('Gemini 解析異常：', e.message);
    return null;
  }
}

async function sendMinimalTelegramCard(opts) {
  const tagLine = opts.hashtags?.length ? opts.hashtags.join(' ') : '';
  const linkPart = opts.sourceUrl ? ` <a href="${opts.sourceUrl}">原文</a>` : '';
  const header = `${tagLine}${linkPart}`;
  const fullHtml = `${header}\n\n${escapeHtml(opts.bodyText)}`.trim();

  const chunks = splitMessageSafely(fullHtml, CFG.TG_MAX_LEN);
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;

  for (let i = 0; i < chunks.length; i++) {
    const prefix = chunks.length > 1 ? `(${i + 1}/${chunks.length})\n` : '';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TG_CHAT_ID,
        text: prefix + chunks[i],
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    if (!res.ok) console.error(`⚠️ Telegram 推播失敗 (${res.status}): ${await res.text()}`);
    if (chunks.length > 1) await sleep(1000);
  }
}

async function fetchTelegramChannelPosts(channel, limit, includeImages) {
  try {
    const res = await fetch(`https://t.me/s/${channel}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!res.ok) return [];
    const html = await res.text();
    const blocks = html.split('tgme_widget_message_wrap');
    blocks.shift();

    const posts = [];
    for (const block of blocks) {
      const postMatch = block.match(/data-post="([^"]+)"/);
      if (!postMatch) continue;

      const timeMatch = block.match(/<time[^>]+datetime="([^"]+)"/);
      const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
      const cleanText = textMatch ? cleanTgHtml(textMatch[1]) : '';

      const images = [];
      if (includeImages) {
        const photoRegex = /class="tgme_widget_message_photo_wrap[^"]*"[^>]*style="[^"]*background-image:url\('([^']+)'\)/g;
        let imgMatch;
        while ((imgMatch = photoRegex.exec(block)) !== null) images.push(imgMatch[1]);
      }

      if (!cleanText && images.length === 0) continue;

      posts.push({
        id: postMatch[1],
        time: timeMatch ? timeMatch[1] : '',
        url: `https://t.me/${postMatch[1]}`,
        text: cleanText,
        images
      });
    }
    return posts.slice(-limit);
  } catch (e) {
    console.error(`抓取 @${channel} 異常：`, e.message);
    return [];
  }
}

async function fetchRssFeedPosts(feed, limit) {
  try {
    const res = await fetch(feed.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    if (!res.ok) {
      console.warn(`⚠️ 抓取 RSS (${feed.shortName}) 失敗：HTTP ${res.status}`);
      return [];
    }
    const xml = await res.text();
    const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];

    const posts = [];
    for (const block of itemMatches.slice(0, limit)) {
      const title = extractXmlTag(block, 'title');
      const link = extractXmlTag(block, 'link');
      const guid = extractXmlTag(block, 'guid') || link;
      const pubDate = extractXmlTag(block, 'pubDate');
      const desc = extractXmlTag(block, 'description');

      if (!title || !link) continue;

      const cleanDesc = cleanTgHtml(desc).slice(0, 1200);
      posts.push({
        id: `rss-${feed.id}-${guid}`,
        time: pubDate || '',
        url: link,
        text: `【標題】${title}\n【摘要】${cleanDesc}`,
        images: []
      });
    }
    return posts.reverse();
  } catch (e) {
    console.error(`抓取 RSS (${feed.shortName}) 異常：`, e.message);
    return [];
  }
}

function extractXmlTag(xmlBlock, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = xmlBlock.match(re);
  if (!m) return '';
  return m[1]
    .replace(/^<!\[CDATA\[/i, '')
    .replace(/\]\]>$/i, '')
    .trim();
}

async function fetchImageAsBase64(imageUrl) {
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return null;
    const mimeType = res.headers.get('content-type') || 'image/jpeg';
    const buffer = Buffer.from(await res.arrayBuffer());
    return { mimeType, base64: buffer.toString('base64') };
  } catch {
    return null;
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function splitMessageSafely(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const lines = text.split('\n');
  const chunks = [];
  let current = '';
  for (const line of lines) {
    if ((current + '\n' + line).length > maxLen) {
      if (current) chunks.push(current.trim());
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}

function cleanTgHtml(rawHtml) {
  return String(rawHtml || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#036;/g, '$')
    .replace(/&#8211;/g, '–').replace(/&#8212;/g, '—').replace(/&#8230;/g, '...')
    .trim();
}

main();