import { access, readFile } from 'node:fs/promises';

const outputDir = new URL('../.output/firefox-mv2/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', outputDir), 'utf8'));
const expectedIcons = {
  16: 'icon/16.png',
  32: 'icon/32.png',
};

for (const [size, path] of Object.entries(expectedIcons)) {
  if (manifest.sidebar_action?.default_icon?.[size] !== path) {
    throw new Error(`Firefox sidebar_action.default_icon is missing the ${size}px icon`);
  }
  await access(new URL(path, outputDir));
}

console.log('Firefox sidebar icon manifest entries are valid.');
