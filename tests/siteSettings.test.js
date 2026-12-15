import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSiteSettings,
  sanitizeSiteSettingsPatch,
} from '../routes/siteSettingsRoutes.js';

test('formatSiteSettings defaults showStories to true when missing', () => {
  assert.deepEqual(formatSiteSettings(null), { showStories: true });
  assert.deepEqual(formatSiteSettings({}), { showStories: true });
  assert.deepEqual(formatSiteSettings({ showStories: false }), { showStories: false });
  assert.deepEqual(formatSiteSettings({ showStories: true }), { showStories: true });
});

test('sanitizeSiteSettingsPatch accepts boolean showStories and rejects invalid inputs', () => {
  assert.deepEqual(sanitizeSiteSettingsPatch({ showStories: false }), {
    patch: { showStories: false },
  });
  assert.deepEqual(sanitizeSiteSettingsPatch({ showStories: true }), {
    patch: { showStories: true },
  });
  assert.match(sanitizeSiteSettingsPatch(null).error, /object/);
  assert.match(sanitizeSiteSettingsPatch({}).error, /showStories/);
  assert.match(sanitizeSiteSettingsPatch({ showStories: 'false' }).error, /showStories/);
});
