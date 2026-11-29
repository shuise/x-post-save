/**
 * 把列表里被折叠的推文正文补全。
 *
 * X 的 Likes 接口有时只给 280 字以内的截断正文（note_tweet 没带回来），
 * 页面上表现为正文末尾有个「显示更多 / Show more」，点一下才展开。
 * 截断的正文写进 md 就是残缺的，所以在入队前必须先展开、再把 DOM 里的
 * 全文回填到 TweetLite。
 *
 * 只做「点页面上的按钮」这一件事：不自己发请求，不伪造参数，站点改版时
 * 最差也只是找不到按钮（保持截断），不会把扫描搞崩。
 * 纯 DOM 操作，放在独立文件里，不影响解析与取消赞逻辑。
 */

import type { TweetLite } from '../shared/types';
import { sleep } from '../shared/util';
import { SEL } from './selectors';

/** 每批最多展开几条，避免把扫描节奏拖死。 */
const MAX_PER_BATCH = 4;
/** 单条等待展开的上限。本地展开几十毫秒；需要补请求时留够一次往返。 */
const EXPAND_TIMEOUT_MS = 1500;
const POLL_MS = 60;
/** 「显示更多」按钮的文案兜底（中文 / 英文界面）。 */
const SHOW_MORE_TEXTS = ['显示更多', 'Show more'];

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

function textOf(article: HTMLElement): string {
  const node = article.querySelector(SEL.text);
  return (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function showMoreButton(article: HTMLElement): HTMLElement | null {
  const direct = article.querySelector(SEL.showMore);
  if (direct instanceof HTMLElement) return direct;

  // 兜底只认按钮类元素：<a> 可能是跳详情页的链接，点了会把扫描带离点赞页
  for (const node of article.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    const label = (node.textContent ?? '').trim();
    if (SHOW_MORE_TEXTS.includes(label)) return node;
  }
  return null;
}

/** 等正文变长；按钮消失也视为展开完成。 */
async function waitForLongerText(article: HTMLElement, before: string): Promise<string> {
  let best = before;
  const deadline = Date.now() + EXPAND_TIMEOUT_MS;

  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (!article.isConnected) break;

    const now = textOf(article);
    if (now.length > best.length) best = now;
    if (best.length > before.length && !showMoreButton(article)) break;
  }
  return best;
}

/**
 * 就地补全 tweets 里被折叠的正文。返回实际补全的条数。
 * 找不到对应 article（已滚出视口）时跳过，保留原来的截断正文。
 */
export async function expandTruncatedTweets(tweets: TweetLite[]): Promise<number> {
  const targets = tweets.filter((t) => t.maybeTruncated).slice(0, MAX_PER_BATCH);
  let expanded = 0;

  for (const tweet of targets) {
    const article = articleOf(tweet.id);
    if (!article) continue;

    const before = textOf(article);
    const button = showMoreButton(article);
    if (button) button.click();
    const after = button ? await waitForLongerText(article, before) : before;
    const candidate = after.length > before.length ? after : before;

    // 只有确实比接口给的正文更长才替换，避免把「显示更多」这类控件文字写进正文
    if (candidate.length > tweet.text.replace(/\s+/g, ' ').trim().length) {
      tweet.text = candidate;
      tweet.maybeTruncated = false;
      expanded += 1;
    }
  }

  return expanded;
}
