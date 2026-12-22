/**
 * newtab-smoke.cjs — 快捷访问页 E2E 冒烟（真实 Chromium + 加载扩展）
 *
 * 用途：抓「页面启动即崩 / 标签不渲染 / 交互失效」这类静态检查（tsc、
 * code-review）发现不了的运行时问题。曾抓到 #view-seg 缺 id 导致整个
 * newtab 脚本启动即抛错、标签列表永不渲染的回归。
 *
 * 运行：npm run e2e（自动先 build:chrome）
 * 注意：
 *  - 扩展只能在有头 Chromium 中加载（headless shell 不支持），运行时
 *    会短暂弹出一个浏览器窗口，脚本结束自动关闭。
 *  - 全新环境首次运行需先执行 npx playwright install chromium
 *    （playwright npm 包本身不下载浏览器）。
 *
 * 断言失败或快捷访问页出现任何报错 → 非零退出。
 */
const fs = require('fs');
const { chromium } = require('playwright');
const path = require('path');

const EXT = path.resolve(__dirname, '../../.output/chrome-mv3');
const PROFILE = `/tmp/pw-vertical-tabs-${Date.now()}`;

// 全新环境未装浏览器时给出明确指引，而不是等 30s 超时
try {
  chromium.executablePath();
} catch {
  console.error('未找到 Chromium 浏览器二进制。请先运行：npx playwright install chromium');
  process.exit(1);
}

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

async function main() {
  const context = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });

  // 报错收集只针对快捷访问页本身（第三方页面如 github 在本沙箱里
  // 有 ERR_CONNECTION_RESET 噪音，与扩展无关，不计入失败）
  const errors = [];
  context.on('page', (p) => {
    p.on('console', (m) => {
      if (p.url().includes('/newtab.html') && m.type() === 'error' && !/Failed to load resource/.test(m.text())) {
        errors.push(`[${p.url()}] ${m.text()}`);
      }
    });
    p.on('pageerror', (e) => {
      if (p.url().includes('/newtab.html')) errors.push(`[${p.url()}] PAGEERROR ${e.message}`);
    });
  });

  // 打开两个真实页面，让 background 有标签可镜像
  const p1 = await context.newPage();
  await p1.goto('https://example.com/');
  const p2 = await context.newPage();
  await p2.goto('https://github.com/');
  await p2.waitForTimeout(1500); // 等 background 同步 + 广播

  // 扩展 id 取自其 service worker
  const workers = context.serviceWorkers();
  check('扩展 service worker 已加载', workers.length === 1, workers.length ? workers[0].url() : '0 个');
  if (!workers.length) throw new Error('扩展未加载');
  const base = workers[0].url().match(/^(chrome-extension:\/\/[^/]+)\//)[1];

  // 打开快捷访问页
  const nt = await context.newPage();
  await nt.goto(`${base}/newtab.html`);
  await nt.waitForTimeout(1500);

  const baseInfo = await nt.evaluate(() => ({
    cards: document.querySelectorAll('.card').length,
    groups: document.querySelectorAll('.group-head').length,
    chips: document.querySelectorAll('.chip').length,
  }));
  check('标签已渲染（卡片数 > 0）', baseInfo.cards > 0, `cards=${baseInfo.cards}`);
  check('域名分组渲染', baseInfo.groups >= 2, `groups=${baseInfo.groups}`);
  check('窗口 chips 渲染', baseInfo.chips >= 2, `chips=${baseInfo.chips}`);

  // 方格 ⇄ 列表切换
  await nt.click('[data-view="list"]');
  await nt.waitForTimeout(200);
  const listCls = await nt.evaluate(() => document.querySelector('#content').className);
  check('切换到列表视图', listCls.includes('view-list'), listCls);

  // 折叠第一个分组 → 总卡片数恰好减少该组卡片数
  const firstGroupCards = await nt.evaluate(() => {
    const g = document.querySelector('.group');
    return g ? g.querySelectorAll('.card').length : 0;
  });
  const cardsBefore = await nt.evaluate(() => document.querySelectorAll('.card').length);
  await nt.click('.group-head');
  await nt.waitForTimeout(200);
  const cardsAfter = await nt.evaluate(() => document.querySelectorAll('.card').length);
  check(
    '折叠分组生效',
    firstGroupCards > 0 && cardsAfter === cardsBefore - firstGroupCards,
    `${cardsBefore} → ${cardsAfter}（首组 ${firstGroupCards} 张）`,
  );

  // 刷新后偏好持久化（列表视图 + 折叠状态 + 域名分组）
  await nt.reload();
  await nt.waitForTimeout(1500);
  const afterReload = await nt.evaluate(() => ({
    viewClass: document.querySelector('#content').className,
    cards: document.querySelectorAll('.card').length,
  }));
  check('刷新后仍是列表视图', afterReload.viewClass.includes('view-list'), afterReload.viewClass);
  check('刷新后折叠保持', afterReload.cards === cardsAfter, `cards=${afterReload.cards}`);

  // 点击卡片激活对应标签
  const clicked = await nt.evaluate(() => {
    const card = document.querySelector('.card');
    const id = Number(card.getAttribute('data-id'));
    card.click();
    return id;
  });
  await nt.waitForTimeout(1500); // 等 activate-tab 往返完成
  const activeId = await nt.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.runtime.sendMessage({ type: 'get-state' }, (res) => {
          const active = res && res.tabs && res.tabs.find((t) => t.active);
          resolve(active ? active.id : null);
        }),
      ),
  );
  check('点击卡片激活对应标签', activeId === clicked, `clicked=${clicked} active=${activeId}`);

  // ---- 功能分类分组 ----
  await nt.click('[data-grouping="functional"]');
  await nt.waitForTimeout(300);
  const catInfo = await nt.evaluate(() => ({
    groups: [...document.querySelectorAll('.glabel')].map((n) => n.textContent.trim()),
    cards: document.querySelectorAll('.card').length,
  }));
  check('切换到功能分类', catInfo.groups.includes('开发'), `groups=${catInfo.groups.join(',')}`);
  check('未收录站点归「未分类」', catInfo.groups.includes('未分类'), `groups=${catInfo.groups.join(',')}`);
  check('功能视图卡片完整', catInfo.cards === baseInfo.cards, `cards=${catInfo.cards}`);

  const openCatPickerOn = async (groupKey) => {
    await nt.evaluate((key) => {
      const card = document.querySelector(`.group[data-key="${key}"] .card`);
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }));
    }, groupKey);
    await nt.waitForTimeout(200);
    await nt.click('[data-ctx="categorize"]');
    await nt.waitForTimeout(200);
  };
  const countIn = (key) =>
    nt.evaluate((k) => document.querySelectorAll(`.group[data-key="${k}"] .card`).length, key);

  // ① 归类：未分类 → 开发（example.com 未收录于内置表，先在未分类组）
  const before = { dev: await countIn('开发'), uncat: await countIn('未分类') };
  await openCatPickerOn('未分类');
  await nt.click('.ctx-item[data-cat="开发"]');
  await nt.waitForTimeout(300);
  const after = { dev: await countIn('开发'), uncat: await countIn('未分类') };
  check('右键归类生效（未分类 → 开发）', after.dev === before.dev + 1 && after.uncat === before.uncat - 1, JSON.stringify({ before, after }));

  // ② 取消归属：开发 → 未分类
  await openCatPickerOn('开发');
  await nt.click('.ctx-item[data-cat="未分类"]');
  await nt.waitForTimeout(300);
  const back = { dev: await countIn('开发'), uncat: await countIn('未分类') };
  check('取消归属生效（开发 → 未分类）', back.dev === before.dev && back.uncat === before.uncat, JSON.stringify(back));

  // ③ 新建分类：输入名称 + 回车（顺带回归「菜单内输入框不被全局键盘导航劫持」）
  await openCatPickerOn('未分类');
  await nt.fill('#new-cat', '工作');
  await nt.press('#new-cat', 'Enter');
  await nt.waitForTimeout(400);
  const created = {
    work: await countIn('工作'),
    uncat: await countIn('未分类'),
    groups: await nt.evaluate(() => [...document.querySelectorAll('.glabel')].map((n) => n.textContent.trim())),
  };
  check('新建分类并归属生效', created.work === 1 && created.uncat === before.uncat - 1, JSON.stringify(created));

  // ④ 刷新后归属与新建分类全部保留（tabCategories 持久化）
  await nt.reload();
  await nt.waitForTimeout(1500);
  const persisted = await nt.evaluate(() => ({
    functional: document.querySelector('[data-grouping="functional"]').classList.contains('active'),
    work: document.querySelectorAll('.group[data-key="工作"] .card').length,
    uncat: document.querySelectorAll('.group[data-key="未分类"] .card').length,
  }));
  check('刷新后仍为功能分类', persisted.functional, JSON.stringify(persisted));
  check('刷新后归类与新建分类保留', persisted.work === 1 && persisted.uncat === before.uncat - 1, JSON.stringify(persisted));

  // 页面报错汇总
  check('快捷访问页无报错', errors.length === 0, errors.slice(0, 5).join(' | '));

  await context.close();
  fs.rmSync(PROFILE, { recursive: true, force: true }); // 不留 profile 垃圾
  if (failures > 0) {
    console.error(`\n✗ ${failures} 项断言失败`);
    process.exit(1);
  }
  console.log('\n✓ 全部通过');
}

main().catch((e) => {
  console.error('E2E FAILED:', e);
  process.exit(1);
});