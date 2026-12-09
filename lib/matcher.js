const { isDateExpired } = require('./utils');

const DEFAULT_PROFILE = {
  name: 'Ortaöğretim KPSS P94 profili',
  educationLevel: 'Ortaöğretim',
  kpss: { type: 'P94', score: 78.0257 },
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

const NEGATIVE_PATTERNS = [
  ['Meslek Lisesi/Sertifika Şartı', /hemşire|eb[eö]lik|ebe\b|teknisyen|tekniker|sağlık meslek|sağlık alanı|imam.?hatip|hafızlık|hafiz|özel güvenlik|güvenlik kimlik|silahlı|silahsız|aşçılık|aşçı sertifika|meslek lisesi|alanından mezun|alanı mezunu|ustalık|ustalık belgesi|kalfa|operatör belgesi|src belgesi|psikolog|mühendis|mimar|öğretmen|akademik|araştırma görevlisi/],
  ['Kara Liste/Alakasız Kontenjan', /engelli|eski hükümlü|işçi alımı|ağır sanayi|fabrika işçisi|üretim işçisi|özel sektör|kariyer\.net|stajyer|akademik personel|öğretim üyesi/],
  ['Yaş Şartı 2007', /20\s*yaşından gün almış|20\s*yaşından gün almak|en az\s*20\s*yaş|20\s*yaşını tamamlamış|01[./-]01[./-]2007\s*ve\s*öncesi|2006\s*ve\s*öncesi doğumlu|2007\s*yılından önce doğmuş/],
  ['Sadece Lisans/Önlisans', /(?:sadece|yalnızca|yalnız)\s*(?:lisans|ön\s*lisans|önlisans)|lisans\s*(?:mezunu|şartı)|ön\s*lisans\s*(?:mezunu|şartı)|myo\s*mezunu|4001\b|3001\b/]
];

function reject(reason) {
  return { accepted: false, status: 'KIRMIZI', matchScore: 0, matchReason: reason, rejectionReason: reason, isExpired: false };
}

function classifyPosting(posting, profile = DEFAULT_PROFILE) {
  const title = normalizeText(posting.title);
  const details = normalizeText(posting.details);
  const text = normalizeText([posting.title, posting.institution, posting.department, posting.details, posting.educationLevel, posting.kpssType, ...(posting.qualificationCodes || [])].join(' '));
  if (posting.deadline && isDateExpired(posting.deadline)) return { ...reject(`Başvuru Tarihi Doldu (${posting.deadline})`), isExpired: true };

  for (const [reason, pattern] of NEGATIVE_PATTERNS) if (pattern.test(text)) return reject(reason);

  const codes = (posting.qualificationCodes || []).map(String);
  if (codes.some((code) => ['6510', '6514', '6518'].includes(code)) || /(?:c|d|e)\s*sınıfı\s*(?:ehliyet|sürücü)/.test(text)) return reject('Gerekli B Ehliyeti Dışında Ehliyet');
  if (!title || !posting.url) return reject('İlan Başlığı/URL Eksik');
  const education = normalizeText(posting.educationLevel);
  const hasHighSchool = /ortaöğretim|orta öğretim|lise|p94/.test(text) || codes.includes('2001') || education.includes('orta');
  const onlyHigherEdu = (/lisans|ön\s*lisans|önlisans|p3\b|p93\b/.test(text) || ['lisans', 'ön lisans', 'önlisans'].includes(education)) && !hasHighSchool;
  if (onlyHigherEdu) return reject('Sadece Lisans/Önlisans');
  if (!hasHighSchool) return reject('Ortaöğretim/P94 Şartı Bulunamadı');

  const scoreMatches = [...text.matchAll(/(?:taban|min(?:imum)?|en az|kp[sş]s)[^\d]{0,24}(\d{2,3}(?:[.,]\d{1,4})?)/g)];
  const explicitScore = Number.isFinite(Number(posting.minKpssScore)) ? Number(posting.minKpssScore) : null;
  const minScore = explicitScore ?? (scoreMatches.length ? Number(scoreMatches[0][1].replace(',', '.')) : null);
  if (minScore !== null && minScore > Number(profile.kpss.score)) return reject(`KPSS Tabanı Yüksek (${minScore})`);
  if (/p3\b|p93\b/.test(normalizeText(posting.kpssType)) && !/p94\b/.test(normalizeText(posting.kpssType))) return reject('Sadece Lisans/Önlisans');

  const agePatterns = [/18\s*yaşını\s*tamamlamış/];
  // Recheck age phrases in title + details so source metadata cannot hide them.
  if (agePatterns.some((p) => p.test(text)) && Number(profile.birthYear) >= 2007) {
    // Meeting the minimum age clause is compatible; this explicit branch documents the allowed condition.
  }

  const cities = (profile.preferredCities || ['Sivas']).map(normalizeText);
  const city = normalizeText(posting.city);
  const locationText = normalizeText(`${text} ${city}`);
  const provinces = 'adana adıyaman afyonkarahisar ağrı amasya ankara antalya artvin aydın balıkesir bilecik bingöl bitlis bolu burdur bursa çanakkale çankırı çorum denizli diyarbakır edirne elazığ erzincan erzurum eskişehir gaziantep giresun gümüşhane hakkari hatay ığdır ısparta istanbul izmir kahramanmaraş karabük karaman kars kastamonu kayseri kıbrıs kırklareli kırşehir kilis kocaeli konya kütahya malatya manisa mardin mersin muğla muş nevşehir niğde ordu osmaniye rize sakarya samsun siirt sinop sivas tekirdağ tokat trabzon tunceli şanlıurfa uşak van yalova yozgat zonguldak'.split(' ');
  const otherCityResidency = provinces.filter((province) => !cities.includes(province)).some((province) =>
    new RegExp(`\\b${province}\\b.{0,45}(?:ilinde ikamet|ikamet eden|ikamet şartı|ikamet etme)`).test(locationText)
  );
  if (otherCityResidency) return reject('İkamet Şartı Sivas Dışında');
  if (city && !/tüm türkiye|türkiye geneli|ülke geneli|genel başvuru/.test(city) && !cities.some((c) => city.includes(c)) && !/belirtilmemiş|belirtilmemis/.test(city)) {
    return reject('Şehir Sivas Değil');
  }

  const allowedRole = /destek personeli|şoför|soför|temizlik|hizmetli|zabıt katip\w*|zabıt kâtib\w*|zabıt katib\w*|mübaşir|büro personeli|büro memuru|gelir idaresi|gib\b/.test(title);
  if (!allowedRole) return reject('Hedef Kadro Değil');
  if (!details || details === title) {
    // Headline-only third-party aggregators are insufficient evidence for a strict match.
    return reject('İlan Detayı Bulunamadı');
  }

  // A specific qualification code is useful evidence, but plain general high-school
  // eligibility is also sufficient for the target roles listed above.
  const positiveEvidence = hasHighSchool || codes.includes('2001') || codes.includes('6506') || /2001\b|6506\b|b\s*(?:sınıfı|sinifi)\s*(?:sürücü|ehliyet)|herhangi bir ortaöğretim|herhangi bir ortaogretim/.test(text);
  if (!positiveEvidence) return reject('Genel Lise (2001) veya B Ehliyet (6506) Kanıtı Yok');

  console.log(`[GEÇTİ - Profil ile Uyumlu] ${posting.title}`);
  return { accepted: true, status: 'YESIL', matchScore: 100, matchReason: 'Hedef kadro, lise/P94 ve bilinen niteliklerle uyumlu', isExpired: false };
}

module.exports = { DEFAULT_PROFILE, loadUserProfile, classifyPosting, normalizeText };
