import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTrailerDbPayload, mergeMultiLangTrailers } from '../utils/trailerDb.js';

test('parseTrailerDbPayload extracts only trailers/teasers and fixes mislabeled contributor langs', () => {
  const payload = {
    original_language: 'te',
    trailers: [
      { youtube_id: 'clip1', title: 'Interview Clip', type: 'clip', language: 'en', is_official: true },
      { youtube_id: 'GY4BgdUSpbE', title: 'RRR Official Trailer (Hindi)', type: 'trailer', language: 'ru', is_official: true, views: 45000000 },
      { youtube_id: 'NgBoMJy386M', title: 'Official Trailer', type: 'trailer', language: 'te', is_official: true, views: 60000000 },
    ],
    trailer_groups: [
      {
        type: 'trailer',
        languages: {
          kn: { youtube_id: 'knKey1', title: 'Kannada Trailer' },
        },
      },
    ],
  };

  const out = parseTrailerDbPayload(payload, 'te');
  assert.equal(out.some((t) => t.key === 'clip1'), false);
  assert.equal(out.find((t) => t.key === 'GY4BgdUSpbE')?.lang, 'hi');
  assert.equal(out.find((t) => t.key === 'NgBoMJy386M')?.original, true);
  assert.equal(out.find((t) => t.key === 'knKey1')?.lang, 'kn');
});

test('mergeMultiLangTrailers merges TMDB and TrailerDB cleanly without duplicate languages', () => {
  const tmdb = [
    { site: 'YouTube', type: 'Trailer', iso_639_1: 'en', key: 'enOfficial', official: true, name: 'Official Trailer' },
    { site: 'YouTube', type: 'Trailer', iso_639_1: 'en', key: 'enFan', official: false, name: 'Fan Trailer' },
  ];
  const trailerDb = [
    { lang: 'hi', key: 'hiTdb', type: 'Trailer', official: true, original: false, name: 'Hindi Trailer', views: 22000000 },
    { lang: 'kn', key: 'knTdb', type: 'Trailer', official: true, original: true, name: 'Kannada Trailer', views: 15000000 },
    { lang: 'en', key: 'enLower', type: 'Teaser', official: false, original: false, name: 'Teaser' },
  ];

  const merged = mergeMultiLangTrailers(tmdb, trailerDb, 'kn');
  assert.deepEqual(merged.map((m) => m.lang), ['kn', 'en', 'hi']);
  assert.equal(merged.find((m) => m.lang === 'en')?.key, 'enOfficial');
  assert.equal(merged.find((m) => m.lang === 'hi')?.key, 'hiTdb');
  assert.equal(merged.find((m) => m.lang === 'kn')?.original, true);
});
