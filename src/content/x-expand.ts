/**
 * 把列表里被折叠的推文正文补全。
 *
 * 背景：长推（NoteTweet）在 Likes 接口里经常只给截断的 legacy.full_text，
 * 页面上表现为正文末尾一个「显示更多 / Show more」，点一下才展开。
 *
 * 这里的判据不依赖 `maybeTruncated` 标记 —— X 有些版本折叠后既不打省略号、
 * 也不置 truncated，只看标记会漏。改为：拿页面当事实来源，卡片里只要有
 * 「显示更多」就点，展开后正文变长就回填。
 *
 * 已经有 note_tweet 全文的推文直接跳过（接口给的比 DOM 更完整，还保留换行）。
 *
 * 只做「点页面上的按钮」：不自己发请求、不伪造认证头。找不到按钮就保持原样，
 * 由 md 里的截断提醒兜底，不会把扫描搞崩。
 */

import type { TweetLite } from '../shared/types';
import { sleep } from '../shared/util';
import { SEL } from './selectors';

/** 单条等待展开的上限。点击可能触发一次补请求，留够一次往返。 */
const EXPAND_TIMEOUT_MS = 2500;
/** 等卡片渲染出来的上限（响应先到、DOM 后到）。 */
const ARTICLE_WAIT_MS = 600;
/** 单批总预算，超了就放弃剩下的，避免把扫描拖停。 */
const PAYLOAD_BUDGET_MS = 15_000;
const POLL_MS = 80;
/** 「显示更多」按钮的文案兜底（中文 / 英文界面）。 */
const SHOW_MORE_TEXTS = ['显示更多', 'Show more'];
/** 展开后正文末尾可能残留的控件文字，写进 md 前去掉。 */
const TRAILING_MARKER_RE = /\s*(?:显示更多|Show more)\s*$/;

/**
 * 按推文 id 找它在页面上的 article。
 * 用「article 里第一个 time 的链接」判定：引用推文的卡片也带 time，
 * 但外层推文的 time 在 DOM 里排在前面，所以取第一个就够。
 */
function articleOf(id: string): HTMLElement | null {
  for (const article of document.querySelectorAll<HTMLElement>(SEL.tweet)) {
    const link = article.querySelector('time')?.closest('a');
    const href = link?.getAttribute('href') ?? '';
    if (href.includes(`/status/${id}`)) return article;
  }
  return null;
}

async function waitForArticle(id: string, timeout: number): Promise<HTMLElement | null> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const article = articleOf(id);
    if (article) return article;
    await sleep(POLL_MS);
  }
  return null;
}

/** 只比「有效字符数」，避免换行差异让同一段文字看起来变长了。 */
function squeezed(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 读正文。优先 innerText：它会把段落、换行保留下来，
 * 比 textContent 拼成一大坨更适合写进 md。
 */
function textOf(article: HTMLElement): string {
  const node = article.querySelector(SEL.text);
  if (!node) return '';

  const raw = node instanceof HTMLElement ? node.innerText || node.textContent || '' : node.textContent || '';
  return raw
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(TRAILING_MARKER_RE, '')
    .trim();
}

function showMoreButton(article: HTMLElement): HTMLElement | null {
  const direct = article.querySelector(SEL.showMore);
  if (direct instanceof HTMLElement) return direct;

  // 兜底：整段文本就是「显示更多」的短控件。只认可点击元素，
  // 避免误点正文里恰好包含这几个字的普通文字。
  for (const node of article.querySelectorAll<HTMLElement>('button, a, [role="button"], span, div')) {
    const label = (node.textContent ?? '').trim();
    if (label.length > 12) continue;
    if (!SHOW_MORE_TEXTS.some((t) => label === t)) continue;
    if (node.tagName === 'BUTTON' || node.tagName === 'A') return node;
    if (node.getAttribute('role') === 'button') return node;
    const clickable = node.closest('button, a, [role="button"]');
    if (clickable instanceof HTMLElement) return clickable;
  }
  return null;
}

/**
 * 点一下但拦住默认跳转：有的版本「显示更多」是 `<a href="/user/status/id">`，
 * 直接点会把点赞页导航走、扫描当场断掉。preventDefault 不影响页面的
 * React 点击处理，只挡浏览器默认行为。
 */
function safeClick(node: HTMLElement): void {
  const block = (ev: MouseEvent): void => {
    const target = ev.target;
    if (target instanceof Node && (target === node || node.contains(target))) ev.preventDefault();
  };
  document.addEventListener('click', block, true);
  try {
    node.click();
  } finally {
    window.setTimeout(() => document.removeEventListener('click', block, true), 0);
  }
}

/** 等正文变长；卡片被重渲染时按 id 重新定位。 */
async function waitForText(id: string, before: string, deadline: number): Promise<string> {
  let best = before;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const article = articleOf(id);
    if (!article) break;

    const now = textOf(article);
    if (now.length > best.length) best = now;
    // 正文已变长且按钮消失，说明展开完成
    if (best.length > before.length && !showMoreButton(article)) break;
  }
  return best;
}

/**
 * 就地补全 tweets 的正文，返回实际补全的条数。
 * 找不到卡片（已滚出视口）时跳过，保留接口给的正文。
 */
export async function expandTruncatedTweets(tweets: TweetLite[]): Promise<number> {
  const budgetEnd = Date.now() + PAYLOAD_BUDGET_MS;
  let expanded = 0;

  for (const tweet of tweets) {
    if (Date.now() > budgetEnd) break;
    // note_tweet 已经给了全文，比 DOM 更完整，不要用 DOM 覆盖
    if (tweet.isLongForm) continue;

    let article = articleOf(tweet.id);
    if (!article) {
      // 卡片还没渲染出来：只在怀疑被截断时短暂等一等
      if (!tweet.maybeTruncated) continue;
      article = await waitForArticle(tweet.id, ARTICLE_WAIT_MS);
      if (!article) continue;
    }

    const before = textOf(article);
    const current = squeezed(tweet.text);
    const button = showMoreButton(article);

    if (!button) {
      // 没有展开控件但 DOM 正文更长：说明列表里给的是短的渲染版本，用 DOM 的
      if (squeezed(before).length > current.length + 5) {
        tweet.text = before;
        tweet.maybeTruncated = false;
        expanded += 1;
      }
      continue;
    }

    safeClick(button);
    const after = await waitForText(tweet.id, before, Math.min(budgetEnd, Date.now() + EXPAND_TIMEOUT_MS));

    // 只有确实比接口给的正文长才替换，避免把控件文字或更短的 DOM 版写进去
    if (squeezed(after).length > current.length + 5) {
      tweet.text = after;
      tweet.maybeTruncated = false;
      expanded += 1;
    }
  }

  return expanded;
}
