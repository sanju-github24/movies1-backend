// Unified language & subtitle helpers shared by MovieBox catalog, dubs, and HLS routes.

const LANG_DEFS = [
  { name: 'English', iso1: 'en', iso2: 'eng', aliases: ['eng', 'en', 'english'] },
  { name: 'Hindi', iso1: 'hi', iso2: 'hin', aliases: ['hin', 'hi', 'hindi'] },
  { name: 'Tamil', iso1: 'ta', iso2: 'tam', aliases: ['tam', 'ta', 'tamil'] },
  { name: 'Telugu', iso1: 'te', iso2: 'tel', aliases: ['tel', 'te', 'telugu'] },
  { name: 'Malayalam', iso1: 'ml', iso2: 'mal', aliases: ['mal', 'ml', 'malayalam'] },
  { name: 'Kannada', iso1: 'kn', iso2: 'kan', aliases: ['kan', 'kn', 'kannada'] },
  { name: 'Bengali', iso1: 'bn', iso2: 'ben', aliases: ['ben', 'bn', 'bengali', 'bangla'] },
  { name: 'Marathi', iso1: 'mr', iso2: 'mar', aliases: ['mar', 'mr', 'marathi'] },
  { name: 'Punjabi', iso1: 'pa', iso2: 'pan', aliases: ['pan', 'pa', 'pun', 'punjabi'] },
  { name: 'Gujarati', iso1: 'gu', iso2: 'guj', aliases: ['guj', 'gu', 'gujarati'] },
  { name: 'Urdu', iso1: 'ur', iso2: 'urd', aliases: ['urd', 'ur', 'urdu'] },
  { name: 'Odia', iso1: 'or', iso2: 'ori', aliases: ['ori', 'or', 'odia', 'oriya'] },
  { name: 'Assamese', iso1: 'as', iso2: 'asm', aliases: ['asm', 'as', 'assamese'] },
  { name: 'Nepali', iso1: 'ne', iso2: 'nep', aliases: ['nep', 'ne', 'nepali'] },
  { name: 'Konkani', iso1: 'kok', iso2: 'kok', aliases: ['kok', 'konkani'] },
  { name: 'Bhojpuri', iso1: 'bho', iso2: 'bho', aliases: ['bho', 'bhojpuri'] },
  { name: 'Arabic', iso1: 'ar', iso2: 'ara', aliases: ['ara', 'ar', 'arabic'] },
  { name: 'Indonesian', iso1: 'id', iso2: 'ind', aliases: ['ind', 'id', 'in_id', 'indonesian', 'bahasa indonesia'] },
  { name: 'Malay', iso1: 'ms', iso2: 'msa', aliases: ['msa', 'may', 'ms', 'malay', 'bahasa melayu'] },
  { name: 'Thai', iso1: 'th', iso2: 'tha', aliases: ['tha', 'th', 'thai'] },
  { name: 'Vietnamese', iso1: 'vi', iso2: 'vie', aliases: ['vie', 'vi', 'vietnamese'] },
  { name: 'Tagalog', iso1: 'tl', iso2: 'tgl', aliases: ['tgl', 'tl', 'fil', 'tagalog', 'filipino'] },
  { name: 'Korean', iso1: 'ko', iso2: 'kor', aliases: ['kor', 'ko', 'korean'] },
  { name: 'Japanese', iso1: 'ja', iso2: 'jpn', aliases: ['jpn', 'ja', 'japanese'] },
  { name: 'Chinese', iso1: 'zh', iso2: 'zho', aliases: ['zho', 'chi', 'zh', 'cn', 'zh-cn', 'zh-tw', 'chinese', 'mandarin'] },
  { name: 'Spanish', iso1: 'es', iso2: 'spa', aliases: ['spa', 'es', 'spanish'] },
  { name: 'French', iso1: 'fr', iso2: 'fre', aliases: ['fre', 'fra', 'fr', 'french'] },
  { name: 'German', iso1: 'de', iso2: 'ger', aliases: ['ger', 'deu', 'de', 'german'] },
  { name: 'Italian', iso1: 'it', iso2: 'ita', aliases: ['ita', 'it', 'italian'] },
  { name: 'Portuguese', iso1: 'pt', iso2: 'por', aliases: ['por', 'pt', 'pt-br', 'portuguese'] },
  { name: 'Russian', iso1: 'ru', iso2: 'rus', aliases: ['rus', 'ru', 'russian'] },
  { name: 'Turkish', iso1: 'tr', iso2: 'tur', aliases: ['tur', 'tr', 'turkish'] },
  { name: 'Persian', iso1: 'fa', iso2: 'per', aliases: ['per', 'fas', 'fa', 'persian', 'farsi'] },
  { name: 'Polish', iso1: 'pl', iso2: 'pol', aliases: ['pol', 'pl', 'polish'] },
  { name: 'Dutch', iso1: 'nl', iso2: 'dut', aliases: ['dut', 'nld', 'nl', 'dutch'] },
  { name: 'Ukrainian', iso1: 'uk', iso2: 'ukr', aliases: ['ukr', 'uk', 'ukrainian'] },
  { name: 'Sinhala', iso1: 'si', iso2: 'sin', aliases: ['sin', 'si', 'sinhala'] },
  { name: 'Burmese', iso1: 'my', iso2: 'mya', aliases: ['mya', 'bur', 'my', 'burmese'] },
  { name: 'Swahili', iso1: 'sw', iso2: 'swa', aliases: ['swa', 'sw', 'swahili'] },
  { name: 'Romanian', iso1: 'ro', iso2: 'ron', aliases: ['ron', 'rum', 'ro', 'romanian'] },
  { name: 'Greek', iso1: 'el', iso2: 'ell', aliases: ['ell', 'gre', 'el', 'greek'] },
  { name: 'Hebrew', iso1: 'he', iso2: 'heb', aliases: ['heb', 'he', 'iw', 'hebrew'] },
  { name: 'Swedish', iso1: 'sv', iso2: 'swe', aliases: ['swe', 'sv', 'swedish'] },
  { name: 'Norwegian', iso1: 'no', iso2: 'nor', aliases: ['nor', 'no', 'norwegian'] },
  { name: 'Danish', iso1: 'da', iso2: 'dan', aliases: ['dan', 'da', 'danish'] },
  { name: 'Finnish', iso1: 'fi', iso2: 'fin', aliases: ['fin', 'fi', 'finnish'] },
  { name: 'Czech', iso1: 'cs', iso2: 'ces', aliases: ['ces', 'cze', 'cs', 'czech'] },
  { name: 'Hungarian', iso1: 'hu', iso2: 'hun', aliases: ['hun', 'hu', 'hungarian'] },
];

export const LANG_TAG_MAP = {};
export const LANG_ISO1 = {};
export const LANG_ISO2 = {};
export const CODE_OF_LANG = {};
export const ISO2_TO_ISO1 = {};

for (const def of LANG_DEFS) {
  LANG_ISO1[def.iso1] = def.name;
  LANG_ISO2[def.iso2] = def.name;
  CODE_OF_LANG[def.name] = def.iso2;
  ISO2_TO_ISO1[def.iso2] = def.iso1;
  ISO2_TO_ISO1[def.iso1] = def.iso1;
  for (const a of def.aliases) {
    LANG_TAG_MAP[a] = def.name;
    ISO2_TO_ISO1[a] = def.iso1;
  }
}

export function normalizeMbLangCode(raw = '') {
  const low = String(raw || '').toLowerCase().trim();
  if (!low) return '';
  if (low === 'in_id') return 'id';
  if (low === 'fil') return 'tl';
  if (ISO2_TO_ISO1[low]) return ISO2_TO_ISO1[low];
  return low;
}

export function code3For(nameOrCode = '') {
  const raw = String(nameOrCode || '').trim();
  if (!raw) return 'und';
  const base = raw.replace(/\s+(?:dub(?:bed)?|sub(?:title[ds]?|bed|s)?)$/i, '').trim();
  const mapped = LANG_TAG_MAP[base.toLowerCase()];
  if (mapped && CODE_OF_LANG[mapped]) return CODE_OF_LANG[mapped];
  if (CODE_OF_LANG[raw]) return CODE_OF_LANG[raw];
  return raw.toLowerCase();
}

export function code2For(codeOrName = '') {
  const low = String(codeOrName || '').toLowerCase().trim();
  if (!low) return 'und';
  if (ISO2_TO_ISO1[low]) return ISO2_TO_ISO1[low];
  const base = low.replace(/\s+(?:dub(?:bed)?|sub(?:title[ds]?|bed|s)?)$/i, '').trim();
  if (ISO2_TO_ISO1[base]) return ISO2_TO_ISO1[base];
  return low;
}

export function isSubtitledVersion(raw = '') {
  return /\bsub(?:title[ds]?|bed|s)?\b/i.test(String(raw || ''));
}

export function normalizeVersionLabel(version = {}, mpdLang = '', origName = '') {
  const rawLang = String(version.language || '').trim();
  const subCopy = isSubtitledVersion(rawLang);
  const cleanedBase = rawLang
    .replace(/\s*\b(?:dub(?:bed)?|sub(?:title[ds]?|bed|s)?)\b/gi, '')
    .trim();

  if (cleanedBase && !/^original(?:\s+audio)?$/i.test(cleanedBase)) {
    const mapped = LANG_TAG_MAP[cleanedBase.toLowerCase()] || cleanedBase;
    return subCopy ? `${mapped} Sub` : mapped;
  }

  const codeNorm = normalizeMbLangCode(version.code || '');
  if (subCopy && codeNorm && LANG_ISO1[codeNorm]) {
    return `${LANG_ISO1[codeNorm]} Sub`;
  }
  if (rawLang && subCopy) return rawLang;

  return (
    origName
    || LANG_ISO2[String(mpdLang || '').toLowerCase()]
    || LANG_ISO1[normalizeMbLangCode(mpdLang)]
    || (mpdLang && mpdLang !== 'und' ? mpdLang : 'Original')
  );
}

export function mergeSubtitleTracks(lists = []) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (!c?.url) continue;
      const lang = normalizeMbLangCode(c.lang || c.lan || '') || 'und';
      const fallbackName = LANG_TAG_MAP[lang] || LANG_ISO1[lang] || LANG_ISO2[lang] || lang.toUpperCase();
      const name = String(c.name || c.lanName || fallbackName || 'Subtitle').trim();
      const k = `${lang}|${name.toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        id: String(c.id || ''),
        lang,
        name,
        isDefault: Boolean(c.isDefault || lang === 'en'),
        url: String(c.url).trim(),
      });
    }
  }
  out.sort((a, b) => Number(b.lang === 'en') - Number(a.lang === 'en'));
  return out;
}
