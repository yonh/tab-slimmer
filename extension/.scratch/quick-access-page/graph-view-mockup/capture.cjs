/**
 * capture.cjs — 图谱设计稿截图管线
 *
 * 用 Playwright 打开设计稿 index.html（file:// 直开），产出验收用 PNG：
 *   shots/1-dark.png        深色默认态
 *   shots/2-dark-hover.png  悬停 github.com（邻居高亮）
 *   shots/3-dark-select.png 选中 github.com（右侧详情卡）
 *   shots/4-light.png       浅色默认态
 *
 * 依赖设计稿暴露的调试钩子 window.__demo = { hover(host), select(host), clear() }；
 * 钩子缺失时自动降级为仅默认态截图并在 stderr 提示。
 *
 * 运行：node .scratch/quick-access-page/graph-view-mockup/capture.cjs
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const DIR = __dirname;
const HTML = path.join(DIR, 'index.html');
const SHOTS = path.join(DIR, 'shots');

async function main() {
  if (!fs.existsSync(HTML)) {
    console.error(`未找到 ${HTML} —— 等 codex 生成设计稿后再运行`);
    process.exit(1);
  }
  fs.mkdirSync(SHOTS, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 820 } });

  let hook = true;
  page.on('pageerror', (e) => console.error('PAGEERROR:', e.message));
  await page.goto(`file://${HTML}`);
  await page.waitForTimeout(2200); // 等力导向预热收敛

  const hasDemo = await page.evaluate(() => typeof window.__demo === 'object');
  hook = hasDemo;
  if (!hook) console.error('设计稿未暴露 window.__demo 钩子，跳过交互态截图');

  await page.screenshot({ path: path.join(SHOTS, '1-dark.png') });

  if (hook) {
    await page.evaluate(() => window.__demo.hover('github.com'));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, '2-dark-hover.png') });

    await page.evaluate(() => window.__demo.select('github.com'));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, '3-dark-select.png') });

    await page.evaluate(() => window.__demo.clear());
    await page.waitForTimeout(200);
  }

  // 浅色主题：重新开一个模拟 prefers-color-scheme: light 的页面
  const light = await browser.newPage({ viewport: { width: 1440, height: 820 } });
  await light.emulateMedia({ colorScheme: 'light' });
  await light.goto(`file://${HTML}`);
  await light.waitForTimeout(2200);
  await light.screenshot({ path: path.join(SHOTS, '4-light.png') });

  await browser.close();
  console.log('已生成:');
  for (const f of ['1-dark.png', '2-dark-hover.png', '3-dark-select.png', '4-light.png']) {
    console.log(`  ${path.join(SHOTS, f)} (${fs.statSync(path.join(SHOTS, f)).size} B)`);
  }
}

main().catch((e) => {
  console.error('CAPTURE FAILED:', e);
  process.exit(1);
});