/* The names a title goes by, for looking it up on a site that lists it
   under one of them. "Fakes (Farzi)" — Prime's newer English name, with the
   one it was released under — and "A / B" are each two titles' worth:
   ["Fakes", "Farzi"]. A year in brackets is not a name. Anything else is
   itself: ["Jailer"]. */
export function titleNames(q) {
    const s = String(q || '').trim();
    const alt = s.match(/^(.+?)\s*\(([^()]*[a-z][^()]*)\)\s*$/i);
    if (alt && !/^(?:19|20)\d{2}$/.test(alt[2].trim())) return [alt[1].trim(), alt[2].trim()];
    const slash = s.split(/\s+\/\s+/);
    if (slash.length === 2) return slash.map((x) => x.trim());
    return s ? [s] : [];
}

export function cleanReleaseName(raw = '') {
    const s = String(raw).trim();
    const yr = /\((19|20)\d{2}\)/.exec(s);
    const tech = /\b(TRUE\s+)?(WEB[\s-]?DL|WEB[\s-]?RIP|HDRip|BluRay|BDRip|HDTC|PreDVD|HDTV|2160p|1080p|720p|480p|4K|HEVC|AVC)\b/i.exec(s);
    let name = yr ? s.slice(0, yr.index) : (tech ? s.slice(0, tech.index) : s);
    const season = yr ? (/^\s*[-\s]*S(?:eason)?\s*(\d{1,3})\b/i.exec(s.slice(yr.index + yr[0].length))?.[1] || '') : '';
    name = name.replace(/[[(][^\])]*$/, '').replace(/\s*[-–—:,]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
    return `${name || s}${season ? ` Season ${Number(season)}` : ''}${yr ? ` (${yr[0].replace(/[()]/g, '')})` : ''}`;
}
