const path = require('path');
const fs = require('fs');
const { readJsonSafe, atomicWriteJson, getTurkeyTimestamp } = require('./lib/utils');
const { loadUserProfile, classifyPosting, normalizeText } = require('./lib/matcher');
const { dispatchNotifications } = require('./lib/notifier');
const { runAllScrapers } = require('./lib/scrapers');

function identityKeys(item) {
  const url = String(item.url || '').split('?')[0].replace(/\/$/, '').toLocaleLowerCase('tr-TR');
  const title = normalizeText(item.title);
  return [item.id && `id:${item.id}`, url && `url:${url}`, title && `title:${title}`].filter(Boolean);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
  console.log(dryRun ? '[DRY-RUN] Bildirimler ve dosya yazımı kapalı.' : '[CANLI]');
  const rootDir = __dirname;
  const dataDir = path.join(rootDir, 'data');
  if (!dryRun && !fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const paths = {
    postings: [path.join(rootDir, 'ilanlar.json'), path.join(dataDir, 'ilanlar.json')],
    notified: [path.join(rootDir, 'notified.json'), path.join(dataDir, 'notified.json')],
    report: [path.join(rootDir, 'scan-report.json'), path.join(dataDir, 'scan-report.json')]
  };
  const profile = loadUserProfile();
  console.log(`[PROFİL] ${profile.name} | ${profile.educationLevel} | ${profile.kpss.type} (${profile.kpss.score})`);
  const existing = readJsonSafe(paths.postings[0], readJsonSafe(paths.postings[1], []));
  const old = Array.isArray(existing) ? existing : [];
  const notified = readJsonSafe(paths.notified[0], readJsonSafe(paths.notified[1], {}));
  const { items: scraped, sourcesReport, timestamp } = await runAllScrapers();
  console.log(`[TARAMA] Kaynaklardan ${scraped.length} ilan alındı.`);

  const kept = new Map();
  const seen = new Set();
  let acceptedScraped = 0;
  let acceptedPreviouslyStored = 0;
  const add = (item) => {
    const keys = identityKeys(item);
    if (keys.some((key) => seen.has(key))) {
      console.log(`[TEKRAR - ID/URL/Başlık] ${item.title || item.url}`);
      return;
    }
    keys.forEach((key) => seen.add(key));
    kept.set(item.id || keys[0], item);
  };

  for (const item of scraped) {
    const result = classifyPosting(item, profile);
    if (!result.accepted) {
      console.log(`[ELENDİ - ${result.rejectionReason}] ${item.title || item.url}`);
      continue;
    }
    acceptedScraped++;
    const previous = old.find((p) => identityKeys(p).some((k) => identityKeys(item).includes(k)));
    const warnSuffix = result.warnings && result.warnings.length ? ` | Uyarı: ${result.warnings.join('; ')}` : '';
    console.log(`[KABUL] ${item.title} | ${result.status}${warnSuffix} | ${item.url}`);
    add({ ...item, ...result, firstSeenAt: previous?.firstSeenAt || timestamp, lastUpdatedAt: timestamp });
  }
  // Retain only previously accepted records that still pass every current hard filter.
  for (const item of old) {
    const result = classifyPosting(item, profile);
    if (result.accepted) {
      acceptedPreviouslyStored++;
      add({ ...item, ...result });
    } else {
      console.log(`[ÖNCEKİ KAYIT ELENDİ - ${result.rejectionReason}] ${item.title || item.url}`);
    }
  }

  const postings = [...kept.values()];
  const greenCount = postings.filter((p) => p.status === 'YESIL').length;
  const yellowCount = postings.filter((p) => p.status === 'SARI').length;
  const stats = { total: postings.length, green: greenCount, yellow: yellowCount, red: 0, expired: 0 };
  const rejectedScraped = scraped.length - acceptedScraped;
  const rejectedPreviouslyStored = old.length - acceptedPreviouslyStored;
  console.log(`[ÖZET] Bu taramada çekilen: ${scraped.length} | Yeni kabul: ${acceptedScraped} | Yeni elenen: ${rejectedScraped}`);
  console.log(`[ÖZET] Önceden kayıtlı yeniden incelenen: ${old.length} | Kaldı: ${acceptedPreviouslyStored} | Artık uygun değil: ${rejectedPreviouslyStored}`);
  console.log('[BİLDİRİM] Yalnızca kabul edilmiş ilanlar aday bildirim kuyruğuna girer.');
  const notifyReport = dryRun ? { sentCount: 0, skippedCount: 0, failCount: 0, dryRun: true } : await dispatchNotifications(postings, notified, paths.notified[0]);
  if (!dryRun) {
    for (const file of paths.postings) atomicWriteJson(file, postings);
    for (const file of paths.notified) atomicWriteJson(file, notified);
    const report = { lastScanAt: timestamp, profileUsed: { name: profile.name, educationLevel: profile.educationLevel, kpssType: profile.kpss.type, kpssScore: profile.kpss.score }, statistics: stats, notificationSummary: notifyReport, sources: sourcesReport };
    for (const file of paths.report) atomicWriteJson(file, report);
  }
  console.log(`[SONUÇ] Aktif uygun ilan ${postings.length} (YEŞİL: ${greenCount}, SARI: ${yellowCount}) | Bildirim ${notifyReport.sentCount} | Dry-run ${dryRun}`);
  return { scraped: scraped.length, accepted: acceptedScraped, rejected: rejectedScraped, acceptedPreviouslyStored, rejectedPreviouslyStored, dryRun };
}

if (require.main === module) main().catch((err) => { console.error('[HATA]', err); process.exit(1); });
module.exports = { main, identityKeys };
