import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_LABEL_MAX,
  AUDIO_LANG_MAX,
  buildContinueSaveUpdate,
  formatContinueDoc,
  sanitizeLanguageFields,
} from '../utils/continueWatchingSanitize.js';

test('sanitizeLanguageFields accepts, trims, and length-limits strings', () => {
  const res = sanitizeLanguageFields({
    audioLang: '  kannada-long-code-here  ',
    audioLabel: '  ಕನ್ನಡ-very-long-native-label-exceeding-limit  ',
    multiLang: true,
  });
  assert.equal(res.error, undefined);
  assert.equal(res.hasLangUpdate, true);
  assert.equal(res.set.multiLang, true);
  assert.equal(res.set.audioLang.length, AUDIO_LANG_MAX);
  assert.equal(res.set.audioLabel.length, AUDIO_LABEL_MAX);
});

test('sanitizeLanguageFields rejects non-string audioLang/audioLabel or non-boolean multiLang', () => {
  assert.match(sanitizeLanguageFields({ audioLang: 123 }).error, /string/);
  assert.match(sanitizeLanguageFields({ audioLabel: { bad: 1 } }).error, /string/);
  assert.match(sanitizeLanguageFields({ multiLang: 'yes' }).error, /boolean/);
});

test('sanitizeLanguageFields omits language keys when omitted so existing language is not overwritten', () => {
  const res = sanitizeLanguageFields({ slug: 'dark', time: 120, duration: 3000 });
  assert.equal(res.error, undefined);
  assert.equal(res.hasLangUpdate, false);
  assert.deepEqual(res.set, {});
  assert.deepEqual(res.unset, {});
});

test('sanitizeLanguageFields clears language fields when multiLang is explicitly false', () => {
  const res = sanitizeLanguageFields({ multiLang: false });
  assert.equal(res.error, undefined);
  assert.equal(res.hasLangUpdate, true);
  assert.deepEqual(res.set, { multiLang: false });
  assert.deepEqual(res.unset, { audioLang: 1, audioLabel: 1 });
});

test('buildContinueSaveUpdate accepts valid item with audio language fields', () => {
  const res = buildContinueSaveUpdate({
    slug: 'dark-2017',
    id: '70523',
    type: 'tv',
    title: 'Dark',
    season: 1,
    episode: 6,
    time: 420,
    duration: 3200,
    audioLang: ' hin ',
    audioLabel: ' हिंदी ',
    multiLang: true,
  });
  assert.equal(res.error, undefined);
  assert.equal(res.setFields.audioLang, 'hin');
  assert.equal(res.setFields.audioLabel, 'हिंदी');
  assert.equal(res.setFields.multiLang, true);
  assert.equal(res.setFields.season, 1);
  assert.equal(res.setFields.episode, 6);
});

test('formatContinueDoc handles legacy documents without language fields', () => {
  const oldDoc = {
    id: '70523',
    slug: 'dark-2017',
    type: 'tv',
    title: 'Dark',
    season: 1,
    episode: 3,
    time: 200,
    duration: 3000,
    updatedAt: 1700000000000,
  };
  const formatted = formatContinueDoc(oldDoc);
  assert.equal(formatted.multiLang, false);
  assert.equal(formatted.audioLang, undefined);
  assert.equal(formatted.audioLabel, undefined);
  assert.equal(formatted.title, 'Dark');
});
