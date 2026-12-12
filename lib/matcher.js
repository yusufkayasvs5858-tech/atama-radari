const {
  isDateExpired,
  isOldPublishDate,
  extractDeadlineFromText,
  extractPublishDateFromText
} = require('./utils');
const { extractQualificationCodes } = require('./qualifications');

const DEFAULT_PROFILE = {
  name: 'Ortaöğretim KPSS P94 profili',
  educationLevel: 'Ortaöğretim',
  kpss: { type: 'P94', score: 78.08 },
  licenses: ['B'],
  qualifications: ['2001', '6506'],
  preferredCities: ['Sivas'],
  birthYear: 2007
};

function repairMojibake(value) {
  let text = String(value || '');
  // Recover common UTF-8-as-Latin-1 damage while preserving already-correct Turkish text.
  for (let i = 0; i < 2 && /Ã.|Ä.|Å./.test(text); i++) {
    try {
      const repaired = Buffer.from(text, 'latin1').toString('utf8');
      if (!repaired.includes('\uFFFD') && repaired !== text) text = repaired;
      else break;
    } catch (_) { break; }
  }
  return text;
}

function normalizeText(value) {
  return repairMojibake(value).normalize('NFKC').toLocaleLowerCase('tr-TR')
    .replace(/[\u0307\u0301]/g, '').replace(/\s+/g, ' ').trim();
}

function loadUserProfile() {
  if (!process.env.USER_PROFILE_JSON) return DEFAULT_PROFILE;
  try {
    const parsed = JSON.parse(process.env.USER_PROFILE_JSON);
    return { ...DEFAULT_PROFILE, ...parsed, kpss: { ...DEFAULT_PROFILE.kpss, ...(parsed.kpss || {}) } };
  } catch (err) {
    console.warn('[UYARI] USER_PROFILE_JSON okunamadı; güvenli varsayılan profil kullanılıyor:', err.message);
    return DEFAULT_PROFILE;
  }
}

const JUNK_URL_REGEX = /\/(?:category|kategori|etiket|tag|author|yazar|sayfa|page|web-tv)\/|whatsapp|t\.me\/|instagram\.com|facebook\.com|twitter\.com|youtube\.com/i;
const JUNK_TITLE_REGEX = /whatsapp\s*kanal|telegram\s*kanal|memur\s*alımı\s*haberleri|^belediye\s*personel\s*alımı$|^kamu\s*personel\s*alımı$|^güncel\s*ilanlar$/i;

const NEGATIVE_PATTERNS = [
  ['Kara Liste/Alakasız Kontenjan', /\bengelli\b|eski hükümlü|eski hukumlu|\b2828\b|shçek|noter kura|kura duyurusu|stajyer|akademik personel|öğretim üyesi|öğretim elemanı|araştırma görevlisi|uzman yardımcısı|müfettiş yardımcısı|\bmüfettiş\b|\bpilot\b|özel sektör|kariyer\.net|cumhurbaşkanlığı tarafından yapılan atamalar|görevden alınmış|atanmıştır|ihalelere katılmaktan yasaklama/],
  ['Yaş Şartı 2007', /20\s*yaşından gün almış|20\s*yaşından gün almak|en az\s*20\s*yaş|20\s*yaşını tamamlamış|01[./-]01[./-]2007\s*ve\s*öncesi|2006\s*ve\s*öncesi doğumlu|2007\s*yılından önce doğmuş/]
];

function reject(reason, extra = {}) {
  return {
    accepted: false,
    status: 'KIRMIZI',
    matchScore: 0,
    matchReason: reason,
    rejectionReason: reason,
    warnings: [],
    isExpired: false,
    ...extra
  };
}

function extractMinKpssScore(text, explicitScore) {
  if (Number.isFinite(Number(explicitScore)) && Number(explicitScore) > 0) {
    return Number(explicitScore);
  }
  // P94, P93, P90 gibi puan türü kodlarının içindeki rakamların taban puan sanılmasını engelle
  const sanitizedText = String(text || '').replace(/\bp\s*(?:94|93|90|10|3)\b/gi, 'puan_turu');

  const collectValid = (regex) => {
    const scores = [];
    for (const m of sanitizedText.matchAll(regex)) {
      const val = Number(String(m[1]).replace(',', '.'));
      if (Number.isFinite(val) && val >= 50 && val <= 100) {
        scores.push(val);
      }
    }
    return scores;
  };

  // Önce doğrudan P94 / ortaöğretim / lise bağlamındaki puanı ara
  const p94Scores = collectValid(/(?:puan_turu|ortaöğretim|lise)[^.\n]{0,60}?(?:en az|taban|min(?:imum)?|puan[ıi]?)\s*[:\-]?\s*(\d{2}(?:[.,]\d{1,4})?)/gi);
  if (p94Scores.length > 0) {
    return Math.min(...p94Scores);
  }

  const generalScores = [
    ...collectValid(/(?:kp[sş]s(?:\s*puan_turu)?(?:\s*puan(?:ı|ından))?\s*(?:en az|taban|min(?:imum)?)?|(?:taban|min(?:imum)?|en az)\s*kp[sş]s(?:\s*puanı?)?|(?:taban|min(?:imum)?)\s*puan)\s*[:\-]?\s*(\d{2}(?:[.,]\d{1,4})?)/gi),
    ...collectValid(/(\d{2}(?:[.,]\d{1,4})?)\s*(?:ve üzeri|taban)?\s*puan(?:\s*şartı|\s*almış|\s*ile)?/gi)
  ];
  if (generalScores.length > 0) {
    return Math.min(...generalScores);
  }
  return null;
}

function classifyPosting(posting, profile = DEFAULT_PROFILE) {
  const title = normalizeText(posting.title);
  const details = normalizeText(posting.details);
  const rawCombined = [posting.title, posting.institution, posting.department, posting.details, posting.educationLevel, posting.kpssType, ...(posting.qualificationCodes || [])].join(' ');
  const text = normalizeText(rawCombined);

  if (!title || !posting.url) return reject('İlan Başlığı/URL Eksik');
  if (JUNK_URL_REGEX.test(posting.url)) return reject(`Çöp / Kategori Linki (${posting.url})`);
  if (JUNK_TITLE_REGEX.test(title)) return reject(`Çöp / Kategori Başlığı (${title})`);
  if (!details || details.length < 150) {
    return reject(`İçerik Çok Kısa / Yetersiz Detay (${details ? details.length : 0} karakter)`);
  }

  // Tarih ve güncellik kontrolü (son başvuru veya eski yayın tarihi)
  const effectiveDeadline = posting.deadline || extractDeadlineFromText(rawCombined)?.formatted || null;
  if (effectiveDeadline && isDateExpired(effectiveDeadline)) {
    return reject(`Süresi Doldu (${effectiveDeadline})`, { isExpired: true });
  }
  const effectivePubDate = posting.publishDate || extractPublishDateFromText(rawCombined)?.formatted || null;
  if (!effectiveDeadline && effectivePubDate && isOldPublishDate(effectivePubDate, 45)) {
    return reject(`Süresi Doldu - Eski Yayın Tarihi (${effectivePubDate})`, { isExpired: true });
  }

  for (const [reason, pattern] of NEGATIVE_PATTERNS) {
    const m = text.match(pattern);
    if (m) return reject(`${reason} (${m[0]})`);
  }

  const codes = Array.from(new Set([
    ...(posting.qualificationCodes || []).map(String),
    ...extractQualificationCodes(rawCombined)
  ]));
  const education = normalizeText(posting.educationLevel);

  const hasHighSchool = /ortaöğretim|orta öğretim|\blise\b|lise mezunu|\bp94\b|kpss\s*p94/.test(text) || codes.includes('2001') || education.includes('orta');
  const titleOnlyHigherMatch = title.match(/(?:sadece|yalnızca)\s*(?:lisans|ön\s*lisans|önlisans)|\bkpss\s*p3\b|\bkpss\s*p93\b/);
  if (titleOnlyHigherMatch && !/ortaöğretim|lise|p94/.test(title)) {
    return reject(`Sadece Lisans/Önlisans (${titleOnlyHigherMatch[0]})`);
  }

  const textOnlyHigherMatch = text.match(/(?:sadece|yalnızca)\s*(?:lisans|ön\s*lisans|önlisans)|4001\b|3001\b|\bp3\b|\bp93\b|lisans\s*mezunu|ön\s*lisans\s*mezunu|önlisans\s*mezunu/);
  if (!hasHighSchool && textOnlyHigherMatch) {
    return reject(`Sadece Lisans/Önlisans (${textOnlyHigherMatch[0]})`);
  }
  if (!hasHighSchool) {
    return reject('Ortaöğretim/Lise/P94/2001 Şartı Bulunamadı');
  }

  // KPSS Taban Puan Kontrolü (78.08)
  const minScore = extractMinKpssScore(text, posting.minKpssScore);
  const userScore = Number(profile.kpss?.score ?? 78.08);
  if (minScore !== null && minScore > userScore) {
    return reject(`KPSS P94 Taban Puanı Yüksek (${minScore} > ${userScore})`);
  }

  // İkamet / Şehir Kontrolü (Türkiye Geneli hariç açık başka il ikamet şartı varsa)
  const cities = (profile.preferredCities || ['Sivas']).map(normalizeText);
  const city = normalizeText(posting.city);
  const locationText = normalizeText(`${text} ${city}`);
  const isNationwide = /tüm türkiye|türkiye geneli|ülke geneli|81 il/.test(locationText);
  if (!isNationwide) {
    const provinces = 'adana adıyaman afyonkarahisar ağrı amasya ankara antalya artvin aydın balıkesir bilecik bingöl bitlis bolu burdur bursa çanakkale çankırı çorum denizli diyarbakır edirne elazığ erzincan erzurum eskişehir gaziantep giresun gümüşhane hakkari hatay ığdır ısparta istanbul izmir kahramanmaraş karabük karaman kars kastamonu kayseri kıbrıs kırklareli kırşehir kilis kocaeli konya kütahya malatya manisa mardin mersin muğla muş nevşehir niğde ordu osmaniye rize sakarya samsun siirt sinop sivas tekirdağ tokat trabzon tunceli şanlıurfa uşak van yalova yozgat zonguldak'.split(' ');
    const matchedProvince = provinces.filter((p) => !cities.includes(p)).find((province) =>
      new RegExp(`\\b${province}\\b.{0,45}(?:ilinde ikamet|ikamet eden|ikamet şartı|ikamet etme)`).test(locationText)
    );
    if (matchedProvince) return reject(`İkamet Şartı Sivas Dışında (${matchedProvince})`);
  }

  // Hedef Kadro Esnekliği (Başlık + Detay Metni)
  const roleRegex = /\bmemur\b|düz memur|büro personeli|büro memuru|destek personeli|hizmetli|temizlik|şoför|soför|zabıt katip\w*|zabıt kâtib\w*|zabıt katib\w*|mübaşir|infaz ve koruma|koruma ve güvenlik|güvenlik görevlisi|teknisyen|bilgisayar işletmeni|veri hazırlama|vhki|kamu personeli|sözleşmeli personel|personel alımı|memur alımı|gelir idaresi|\bgib\b/;
  if (!roleRegex.test(text)) {
    return reject('Hedef Kadro Bulunamadı (Kadro Eşleşmedi)');
  }

  const warnings = [];
  const hasGeneralRole = codes.includes('2001') || /herhangi bir ortaöğretim|düz lise|düz memur|büro personeli|büro memuru|destek personeli|hizmetli|temizlik|zabıt katib\w*|zabıt kâtib\w*|mübaşir|infaz ve koruma|bilgisayar işletmeni|veri hazırlama|vhki|kamu personeli|sözleşmeli personel/.test(text);

  // Özel Güvenlik Kimlik Kartı kontrolü
  const oggMatch = text.match(/özel güvenlik kimlik kartı|silahlı\/?silahsız özel güvenlik|ögg kimlik|7111\b/);
  if (oggMatch) {
    if (!hasGeneralRole) return reject(`Özel Güvenlik Kimlik Kartı Zorunlu (${oggMatch[0]})`);
    warnings.push('Özel Güvenlik Kimlik Kartı gerektiren pozisyonlar içerebilir');
  }

  // Sadece Meslek Lisesi ilgili bölüm / Ustalık belgesi kontrolü
  const vocMatch = text.match(/(?:sadece|yalnızca)\s*meslek lisesi|meslek lisesi(?:nin)?\s*ilgili\s*(?:bölüm|alan)|ilgili alanından mezun|ustalık belgesi|\bkalfa\b/);
  if (vocMatch) {
    if (!codes.includes('2001') && !/herhangi bir ortaöğretim|düz lise/.test(text)) {
      return reject(`Sadece Meslek Lisesi / Özel Belge Şartı (${vocMatch[0]})`);
    }
    warnings.push('Meslek lisesi / özel sertifika gerektiren alt kadrolar olabilir');
  }

  // Şoförlük (D/E/SRC) uyarısı
  if (codes.some((c) => ['6510', '6514', '6518', '6297'].includes(c)) || /(?:c|d|e)\s*sınıfı\s*(?:ehliyet|sürücü)|src\s*(?:belgesi|\d)/.test(text)) {
    warnings.push('D/E sınıfı ehliyet veya SRC belgesi şartı içerebilir');
  }

  const status = warnings.length > 0 ? 'SARI' : 'YESIL';
  const matchScore = warnings.length > 0 ? 80 : 100;
  const matchReason = warnings.length > 0
    ? `Ortaöğretim/P94 uyumlu (Dikkat: ${warnings.join('; ')})`
    : 'Ortaöğretim/P94 puan ve hedef kadro kriterleriyle uyumlu';

  return {
    accepted: true,
    status,
    matchScore,
    matchReason,
    warnings,
    deadline: effectiveDeadline || posting.deadline || null,
    qualificationCodes: codes,
    isExpired: false
  };
}

module.exports = { DEFAULT_PROFILE, loadUserProfile, classifyPosting, normalizeText };
