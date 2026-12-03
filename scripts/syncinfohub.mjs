import fs from 'node:fs';
import path from 'node:path';

const CFG = {
  GEMINI_MODEL: 'gemini-2.5-flash',
  FETCH_LIMIT: 5,
  TG_MAX_LEN: 3800,
  FEED_FILE: 'data/infohub_feed.json',
  SKIPPED_FILE: 'data/skipped_ids.json',
  MAX_FEED_ITEMS: 250,
  MAX_SKIPPED_IDS: 500,

  CHANNELS: [
    { id: 'biopharm_T',                       label: '生技快訊',   mode: 'biotech_multimodal', defaultTag: '#生技醫療' },
    { id: 'worldnews',                        label: '總經地緣',   mode: 'macro_filtered',     defaultTag: '#總體經濟' },
    { id: 'Technology_News_Updates',          label: '科技供應鏈', mode: 'macro_filtered',     defaultTag: '#科技產業' },
    { id: 'Science_News_Facts_Updates_daily', label: '前沿科學',   mode: 'macro_filtered',     defaultTag: '#科學技術' },
    { id: 'stockbot',                         label: '市場快訊',   mode: 'macro_filtered',     defaultTag: '#金融市場' }
  ]
};

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TG_BOT_TOKEN   = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID     = process.env.TG_CHAT_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function main() {
  if (!GEMINI_API_KEY) {
    console.error('❌ 缺少環境變數 GEMINI_API_KEY');
    process.exit(1);
  }

  const existingFeed = readJsonArray(CFG.FEED_FILE);
  const skippedIds   = readJsonArray(CFG.SKIPPED_FILE);
  const processedSet = new Set([
    ...existingFeed.map((i) => i.id).filter(Boolean),
    ...skippedIds
  ]);

  const newHubItems = [];
  let skippedUpdated = false;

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
        skippedIds.push(post.id);
        skippedUpdated = true;
      } else {
        const finalTags = Array.isArray(analysis.hashtags) && analysis.hashtags.length > 0
          ? analysis.hashtags
          : [ch.defaultTag];

        if (TG_BOT_TOKEN && TG_CHAT_ID && analysis.telegram_html) {
          await sendUnifiedTelegramCard({
            categoryLabel: ch.label,
            sourceUrl: post.url,
            bodyHtml: analysis.telegram_html,
            hashtags: finalTags
          });
        }

        const itemDate = post.time
          ? post.time.slice(0, 10)
          : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

        newHubItems.push({
          id: post.id,
          date: itemDate,
          timestamp: post.time || new Date().toISOString(),
          category: ch.label,
          source: `Telegram @${ch.id}`,
          url: post.url,
          companies: Array.isArray(analysis.companies) ? analysis.companies : [],
          hashtags: finalTags,
          hub_html: analysis.hub_summary_html || ''
        });
      }

      processedSet.add(post.id);
      await sleep(1500);
    }
    await sleep(1000);
  }

  if (newHubItems.length > 0) {
    const map = new Map();
    [...newHubItems.reverse(), ...existingFeed].forEach((item) => {
      if (item && item.id && !map.has(item.id)) map.set(item.id, item);
    });
    const merged = Array.from(map.values()).slice(0, CFG.MAX_FEED_ITEMS);
    writeJsonFile(CFG.FEED_FILE, merged);
    console.log(`🚀 已更新 ${CFG.FEED_FILE}：新增 ${newHubItems.length} 筆，共 ${merged.length} 筆。`);
  } else {
    console.log('✅ 無新增需推送項目。');
  }

  if (skippedUpdated) {
    writeJsonFile(CFG.SKIPPED_FILE, skippedIds.slice(-CFG.MAX_SKIPPED_IDS));
  }
}

async function analyzeWithGemini(post, ch) {
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${CFG.GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const modeInstruction = ch.mode === 'biotech_multimodal'
    ? `【生技多模態規則】
- 同時完整讀取貼文文字與所有附圖（表格、臨床數據圖、FDA/催化劑清單截圖）。
- 精準保留股票代號、藥物名稱、適應症、臨床階段、療效/安全性數據與時程（不查詢即時股價）。
- 若貼文或同一張圖片包含多家公司，必須將**所有公司**完整整合在同一個輸出欄位內，不可遺漏。
- "skip" 設為 false（除非完全是無意義廣告或純打招呼）。`
    : `【全產業嚴格篩選規則】
- 僅保留影響「總體經濟、能源／大宗商品、科技供應鏈、重大地緣政治、關鍵企業財報或重大併購」的新聞。
- 若為地方社會新聞、娛樂、瑣碎消息或廣告，直接回傳 {"skip": true}。
- 若同則貼文包含多項同類新聞，請整合歸納於同一則輸出中。`;

  const prompt = `
你是資深投資研究分析師。請分析以下來自 Telegram (@${ch.id}) 的內容，嚴格以 JSON 格式回傳繁體中文結果。

${modeInstruction}

【全頻道統一排版規範（務必嚴格遵守）】
1. **絕對禁止使用 1. 2. 3. 數字編號**。每家公司或每則獨立事件開頭，一律依影響性質使用台灣市場慣例符號：
   - 🔺 代表正面利多（達標、獲准、超預期、利多政策）
   - 🔻 代表負面利空（失敗、延遲、下修財測、風險升溫）
   - 🔹 代表中性／重要進展觀察
2. JSON 欄位規範：
   - "skip"：布林值（true / false）。
   - "telegram_html"：供 Telegram HTML 模式使用（僅可用 <b>、<i>、<code>，不可用 Markdown 星號）。每項格式：
     🔺 <b>公司名稱 (代號) 或 事件標題</b>
     • 事件／藥物：...
     • 關鍵數據／影響：...
   - "hub_summary_html"：供 Info Hub 網頁使用，篇幅精簡至約 80%，同樣以 🔺/🔻/🔹 開頭；正向關鍵字用 <strong style="color:#d93025;">關鍵字</strong> 標示，負向關鍵字用 <strong style="color:#188038;">關鍵字</strong> 標示。
   - "companies"：字串陣列，列出涉及的公司與代號（如 ["Vertex (VRTX)"]，無則 []）。
   - "hashtags"：字串陣列，2~4 個精準產業標籤（必含 ${ch.defaultTag}）。

【貼文原始文字】
${post.text || '(無文字，請完全依據附圖內容解析)'}
`.trim();

  const parts = [{ text: prompt }];

  if (ch.mode === 'biotech_multimodal' && post.images.length > 0) {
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
