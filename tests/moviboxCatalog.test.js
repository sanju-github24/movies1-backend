import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanMovieboxTitle,
  dedupeMovieboxCatalogCards,
  scoreMovieboxTmdbMatch,
  mergeMovieboxDubLists,
  extractMovieboxDubLangs,
} from '../utils/moviboxCatalog.js';
import {
  isSubtitledVersion,
  normalizeVersionLabel,
  mergeSubtitleTracks,
  code2For,
  code3For,
} from '../utils/moviboxLanguages.js';

test('cleanMovieboxTitle strips language, CAM, and TV season tags while preserving hints', () => {
  const cam = cleanMovieboxTitle('Tum Rahe Na Tum [Hindi][CAM]', 'movie');
  assert.equal(cam.title, 'Tum Rahe Na Tum');
  assert.deepEqual(cam.langs, ['Hindi']);
  assert.equal(cam.print, 'CAM');
  assert.equal(cam.hasDubTag, true);

  const tv = cleanMovieboxTitle('Panchayat S1-S3 [Hindi]', 'tv');
  assert.equal(tv.title, 'Panchayat');
  assert.deepEqual(tv.langs, ['Hindi']);
});

test('dedupeMovieboxCatalogCards collapses duplicate dub entries and skips ShortTV/no-resource items', () => {
  const items = [
    { subjectId: '1', subjectType: 7, title: 'Short Reel', releaseDate: '2026-12-01', detailPath: 'short', hasResource: true },
    { subjectId: '2', subjectType: 1, title: 'Vishakha [Hindi]', releaseDate: '2026-12-25', detailPath: 'vishakha-hi', hasResource: true },
    { subjectId: '3', subjectType: 1, title: 'Vishakha', releaseDate: '2026-12-25', detailPath: 'vishakha', hasResource: true },
    { subjectId: '4', subjectType: 1, title: 'Vishakha [Tamil]', releaseDate: '2026-12-25', detailPath: 'vishakha-ta', hasResource: true },
    { subjectId: '5', subjectType: 2, title: 'Soon Show', releaseDate: '2026-12-20', detailPath: 'soon', hasResource: false },
  ];

  const cards = dedupeMovieboxCatalogCards(items, { maxYear: 2027 });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].subjectId, '3'); // untagged original card preferred
  assert.deepEqual(cards[0].allSubjectIds, ['2', '3', '4']);
  assert.deepEqual(cards[0].languages, ['Hindi', 'Tamil']);
});

test('scoreMovieboxTmdbMatch matches tight spacing, multi-season TV dates, and rejects wrong years', () => {
  const movieScore = scoreMovieboxTmdbMatch(
    { type: 'movie', title: 'The Rajasaab', year: 2026, originalCode: 'te' },
    { id: 123, title: 'The Raja Saab', release_date: '2026-04-10', original_language: 'te' },
  );
  assert.ok(movieScore >= 0.95);

  const wrongYear = scoreMovieboxTmdbMatch(
    { type: 'movie', title: 'Rebel Girl', year: 2026 },
    { id: 999, title: 'Rebel Girl', release_date: '1995-03-01' },
  );
  assert.equal(wrongYear, 0);

  // TV series dated by latest season on MoviBox (2024) matching TMDB first_air_date (2020)
  const tvScore = scoreMovieboxTmdbMatch(
    { type: 'tv', title: 'Panchayat', year: 2024 },
    { id: 1001, name: 'Panchayat', first_air_date: '2020-04-03', original_language: 'hi' },
    { currentYear: 2026 },
  );
  assert.ok(tvScore >= 0.88);
});

test('mergeMovieboxDubLists detects newly uploaded dub languages incrementally', () => {
  const prev = [
    { subjectId: '10', detailPath: 'orig', language: 'Original', code: 'te', original: true },
  ];
  const next = [
    { subjectId: '10', detailPath: 'orig', language: 'Original', code: 'te', original: true },
    { subjectId: '11', detailPath: 'hi', language: 'Hindi dub', code: 'hi', original: false },
    { subjectId: '12', detailPath: 'ta', language: 'Tamil dub', code: 'ta', original: false },
  ];

  const merged = mergeMovieboxDubLists(prev, next);
  assert.equal(merged.dubs.length, 3);
  assert.deepEqual(merged.prevLangs, ['Telugu']);
  assert.deepEqual(merged.nextLangs, ['Telugu', 'Hindi', 'Tamil']);
  assert.deepEqual(merged.addedLangs, ['Hindi', 'Tamil']);
  assert.deepEqual(extractMovieboxDubLangs(next), ['Telugu', 'Hindi', 'Tamil']);
});

test('moviboxLanguages allows all international dubs and subtitled versions and merges subtitles across dubs', () => {
  assert.equal(isSubtitledVersion('Arabic sub'), true);
  assert.equal(isSubtitledVersion('Tagalog dub'), false);
  assert.equal(normalizeVersionLabel({ language: 'Arabic sub', code: 'ar' }), 'Arabic Sub');
  assert.equal(normalizeVersionLabel({ language: 'Indonesian dub', code: 'in_id' }), 'Indonesian');
  assert.equal(normalizeVersionLabel({ language: 'Tagalog dub', code: 'fil' }), 'Tagalog');
  assert.equal(normalizeVersionLabel({ language: 'Original', code: 'ko' }, 'kor', 'Korean'), 'Korean');
  assert.equal(code2For('Arabic Sub'), 'ar');
  assert.equal(code3For('Indonesian'), 'ind');

  const merged = mergeSubtitleTracks([
    [{ id: '1', lan: 'ar', lanName: 'Arabic', url: 'https://cdn.example.com/ar.srt' }],
    [{ id: '2', lan: 'in_id', lanName: 'Indonesian', url: 'https://cdn.example.com/id.srt' },
     { id: '3', lan: 'en', lanName: 'English', url: 'https://cdn.example.com/en.srt' }],
  ]);
  assert.deepEqual(merged.map((s) => `${s.lang}:${s.name}`), ['en:English', 'ar:Arabic', 'id:Indonesian']);

  const mixed = extractMovieboxDubLangs([
    { language: 'Hindi dub', code: 'hi' },
    { language: 'Arabic sub', code: 'ar' },
    { language: 'Tagalog dub', code: 'tl' },
    { language: 'Indonesian dub', code: 'in_id' },
  ]);
  assert.deepEqual(mixed, ['Hindi', 'Arabic Sub', 'Tagalog', 'Indonesian']);
});
