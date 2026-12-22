import assert from 'node:assert/strict';

const { firefoxFaviconFor, PLACEHOLDER_ICON } = await import('../lib/ui.ts');

const dataIcon = 'data:image/png;base64,iVBORw0KGgo=';
assert.equal(
  firefoxFaviconFor(dataIcon),
  dataIcon,
  'Firefox must preserve data: favIconUrl values returned by tabs.Tab',
);
assert.equal(firefoxFaviconFor('https://example.com/favicon.ico'), 'https://example.com/favicon.ico');
assert.equal(firefoxFaviconFor(''), PLACEHOLDER_ICON);
assert.equal(firefoxFaviconFor(undefined), PLACEHOLDER_ICON);

console.log('Firefox favicon URL handling is valid.');
