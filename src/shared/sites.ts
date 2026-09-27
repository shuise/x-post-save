import { LIKES_PAGE_PATH } from './paths';

/**
 * 站点表。两站共用同一套下游链路（下载、写盘、账本、取消赞），
 * 差异全部收敛到这张表 + 各站的站点包（内容脚本 / 解析器）。
 *
 * 命名约定：新加的字段一律叫 `site`，不要叫 `source` ——
 * TweetLite 上的 `source` 已经被「响应来源（pageKey + capturedAt）」占用了。
 */

export type SiteId = 'x' | 'weibo';

export const SITE_IDS = ['x', 'weibo'] as const;

/** 微博点赞页路径形态：https://weibo.com/u/page/like/{uid} */
const WEIBO_LIKES_PATH_RE = /^\/u\/page\/like\/\d+\/?$/;

export type SiteDef = {
  id: SiteId;
  label: string;
  /** chrome.tabs.query 的匹配模式，用来找点赞页标签 */
  tabPatterns: string[];
  /** 提示文案里用的点赞页地址 */
  likesPageHint: string;
  /** 当前 location 是不是本站的点赞页 */
  isLikePage(url: string): boolean;
};

export const SITES: Record<SiteId, SiteDef> = {
  x: {
    id: 'x',
    label: 'X',
    tabPatterns: [
      `https://x.com${LIKES_PAGE_PATH}*`,
      `https://twitter.com${LIKES_PAGE_PATH}*`,
    ],
    likesPageHint: `https://x.com${LIKES_PAGE_PATH}`,
    isLikePage(url) {
      return pathOf(url) === LIKES_PAGE_PATH;
    },
  },
  weibo: {
    id: 'weibo',
    label: '微博',
    tabPatterns: ['https://weibo.com/u/page/like/*'],
    likesPageHint: 'https://weibo.com/u/page/like/{你的uid}',
    isLikePage(url) {
      return WEIBO_LIKES_PATH_RE.test(pathOf(url));
    },
  },
};

/** 取 pathname 并去掉结尾斜杠；URL 不合法时返回空串（不抛异常，调用方只做判定）。 */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname.replace(/\/$/, '');
  } catch {
    return '';
  }
}

/** 缺省来源一律视为 X —— 旧数据（账本 / 队列 / 消息）都没有这个字段。 */
export function siteOf(value: SiteId | undefined): SiteId {
  return value ?? 'x';
}

/** 按 URL 反推站点；不在表内的返回 null。 */
export function siteOfUrl(url: string): SiteId | null {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
  if (host === 'x.com' || host === 'twitter.com' || host.endsWith('.x.com')) return 'x';
  if (host === 'weibo.com' || host.endsWith('.weibo.com')) return 'weibo';
  return null;
}

const WEIBO_KEY_PREFIX = 'wb:';

/**
 * 账本主键。X 保持裸 id（兼容已有账本），微博加 `wb:` 前缀 ——
 * 两站 id 都是纯数字串，共用一个 IndexedDB store 必须有前缀才不撞。
 */
export function ledgerKey(site: SiteId, id: string): string {
  return site === 'x' ? id : `${WEIBO_KEY_PREFIX}${id}`;
}

/** 从账本主键反推站点。这是「记录属于哪一站」的唯一判据（不额外存字段，避免两处真相）。 */
export function siteOfLedgerKey(key: string): SiteId {
  return key.startsWith(WEIBO_KEY_PREFIX) ? 'weibo' : 'x';
}

/** 账本主键 → 站点内的裸 id（消息、DOM、接口里用的都是裸 id）。 */
export function bareId(key: string): string {
  return key.startsWith(WEIBO_KEY_PREFIX) ? key.slice(WEIBO_KEY_PREFIX.length) : key;
}

/**
 * assets/ 里的文件名前缀。两站混放在同一个 assets/ 下，微博加 `wb_` 避免撞名。
 * X 原样返回 id —— 附件名必须与改动前逐字一致。
 */
export function assetId(site: SiteId, id: string): string {
  return site === 'x' ? id : `wb_${id}`;
}

/** md 里渲染原文地址用。X 分支与改动前逐字一致（含 handle 为空时的双斜杠行为）。 */
export function postUrl(site: SiteId, authorId: string, handle: string, postId: string): string {
  if (site === 'weibo') return `https://weibo.com/${authorId || handle}/${postId}`;
  return `https://x.com/${handle}/status/${postId}`;
}