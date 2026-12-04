import fs from 'node:fs';
import path from 'node:path';

const CFG = {
  GEMINI_MODEL: 'gemini-2.5-flash',
  FETCH_LIMIT: 5,
  TG_MAX_LEN: 3800,
  DAILY_HUB_FILE: 'data/daily_hub.json',
  PROCESSED_FILE: 'data/processed_tg_ids.json',
  MAX_DAYS_KEPT: 60,
  MAX_PROCESSED_IDS: 600,

  ALLOWED_INDUSTRIES: ['生醫產業', '總體經濟與美台股', '科技硬體、AI 與衛星', '消費、零售與傳產'],
  ALLOWED_BIO_TYPES: ['公司動態', '藥監機關', '重大政策'],
  ALLOWED_COUNTRIES: ['TW', 'US', 'EU', 'CN', 'JP', 'GL'],

  // shortName 用於縮短網頁與連結顯示名稱，維持原連結可連
  CHANNELS: [
    { id: 'biopharm_T',                       shortName: 'BioPharm',  label: '生技快訊',   mode: 'biotech_multimodal', defaultTag: '#生技醫療', defaultIndustry: '生醫產業' },
    { id: 'worldnews',                        shortName: 'WorldNews', label: '總經快訊',   mode: 'macro_filtered',     defaultTag: '#總體經濟', defaultIndustry: '總體經濟與美台股' },
    { id: 'Technology_News_Updates',          shortName: 'TechNews',  label: '科技供應鏈', mode: 'macro_filtered',     defaultTag: '#科技產業', defaultIndustry: '科技硬體、AI 與衛星' },
    { id: 'Science_News_Facts_Updates_daily', shortName: 'SciNews',   label: '前沿科學',   mode: 'macro_filtered',     defaultTag: '#科學技術', defaultIndustry: '科技硬體、AI 與衛星' },
    { id: 'stockbot',                         shortName: 'StockBot',  label: '市場快訊',   mode: 'macro_filtered',     defaultTag: '#金融市場', defaultIndustry: '總體經濟與美台股' }
  ]
};

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TG_BOT_TOKEN   = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID     = process.env.TG_CHAT_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toTaipeiDateStr(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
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

/**
 * 程式級強制淨化 Hashtags：移除 '.'、'、'、','、'-'、'/'、空白等會導致 Telegram 標籤斷裂的字元
 */
function sanitizeHashtags(rawTags, fallbackTag) {
  const list = Array.isArray(rawTags) ? rawTags : [];
  const seen = new Set();
  const result = [];

  for (const item of list) {
    // 若單一標籤內含頓號、逗號、斜線或空白，先拆開處理
    const tokens = String(item || '').split(/[、,，\/\\\s]+/);
    for (const tok of tokens) {
      // 僅保留中文字、英文字母、數字與底線（移除 . - & 括號等）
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

/**
 * 確保每則網頁訊息最多只有 1 個 [[+...]] 或 [[-...]] 紅綠粗體標記
 */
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

async function main() {
  if (!GEMINI_API_KEY) {
    console.error('❌ 缺少環境變數 GEMINI_API_KEY');
    process.exit(1);
  }

  const dailyHub = readJsonArray(CFG.DAILY_HUB_FILE);
  const processedIds = readJsonArray(CFG.PROCESSED_FILE);
  const processedSet = new Set(processedIds);

  let addedItemsCount = 0;
  let addedBriefsCount = 0;
  let processedUpdated = false;

  for (const ch of CFG.CHANNELS) {
    const includeImages = ch.mode === 'biotech_multimodal';
    const posts = await fetchTelegramChannelPosts(ch.id, CFG.FETCH_LIMIT, includeImages);
    const newPosts = posts.filter((p) => !processedSet.has(p.id));

    if (newPosts.length === 0) continue;

    for (const post of newPosts) {
      console.log(`🔍 [${ch.shortName}] 分析貼文：${post.id} (附圖數：${post.images.length})`);
      const analysis = await analyzeWithGemini(post, ch);

      if (!analysis) {
        console.warn(`⚠️ 分析失敗，保留下次重試：${post.id}`);
        continue;
      }

      if (analysis.skip === true) {
        console.log(`⏭️ [${ch.shortName}] 略過非核心訊息：${post.id}`);
      } else {
        const finalTags = sanitizeHashtags(analysis.hashtags, ch.defaultTag);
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

        if (ch.mode === 'biotech_multimodal' && analysis.hub_item) {
          // 規則：單則貼文或單張圖涵蓋多家公司，網頁端統一並列於「同一列」，每家公司限縮在一行
          const it = analysis.hub_item;
          if (it.title || it.summary) {
            const entryId = `tg-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
            if (!dayBucket.items.some((x) => x.id === entryId)) {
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
                links: [{ label: ch.shortName, url: post.url }]
              });
              addedItemsCount++;
            }
          }
        } else if (Array.isArray(analysis.hub_briefs)) {
          analysis.hub_briefs.forEach((b, idx) => {
            if (!b || !b.text) return;
            const entryId = `tgb-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${idx}`;
            if (dayBucket.briefs.some((x) => x.id === entryId)) return;

            const hl = enforceSingleHighlight(b.text);
            dayBucket.briefs.unshift({
              id: entryId,
              date: itemDate,
              industry: CFG.ALLOWED_INDUSTRIES.includes(b.industry) ? b.industry : ch.defaultIndustry,
              country: CFG.ALLOWED_COUNTRIES.includes(b.country) ? b.country : 'GL',
              ticker: String(b.ticker || '—').trim() || '—',
              text: hl.summary,
              source: ch.shortName,
              url: post.url
            });
            addedBriefsCount++;
          });
        }
      }

      processedIds.push(post.id);
      processedSet.add(post.id);
      processedUpdated = true;
      await sleep(1500);
    }
    await sleep(1000);
  }

  if (addedItemsCount > 0 || addedBriefsCount > 0) {
    dailyHub.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    writeJsonFile(CFG.DAILY_HUB_FILE, dailyHub.slice(0, CFG.MAX_DAYS_KEPT));
    console.log(`🚀 已同步更新 ${CFG.DAILY_HUB_FILE}：新增深度研報 ${addedItemsCount} 則、市場快訊 ${addedBriefsCount} 則。`);
  } else {
    console.log('✅ 無新增需寫入網頁的資料。');
  }

  if (processedUpdated) {
    writeJsonFile(CFG.PROCESSED_FILE, processedIds.slice(-CFG.MAX_PROCESSED_IDS));
  }
}

async function analyzeWithGemini(post, ch) {
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${CFG.GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const isBiotech = ch.mode === 'biotech_multimodal';

  const prompt = isBiotech
    ? `
你是專精全球生技醫藥產業的投資分析師。請同時讀取以下 Telegram (@${ch.id}) 的「完整文字」與「所有附圖（表格、臨床數據圖、FDA／催化劑清單截圖）」，嚴格以 JSON 格式回傳繁體中文結果。

【嚴格規則】
1. 絕對不查詢即時股價，且略過無實質基本面／臨床／法規意義的純單日股價漲跌異動清單（若整則僅為無基本面原因的股價漲跌列表，回傳 {"skip": true}）。
2. 若單則貼文或單張圖片涵蓋多家公司，**Telegram 與網頁端均必須合併列在同一則／同一列**（不可拆成多列），且每家公司的摘要與分析文字各限縮在「單行」內（以 \\n 分行）。
3. 去除無意義與無助閱讀理解的贅字，精煉直指重點。

【Telegram 極簡摘要規範】
- "hashtags"：3~5 個純文字標籤（必含 #生技醫療），嚴禁包含「.」、「、」、「-」、「/」或空白（例如用 #VRTX、#6446TW）。
- "telegram_summary"：**禁止使用 1. 2. 3. 數字編號**，不加開頭標題、分隔線或 HTML/Markdown 語法。
  - 每家公司／每點限 1 行（每點 30 字內，總字數壓在 150 字內）。
  - 開頭一律用正負向符號：🔺（正向利多）、🔻（負向利空）、🔹（中性觀察）。
  - 關鍵數據或結論用中式括號【】包覆。

【Info Hub 網頁資料規範（單一物件 hub_item）】
- "hub_item"：整則貼文合併為「單一物件」：
  - "title"：主要公司名稱（若多家公司則以「 / 」並列或寫「生技催化劑彙整（X家）」）。
  - "ticker"：股票代號，多家公司以「 / 」分隔（如 VRTX / COGT，無則填 —）。
  - "summary"：摘要限 150 字內；多家公司時每家公司各佔 1 行（以 \\n 分隔，開頭用 🔺/🔻/🔹）。
  - "analysis"：短評限 150 字內；多家公司時每家公司各佔 1 行（以 \\n 分隔）。
  - **關鍵字上色上限**：整則訊息（summary 與 analysis 合計）**最多只標示 1 個**最關鍵詞彙，正向用 [[+關鍵字]]，負向用 [[-關鍵字]]。

【JSON 輸出結構】
{
  "skip": false,
  "hashtags": ["#生技醫療", "#新藥臨床", "#VRTX"],
  "telegram_summary": "🔺 Vertex (VRTX) 三期試驗【達標】，預計【2027Q1】遞交 NDA。\\n🔻 某生技二期【未達標】，後續開發受阻。",
  "hub_item": {
    "title": "Vertex / 某生技",
    "ticker": "VRTX / XXXX",
    "bioType": "公司動態 或 藥監機關 或 重大政策",
    "country": "US / TW / EU / CN / JP / GL 擇一",
    "importance": 4,
    "summary": "🔺 Vertex (VRTX)：三期試驗[[+主要終點達標]]，預計 2027Q1 遞交 NDA。\\n🔻 某生技 (XXXX)：二期試驗未達標，暫停後續收案。",
    "analysis": "Vertex 商業化能見度大幅提升，鞏固管線護城河。\\n某生技核心資產失利，短線估值面臨下修。"
  }
}

【貼文原始文字】
${post.text || '(此貼文無文字，請完全依據附圖內容解析)'}
`.trim()
    : `
你是資深投資研究分析師。請分析以下來自 Telegram (@${ch.id}) 的訊息，嚴格以 JSON 格式回傳繁體中文結果。

【嚴格篩選規則】
- 僅保留影響「總體經濟、能源／大宗商品、科技供應鏈、關鍵企業財報或重大併購」的新聞。
- **取消地緣政治**：凡屬戰爭、軍事衝突、外交政治爭議、地方社會新聞、娛樂或廣告，一律直接回傳 {"skip": true}。
- 去除贅字，精簡直指核心影響。

【Telegram 極簡摘要規範】
- "hashtags"：3~5 個純文字標籤（必含 ${ch.defaultTag}），嚴禁包含「.」、「、」、「-」、「/」或空白。
- "telegram_summary"：1~4 點（每點 30 字內，總字數 150 字內），**禁止使用 1. 2. 3. 數字編號**，不加開頭標題、分隔線或 HTML/Markdown 語法。
  - 開頭一律用 🔺（利多）、🔻（利空）、🔹（中性觀察），關鍵數據用【】包覆。

【Info Hub 網頁資料規範】
- "hub_briefs"：供網頁「⚡ 市場快訊」顯示，每則限 1~2 句（150 字內），每則**最多只標示 1 個**關鍵字：正向用 [[+關鍵字]]，負向用 [[-關鍵字]]。

【JSON 輸出結構】
{
  "skip": false,
  "hashtags": ["${ch.defaultTag}", "#科技供應鏈"],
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

【貼文原始文字】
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
  return rawHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#036;/g, '$')
    .trim();
}

main();
