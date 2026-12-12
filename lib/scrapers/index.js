const {
  generatePostingId,
  generateContentHash,
  getTurkeyTimestamp,
  fetchWithRetry,
  decodeBuffer,
  extractMainContent,
  extractDeadlineFromText,
  extractPublishDateFromText
} = require('../utils');
const { extractQualificationCodes } = require('../qualifications');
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

const PRE_EXCLUDE_TITLE_REGEX = /(?:sadece|yalnızca)\s*(?:lisans|ön\s*lisans|önlisans)|kpss\s*p3\b|kpss\s*p93\b|\bp3\b|\bp93\b|uzman\s*yardımcıs[ıi]|müfettiş|araştırma\s*görevlisi|öğretim\s*(?:üyesi|görevlisi)|pilot\b|2828\b|engelli\b|eski\s*hükümlü/i;
const JUNK_URL_REGEX = /\/(?:category|kategori|etiket|tag|author|yazar|sayfa|page|web-tv)\/|whatsapp|t\.me\/|instagram\.com|facebook\.com|twitter\.com|youtube\.com/i;

function shouldDeepScrape(item) {
  if (!item || !item.url || JUNK_URL_REGEX.test(item.url)) return false;
  const title = (item.title || '').trim();
  if (PRE_EXCLUDE_TITLE_REGEX.test(title) && !/p94|ortaöğretim|lise/i.test(title)) {
    return false;
  }
  const existingDetails = (item.details || '').trim();
  // Detay metni yoksa veya sadece başlıktan ibaretse (kısa özetse) detay sayfasını çek
  return !existingDetails || existingDetails.length <= title.length + 60 || existingDetails.length < 180;
}

/**
 * Belirli bir eşzamanlılık (concurrency) limiti ile detay sayfalarını okur
 */
async function enrichItemsWithDeepScrape(items, concurrency = 4) {
  const candidates = items.filter(shouldDeepScrape);
  if (candidates.length === 0) return;

  console.log(`[DEEP-SCRAPE] ${candidates.length} ilanın detay sayfası okunuyor (eşzamanlılık: ${concurrency})...`);
  let successCount = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const item = candidates[idx];
      try {
        const response = await fetchWithRetry(item.url, { timeoutMs: 8000, retries: 1, backoffMs: 800 });
        if (!response.ok) continue;
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('application/pdf')) continue;

        const arrayBuf = await response.arrayBuffer();
        const html = decodeBuffer(Buffer.from(arrayBuf));
        const details = extractMainContent(html);

        if (details && details.length >= 100) {
          item.details = details;
          const combined = `${item.title || ''} ${details}`;
          const extraCodes = extractQualificationCodes(combined);
          if (extraCodes.length > 0) {
            item.qualificationCodes = Array.from(new Set([...(item.qualificationCodes || []), ...extraCodes]));
          }
          if (!item.deadline) {
            const parsedDeadline = extractDeadlineFromText(details);
            if (parsedDeadline) item.deadline = parsedDeadline.formatted;
          }
          if (!item.publishDate) {
            const parsedPub = extractPublishDateFromText(details);
            if (parsedPub) item.publishDate = parsedPub.formatted;
          }
          successCount++;
        }
      } catch (_) {
        // Detay sayfası okunamayan ilanlar için akışı bozma; matcher yetersiz detayları eleyecektir.
      }
    }
  }

  const workerCount = Math.min(concurrency, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  console.log(`[DEEP-SCRAPE] Tamamlandı: ${successCount}/${candidates.length} ilanın detay metni başarıyla çekildi.`);
}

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
  await enrichItemsWithDeepScrape(items, 4);
  console.log(`[RADAR] Tarama tamamlandı. Toplam bulunan tekil ilan: ${items.length}`);

  return {
    items,
    sourcesReport,
    timestamp: now
  };
}

module.exports = { runAllScrapers };
