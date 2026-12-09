const { generatePostingId, generateContentHash, getTurkeyTimestamp, fetchWithRetry, cleanHtmlText } = require('../utils');
const { scrapeResmiGazete } = require('./resmigazete');
const { scrapeKamuIlan } = require('./kamuilan');
const { scrapeOsym } = require('./osym');
const { scrapeSaglik } = require('./saglik');
const { scrapeAdalet } = require('./adalet');
const { scrapeGsb } = require('./gsb');
const { scrapeIskur } = require('./iskur');
const { scrapeKariyerKapisi } = require('./kariyerKapisi');
const { scrapeKariyerNet } = require('./kariyerNet');
const { scrapeKamuPortallari } = require('./kamuPortallari');

/**
 * Tüm resmi ve güvenilir kamu personel alım kaynaklarını eşzamanlı çalıştırır
 */
async function runAllScrapers() {
  const scrapers = [
    { key: 'resmiGazete', fn: scrapeResmiGazete },
    { key: 'kamuIlan', fn: scrapeKamuIlan },
    { key: 'osym', fn: scrapeOsym },
    { key: 'saglikBakanligi', fn: scrapeSaglik },
    { key: 'adaletBakanligi', fn: scrapeAdalet },
    { key: 'gsb', fn: scrapeGsb },
    { key: 'iskur', fn: scrapeIskur },
    { key: 'kariyerKapisi', fn: scrapeKariyerKapisi },
    { key: 'kariyerNet', fn: scrapeKariyerNet },
    { key: 'kamuHaberPortallari', fn: scrapeKamuPortallari }
  ];

  console.log(`[RADAR] ${scrapers.length} resmi ve güncel kaynak taranıyor...`);

  const results = await Promise.allSettled(scrapers.map((s) => s.fn()));

  const sourcesReport = {};
  const rawItems = [];
  const now = getTurkeyTimestamp();

  results.forEach((res, index) => {
    const scraperInfo = scrapers[index];
    if (res.status === 'fulfilled') {
      const data = res.value;
      sourcesReport[data.key || scraperInfo.key] = {
        name: data.name,
        ok: data.ok,
        state: data.state,
        count: data.count,
        note: data.note
      };
      if (Array.isArray(data.items)) {
        rawItems.push(...data.items);
      }
    } else {
      sourcesReport[scraperInfo.key] = {
        name: scraperInfo.key,
        ok: false,
        state: 'CRITICAL_ERROR',
        count: 0,
        note: `Beklenmeyen Hata: ${res.reason?.message || String(res.reason)}`
      };
    }
  });

  // Tekrarlayan ilanları URL + Başlık + Kurum karması ile kesin olarak tekilleştir (Deduplicate)
  const uniqueItemsMap = new Map();
  for (const raw of rawItems) {
    const id = generatePostingId(raw.url, raw.title, raw.institution);
    if (!uniqueItemsMap.has(id)) {
      const contentHash = generateContentHash(`${raw.url}|${raw.title}|${raw.institution}|${raw.deadline}|${raw.quota}`);
      uniqueItemsMap.set(id, {
        id,
        contentHash,
        ...raw,
        scannedAt: now
      });
    }
  }

  let items = Array.from(uniqueItemsMap.values());
  // Fetch actual posting pages for likely target titles; headlines alone are never enough to pass.
  const targetTitle = /destek personeli|şoför|soför|temizlik|hizmetli|zabıt katip|mübaşir|büro personeli|büro memuru|gelir idaresi|gib\b/i;
  const candidates = items.filter((item) => targetTitle.test(item.title || '') && item.url && (item.details || '').trim() === (item.title || '').trim());
  for (let start = 0; start < candidates.length; start += 5) {
    await Promise.all(candidates.slice(start, start + 5).map(async (item) => {
      try {
        const response = await fetchWithRetry(item.url, { timeoutMs: 8000, retries: 0 });
        if (!response.ok) return;
        const html = await response.text();
        const body = html.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ');
        const details = cleanHtmlText(body).slice(0, 30000);
        if (details.length > (item.title || '').length + 30) item.details = details;
      } catch (_) {
        // The strict matcher will reject items whose detail page could not be verified.
      }
    }));
  }
  console.log(`[RADAR] Tarama tamamlandı. Toplam bulunan tekil ilan: ${items.length}`);

  return {
    items,
    sourcesReport,
    timestamp: now
  };
}

module.exports = { runAllScrapers };
