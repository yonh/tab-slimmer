/**
 * lib/categories.ts — 功能分类（站点分类表 + 手动覆盖）
 *
 * v2 数据模型（ADR-0003）：内置常见站点分类小表；用户在快捷访问页把任意 host
 * 改归任意分类或新建分类，覆盖映射持久化到 browser.storage.local 的
 * `tabCategories`（仅快捷访问页消费，background 不感知）。
 * 与域名分组同构：分类只是「渲染维度」，不改变标签本身。
 */

/** 内置分类小表：精确 host → 分类名（未收录的 host 归「未分类」） */
export const BUILTIN_CATEGORIES: Record<string, string> = {
  // 开发
  'github.com': '开发',
  'gitlab.com': '开发',
  'stackoverflow.com': '开发',
  'developer.mozilla.org': '开发',
  'npmjs.com': '开发',
  'vercel.com': '开发',
  'codesandbox.io': '开发',
  'w3schools.com': '开发',
  // 设计
  'figma.com': '设计',
  'dribbble.com': '设计',
  'behance.net': '设计',
  // 视频
  'youtube.com': '视频',
  'bilibili.com': '视频',
  'vimeo.com': '视频',
  'twitch.tv': '视频',
  'netflix.com': '视频',
  'youku.com': '视频',
  'iqiyi.com': '视频',
  // 社交
  'x.com': '社交',
  'twitter.com': '社交',
  'weibo.com': '社交',
  'facebook.com': '社交',
  'instagram.com': '社交',
  'reddit.com': '社交',
  'tiktok.com': '社交',
  'douyin.com': '社交',
  'xiaohongshu.com': '社交',
  // 办公
  'notion.so': '办公',
  'feishu.cn': '办公',
  'larksuite.com': '办公',
  'trello.com': '办公',
  'slack.com': '办公',
  'atlassian.com': '办公',
  'linkedin.com': '办公',
  // 搜索
  'google.com': '搜索',
  'bing.com': '搜索',
  'baidu.com': '搜索',
  'duckduckgo.com': '搜索',
  // 购物
  'amazon.com': '购物',
  'taobao.com': '购物',
  'tmall.com': '购物',
  'jd.com': '购物',
  'pinduoduo.com': '购物',
  // 阅读
  'zhihu.com': '阅读',
  'wikipedia.org': '阅读',
  'medium.com': '阅读',
  'juejin.cn': '阅读',
  'hacker-news.org': '阅读',
  // 邮箱
  'gmail.com': '邮箱',
  'outlook.com': '邮箱',
  'mail.163.com': '邮箱',
  'qq.com': '邮箱',
  // 音乐
  'spotify.com': '音乐',
  'soundcloud.com': '音乐',
  'music.163.com': '音乐',
  // AI
  'chatgpt.com': 'AI',
  'openai.com': 'AI',
  'claude.ai': 'AI',
  'perplexity.ai': 'AI',
  'deepseek.com': 'AI',
  'kimi.moonshot.cn': 'AI',
  // 网盘
  'drive.google.com': '网盘',
  'pan.baidu.com': '网盘',
  'dropbox.com': '网盘',
};

/** 内置分类展示顺序与图标（分类顺序稳定，不随 hits 变化） */
export const BUILTIN_ORDER: { name: string; icon: string }[] = [
  { name: '开发', icon: '🛠' },
  { name: '设计', icon: '🎨' },
  { name: '办公', icon: '📋' },
  { name: '搜索', icon: '🔍' },
  { name: '阅读', icon: '📖' },
  { name: '视频', icon: '🎬' },
  { name: '音乐', icon: '🎵' },
  { name: '社交', icon: '💬' },
  { name: '购物', icon: '🛒' },
  { name: '邮箱', icon: '✉️' },
  { name: 'AI', icon: '🤖' },
  { name: '网盘', icon: '📁' },
];

export const UNCATEGORIZED = '未分类';

export const CATEGORY_STORAGE_KEY = 'tabCategories';

/** 用户覆盖映射：overrides = host → 分类名；userCategories = 用户新建的分类名 */
export interface CategoryStore {
  overrides: Record<string, string>;
  userCategories: string[];
}

/** host 的归属分类：手动覆盖 > 内置表 > 未分类 */
export function categoryOf(host: string, store: CategoryStore): string {
  if (!host) return UNCATEGORIZED;
  return store.overrides[host] ?? BUILTIN_CATEGORIES[host] ?? UNCATEGORIZED;
}

/** 分类显示图标：内置有 emoji（未分类 🗂）；用户新建的用 🏷 区分 */
export function categoryIcon(name: string): string {
  if (name === UNCATEGORIZED) return '🗂';
  return BUILTIN_ORDER.find((c) => c.name === name)?.icon ?? '🏷';
}

/** 分类列表（选择器展示顺序）：内置顺序 → 用户新建 → 未分类兜底 */
export function categoryList(store: CategoryStore): string[] {
  return [
    ...BUILTIN_ORDER.map((c) => c.name),
    ...store.userCategories.filter((n) => !BUILTIN_ORDER.some((c) => c.name === n)),
    UNCATEGORIZED,
  ];
}