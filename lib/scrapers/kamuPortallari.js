const { fetchWithRetry, sanitizeErrorMessage, cleanHtmlText, parseTurkishDate, loadHtml } = require('../utils');
const { extractQualificationCodes } = require('../qualifications');

/**
 * Paylaşılan Bağımsız Kamu Personeli Alım Portallarını Tarar:
 * 1. kamupersonelialimi.com
 * 2. kamupersonelialim.com
 * Katı Filtreleme: Yalnızca Ortaöğretim / Lise, KPSS P94 veya genel kamu personeli/işçi kadroları alınır.
 */
async function scrapeKamuPortallari() {
  const sourceKey = 'kamuHaberPortallari';
  const sourceName = 'Kamu Personel Alım Portalları';
  const items = [];
  const seenUrls = new Set();

  const portals = [
    {
      url: 'https://kamupersonelialimi.com/',
      name: 'kamupersonelialimi.com'
    },
    {
      url: 'https://kamupersonelialim.com/',
      name: 'kamupersonelialim.com'
    }
  ];

  for (const portal of portals) {
    try {
      const res = await fetchWithRetry(portal.url, { timeoutMs: 15000, retries: 2 });
      if (!res.ok) continue;

      const html = await res.text();
      const $ = loadHtml(html);

      $('a').each((_, el) => {
        const href = (el && typeof el.attr === 'function') ? el.attr('href') : ($(el).attr ? $(el).attr('href') : '');
        const rawText = cleanHtmlText((el && typeof el.text === 'function') ? el.text() : $(el).text());

        if (!href || !rawText || rawText.length < 20 || rawText.length > 250) return;
        const lower = rawText.toLocaleLowerCase('tr-TR');
        const lowerHref = href.toLowerCase();

        // 0. Çöp / Kategori / Sosyal Medya Link Temizliği
        if (
          /\/(?:category|kategori|etiket|tag|author|yazar|sayfa|page)\//i.test(lowerHref) ||
          /(?:whatsapp|t\.me\/|telegram|instagram\.com|facebook\.com|twitter\.com|x\.com|youtube\.com)/i.test(lowerHref) ||
          /whatsapp\s*kanal|telegram\s*kanal|memur\s*alımı\s*haberleri|^belediye\s*personel\s*alımı$|^kamu\s*personel\s*alımı$|^güncel\s*ilanlar$/i.test(lower)
        ) {
          return;
        }

        // 1. KATI ÖN ELEME: Başlıkta kesin olarak elenmesi gereken ifadeler
        if (
          lower.includes('engelli') ||
          lower.includes('eski hükümlü') ||
          lower.includes('eski hukumlu') ||
          lower.includes('2828') ||
          lower.includes('sadece lisans') ||
          lower.includes('yalnızca lisans') ||
          lower.includes('sadece önlisans') ||
          lower.includes('sadece ön lisans') ||
          lower.includes('kpss p3') ||
          lower.includes('kpss p93') ||
          lower.includes('uzman yardımcısı') ||
          lower.includes('uzman yardimcisi') ||
          lower.includes('müfettiş') ||
          lower.includes('mufettis') ||
          lower.includes('araştırma görevlisi') ||
          lower.includes('arastirma gorevlisi') ||
          lower.includes('pilot') ||
          lower.includes('refakat izni') ||
          lower.includes('staj') ||
          lower.includes('kura arşivi') ||
          /\btus\b|\bdus\b|\bydus\b/.test(lower) ||
          lower.includes('doktor') ||
          lower.includes('tabip') ||
          lower.includes('öğretim üyesi') ||
          lower.includes('avukat') ||
          lower.includes('mühendis alımı')
        ) {
          return;
        }

        // 2. KABUL ADAYLARI: Gerçek personel / memur / kamu alım duyuruları
        const isRecruitment = (
          lower.includes('alımı') ||
          lower.includes('alimi') ||
          lower.includes('alıyor') ||
          lower.includes('aliyor') ||
          lower.includes('alacak') ||
          lower.includes('memur') ||
          lower.includes('personel') ||
          lower.includes('işçi alım') ||
          lower.includes('zabıt') ||
          lower.includes('zabıta') ||
          lower.includes('infaz') ||
          lower.includes('şoför') ||
          lower.includes('güvenlik') ||
          lower.includes('hizmetli') ||
          lower.includes('destek') ||
          lower.includes('büro') ||
          lower.includes('kpss') ||
          lower.includes('sözleşmeli')
        );

        if (!isRecruitment) return;

        // URL'yi tamamla
        let fullUrl = href;
        if (!fullUrl.startsWith('http')) {
          fullUrl = `${portal.url.replace(/\/+$/, '')}/${href.replace(/^\//, '')}`;
        }

        if (seenUrls.has(fullUrl)) return;
        seenUrls.add(fullUrl);

        // Kontenjan tespiti
        let quota = null;
        const qMatch = rawText.match(/(\d{1,4})\s*(?:personel|memur|işçi|kişi|zabıt)/i);
        if (qMatch) {
          quota = parseInt(qMatch[1], 10);
        }

        const deadlineMatch = parseTurkishDate(rawText);
        const codes = extractQualificationCodes(rawText);

        // Öğrenim seviyesi tespiti
        let eduLevel = null;
        if (/lise|ortaöğretim/i.test(rawText)) {
          eduLevel = 'Ortaöğretim';
        } else if (/ön\s*lisans|myo/i.test(rawText)) {
          eduLevel = 'Ön lisans';
        } else if (/lisans/i.test(rawText)) {
          eduLevel = 'Lisans';
        }

        items.push({
          sourceKey,
          sourceName: `Kamu Portalı (${portal.name})`,
          institution: 'Kamu İlanı',
          title: rawText,
          url: fullUrl,
          city: 'Türkiye Geneli',
          quota,
          deadline: deadlineMatch ? deadlineMatch.formatted : null,
          educationLevel: eduLevel,
          kpssType: /p94/i.test(rawText) ? 'P94' : (/kpss['’]?siz/i.test(rawText) ? 'KPSS Şartsız' : null),
          minKpssScore: null,
          qualificationCodes: codes,
          details: rawText
        });
      });
    } catch (e) {
      console.warn(`[UYARI] ${portal.name} taranamadı:`, e.message);
    }
  }

  return {
    key: sourceKey,
    name: sourceName,
    state: 'SUCCESS',
    ok: true,
    count: items.length,
    note: `${items.length} adet bağımsız portal ilanı tarandı`,
    items
  };
}

module.exports = { scrapeKamuPortallari };
