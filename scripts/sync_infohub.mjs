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


  CHANNELS: [

    { id: 'biopharm_T',                       label: '生技快訊',   mode: 'biotech_multimodal', defaultTag: '#生技醫療', defaultIndustry: '生醫產業' },

    { id: 'worldnews',                        label: '總經地緣',   mode: 'macro_filtered',     defaultTag: '#總體經濟', defaultIndustry: '總體經濟與美台股' },

    { id: 'Technology_News_Updates',          label: '科技供應鏈', mode: 'macro_filtered',     defaultTag: '#科技產業', defaultIndustry: '科技硬體、AI 與衛星' },

    { id: 'Science_News_Facts_Updates_daily', label: '前沿科學',   mode: 'macro_filtered',     defaultTag: '#科學技術', defaultIndustry: '科技硬體、AI 與衛星' },

    { id: 'stockbot',                         label: '市場快訊',   mode: 'macro_filtered',     defaultTag: '#金融市場', defaultIndustry: '總體經濟與美台股' }

  ]

};


const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const TG_BOT_TOKEN   = process.env.TG_BOT_TOKEN;

const TG_CHAT_ID     = process.env.TG_CHAT_ID;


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

      console.log(`🔍 [${ch.label}] 分析貼文：${post.id} (附圖數：${post.images.length})`);

      const analysis = await analyzeWithGemini(post, ch);


      if (!analysis) {

        console.warn(`⚠️ 分析失敗，保留下次重試：${post.id}`);

        continue;

      }


      if (analysis.skip === true) {

        console.log(`⏭️ [${ch.label}] 略過非核心訊息：${post.id}`);

      } else {

        const finalTags = Array.isArray(analysis.hashtags) && analysis.hashtags.length > 0

          ? analysis.hashtags

          : [ch.defaultTag];


        // 1. 推送至 Telegram Channel（統一 🔺/🔻/🔹 格式 + 產業 Hashtag）

        if (TG_BOT_TOKEN && TG_CHAT_ID && analysis.telegram_html) {

          await sendUnifiedTelegramCard({

            categoryLabel: ch.label,

            sourceUrl: post.url,

            bodyHtml: analysis.telegram_html,

            hashtags: finalTags

          });

        }


        // 2. 寫入 daily_hub.json 對應日期

        const itemDate = toTaipeiDateStr(post.time);

        const dayBucket = getOrCreateDayBucket(dailyHub, itemDate);


        if (ch.mode === 'biotech_multimodal' && Array.isArray(analysis.hub_items)) {

          analysis.hub_items.forEach((it, idx) => {

            if (!it || (!it.title && !it.summary)) return;

            const entryId = `tg-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${idx}`;

            if (dayBucket.items.some((x) => x.id === entryId)) return;


            dayBucket.items.unshift({

              id: entryId,

              date: itemDate,

              industry: '生醫產業',

              bioType: CFG.ALLOWED_BIO_TYPES.includes(it.bioType) ? it.bioType : '公司動態',

              country: CFG.ALLOWED_COUNTRIES.includes(it.country) ? it.country : 'US',

              importance: Math.min(5, Math.max(1, Number(it.importance) || 4)),

              title: String(it.title || '').trim(),

              ticker: String(it.ticker || '—').trim() || '—',

              summary: String(it.summary || '').trim(),

              analysis: String(it.analysis || '').trim(),

              links: [{ label: 'TG @biopharm_T', url: post.url }]

            });

            addedItemsCount++;

          });

        } else if (Array.isArray(analysis.hub_briefs)) {

          analysis.hub_briefs.forEach((b, idx) => {

            if (!b || !b.text) return;

            const entryId = `tgb-${post.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-${idx}`;

            if (dayBucket.briefs.some((x) => x.id === entryId)) return;


            dayBucket.briefs.unshift({

              id: entryId,

              date: itemDate,

              industry: CFG.ALLOWED_INDUSTRIES.includes(b.industry) ? b.industry : ch.defaultIndustry,

              country: CFG.ALLOWED_COUNTRIES.includes(b.country) ? b.country : 'GL',

              ticker: String(b.ticker || '—').trim() || '—',

              text: String(b.text || '').trim(),

              source: `@${ch.id}`,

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

你是專精全球生技醫藥產業的投資分析師。請同時讀取以下 Telegram (@${ch.id}) 的「完整文字」與「所有附圖（表格、數據圖、FDA／催化劑清單截圖）」，嚴格以 JSON 格式回傳繁體中文結果。


【生技多模態與格式規範】

1. 完整擷取文字與附圖中的所有公司，不可遺漏（不查詢即時股價）。

2. **禁止使用 1. 2. 3. 數字編號**。每個公司或事件開頭一律以台灣市場慣例符號標示：

   - 🔺 正面利多（達標、獲准、授權、正面數據）

   - 🔻 負面利空（失敗、延遲、CRL、安全性疑慮）

   - 🔹 中性／重要進展觀察

3. 若貼文或單張圖片包含多家公司：

   - "telegram_html" 必須將**所有公司合併於同一則訊息**輸出（僅用 <b>、<i>、<code>，勿用 Markdown 星號）。

   - "hub_items" 則將**每家公司拆成獨立物件**放進陣列，供 Info Hub 表格呈現。

4. 網頁精簡與上色語法（僅用於 hub_items 的 summary 與 analysis）：

   - 篇幅精簡至約 80%，正向關鍵字用 [[+關鍵字]] 標示，負向關鍵字用 [[-關鍵字]] 標示（例如：[[+三期試驗達標]]、[[-安全性疑慮]]）。


【JSON 輸出結構】

{

  "skip": false,

  "telegram_html": "🔺 <b>公司名稱 (代號)</b>\n• 事件／藥物：...\n• 關鍵數據／時程：...",

  "hashtags": ["#生技醫療", "#新藥臨床"],

  "hub_items": [

    {

      "title": "公司名稱（簡明）",

      "ticker": "股票代號（如 VRTX 或 6446.TW，無則填 —）",

      "bioType": "公司動態 或 藥監機關 或 重大政策",

      "country": "US / TW / EU / CN / JP / GL 擇一",

      "importance": 4,

      "summary": "🔺 精簡事件與關鍵數據（含 [[+正向]] / [[-負向]] 標記）",

      "analysis": "精簡投資短評或催化劑影響（約 1~2 句，含 [[+正向]] / [[-負向]] 標記）"

    }

  ]

}


【貼文原始文字】

${post.text || '(此貼文無文字，請完全依據附圖內容解析)'}

`.trim()

    : `

你是資深投資研究分析師。請分析以下來自 Telegram (@${ch.id}) 的訊息，嚴格以 JSON 格式回傳繁體中文結果。


【嚴格篩選規則】

- 僅保留影響「總體經濟、能源／大宗商品、科技供應鏈、重大地緣政治、關鍵企業財報或重大併購」的新聞。

- 若為地方社會新聞、娛樂、瑣碎消息或廣告，直接回傳 {"skip": true}。


【統一格式規範】

1. **禁止使用 1. 2. 3. 數字編號**。開頭一律使用 🔺（正面利多）、🔻（負面利空）、🔹（中性觀察）。

2. "telegram_html" 僅用 <b>、<i>、<code>，勿用 Markdown 星號。

3. "hub_briefs" 供 Info Hub「⚡ 市場快訊」顯示，文字精簡扼要（1~2 句），正向關鍵字用 [[+關鍵字]]，負向關鍵字用 [[-關鍵字]]。


【JSON 輸出結構】

{

  "skip": false,

  "telegram_html": "🔺 <b>事件標題</b>\n• 核心重點：...",

  "hashtags": ["${ch.defaultTag}", "#其他標籤"],

  "hub_briefs": [

    {

      "industry": "從 ['生醫產業', '總體經濟與美台股', '科技硬體、AI 與衛星', '消費、零售與傳產'] 擇一",

      "country": "US / TW / EU / CN / JP / GL 擇一",

      "ticker": "相關股票代號（無則填 —）",

      "text": "🔺 一至兩句精簡快訊（含 [[+正向]] / [[-負向]] 標記）"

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


async function sendUnifiedTelegramCard(opts) {

  const linkPart = opts.sourceUrl ? ` <a href="${opts.sourceUrl}">原文</a>` : '';

  const header = `📌 <b>[${opts.categoryLabel || '產業快訊'}]</b>${linkPart}\n`;

  const tagLine = opts.hashtags?.length ? `\n\n${opts.hashtags.join(' ')}` : '';

  const fullHtml = `${header}${opts.bodyHtml}${tagLine}`;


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


