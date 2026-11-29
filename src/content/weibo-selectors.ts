/**
 * 微博的 DOM 选择器。与 X 的 selectors.ts 一一对应，但两侧完全独立 ——
 * 微博是 Vue + CSS Module，类名在构建时被哈希（`Feed_wrap_1kHmT` 这种），
 * 所以只能靠「属性名 / 少量稳定的字体图标类名」定位，并按优先级逐个尝试。
 *
 * 取数完全不依赖 DOM（走 likelist 接口），DOM 只用于取消赞阶段的「找到按钮点它」
 * 与「确认状态翻转」。哪个候选真命中了由 diag 快照回报，第一次真机跑完即可删掉没用的候选。
 */

import { stripTruncationMarker } from '../shared/weibo-parse';

/** 卡片根节点的候选，按优先级。微博的卡片根带 `mid`（数字主键）属性，个别版本是 `data-mid`。 */
export const CARD_SELECTORS = ['div[mid]', 'div[data-mid]', 'article[mid]'] as const;

/** 卡片内「赞」按钮的候选，按优先级：旧版用 action-type，新版用 woo-* 类名。 */
export const LIKE_BUTTON_SELECTORS = [
  '[action-type="like"]',
  '.woo-like-main',
  '[class*="woo-font--like"]',
] as const;

/**
 * 状态判据之「标题文案」。这是唯一与语言绑定的信号，所以放最后兜底：
 * 一旦抓包确认真实的类名标记，就应该把它降级成注释里的备选。
 */
export const LIKED_TITLES = ['已赞', '取消赞', '已喜欢', 'Liked', 'Unlike'] as const;
export const UNLIKED_TITLES = ['赞', '点赞', '喜欢', 'Like'] as const;

/** 状态判据之「类名标记」。待抓包校准的一小张表，认不出就返回 unknown（照样会去点）。 */
const LIKED_CLASS_TOKENS = ['like_fill', 'woo-like-main--on', 'woo-like--active', 'W_icon_like_on'];
const UNLIKED_CLASS_TOKENS = ['like_line', 'woo-like-main--off', 'W_icon_like'];

export type LikeState = 'liked' | 'unliked' | 'unknown';

/** 卡片根节点上的 id。微博的 mid 是纯数字串，非数字一律当作不认识。 */
export function cardIdOf(card: Element): string | null {
  const raw = card.getAttribute('mid') ?? card.getAttribute('data-mid') ?? '';
  return /^\d+$/.test(raw) ? raw : null;
}

/**
 * 卡片内的赞按钮。逐个候选尝试，第一个能命中的就用它。
 * `[class*="woo-font--like"]` 命中的是图标 <i>，要往上找到可点击的祖先。
 */
export function findLikeButton(card: Element): HTMLElement | null {
  for (const sel of LIKE_BUTTON_SELECTORS) {
    const hit = card.querySelector(sel);
    if (!(hit instanceof HTMLElement)) continue;
    if (hit.tagName === 'BUTTON' || hit.tagName === 'A') return hit;
    const clickable = hit.closest('button, a, [role="button"]');
    return clickable instanceof HTMLElement ? clickable : hit;
  }
  return null;
}

/** 判断一个赞按钮当前是「已赞」还是「未赞」。判不出来返回 unknown —— 调用方按「可以点」处理。 */
export function likeStateOf(btn: Element): LikeState {
  const title = (btn.getAttribute('title') ?? btn.getAttribute('aria-label') ?? '').trim();
  if ((LIKED_TITLES as readonly string[]).includes(title)) return 'liked';
  if ((UNLIKED_TITLES as readonly string[]).includes(title)) return 'unliked';

  const cls = btn.className;
  if (typeof cls === 'string' && cls) {
    if (LIKED_CLASS_TOKENS.some((t) => cls.includes(t))) return 'liked';
    if (UNLIKED_CLASS_TOKENS.some((t) => cls.includes(t))) return 'unliked';
  }
  return 'unknown';
}

/** 当前挂载的卡片。同一个 mid 出现多次时只留最外层那个（文档顺序里先出现的）。 */
export function feedCards(): Array<{ id: string; card: HTMLElement }> {
  const out: Array<{ id: string; card: HTMLElement }> = [];
  const seen = new Set<string>();
  for (const node of document.querySelectorAll(CARD_SELECTORS.join(','))) {
    const id = cardIdOf(node);
    if (!id || seen.has(id)) continue;
    if (!(node instanceof HTMLElement)) continue;
    seen.add(id);
    out.push({ id, card: node });
  }
  return out;
}

/* ---------------- 滚动 ---------------- */

/**
 * 点赞页在多数版本里就是文档流滚动；若首张卡片有个明显的可滚动祖先，就用它。
 * 微博偶有把 feed 放进内层滚动容器的版本，这条兜底能省掉一次改版适配。
 * 返回 null 表示「没有内层容器，滚 window」。
 */
export function scrollContainer(): HTMLElement | null {
  const card = document.querySelector(CARD_SELECTORS.join(','));
  let node: Element | null = card?.parentElement ?? null;
  while (node instanceof HTMLElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (/(auto|scroll)/.test(overflowY) && node.scrollHeight - node.clientHeight > 200) return node;
    node = node.parentElement;
  }
  return null;
}

export function docHeight(): number {
  const c = scrollContainer();
  return c ? c.scrollHeight : document.documentElement.scrollHeight;
}

export function scrollToTop(): void {
  const c = scrollContainer();
  if (c) c.scrollTop = 0;
  else window.scrollTo({ top: 0, behavior: 'auto' });
}

export function scrollByViewport(fraction = 0.9): void {
  const c = scrollContainer();
  if (c) c.scrollTop += Math.round(c.clientHeight * fraction);
  else window.scrollBy({ top: Math.round(window.innerHeight * fraction), behavior: 'auto' });
}

export function scrollToBottom(): void {
  const c = scrollContainer();
  if (c) c.scrollTop = c.scrollHeight;
  else window.scrollTo({ top: docHeight(), behavior: 'auto' });
}

/** 错误横幅文案。与 X 一样用整段精确匹配，避免误伤正文里出现「重试」的微博。 */
export const WB_ERROR_BANNER_TEXTS = [
  '加载失败',
  '出错了',
  '网络异常',
  '操作频繁',
  '系统繁忙',
  '请稍后重试',
] as const;

/* ---------------- 长文「展开全文」 ---------------- */

/**
 * 展开按钮的候选，按优先级：旧版用 action-type，新版是带 expand/unfold 字样的类名。
 * 真机实测（2026-09）控件是 `<span class="expand">展开</span>`，所以：
 *   - 不能写死 `<a>` —— 它是 span；
 *   - `[class~="expand"]` 精确匹配（不会误配 `_expandedWrapper_1xyz` 那种哈希类名），排在前；
 *   - `[class*="expand"]` 只作最后兜底，命中的可能是包裹层，靠下面的长度护栏跳过。
 */
export const EXPAND_BUTTON_SELECTORS = [
  '[action-type="fl_unfold"]',
  '[class~="expand"]',
  '[class*="unfold"]',
  '[class*="expand"]',
] as const;

/** 宽松类名选择器可能命中外层包裹节点（`_expandedWrapper_1xyz`），自身文本一长就不是按钮。 */
const LOOSE_LABEL_MAX_CHARS = 12;

/** 兜底的文案判据。只认「整段等于其中一项」的短文本，避免误点正文里出现「全文」二字的正文块。 */
export const EXPAND_TEXTS = ['展开全文', '全文', '展开', '阅读全文', '查看更多', '显示更多'] as const;

/**
 * 卡片内「展开全文」按钮。微博的长文在列表里只给截断文本 + 一个展开控件，
 * 点它页面自己会去请求全文接口 —— 我们只借这一下点击，不自己发请求。
 */
export function findExpandButton(card: Element): HTMLElement | null {
  for (const sel of EXPAND_BUTTON_SELECTORS) {
    const hit = card.querySelector(sel);
    if (!(hit instanceof HTMLElement)) continue;
    // 宽松类名可能命中的是包裹层（自身文本就是整段正文），点它没有任何意义
    if (sel.includes('class*=') && (hit.textContent ?? '').trim().length > LOOSE_LABEL_MAX_CHARS) {
      continue;
    }
    if (hit.tagName === 'A' || hit.tagName === 'BUTTON') return hit;
    const clickable = hit.closest('a, button, [role="button"]');
    return clickable instanceof HTMLElement ? clickable : hit;
  }

  // 文案兜底：只在「短文本」里找，防止把整段正文当成按钮。
  // 取最后一个命中 —— 展开控件永远挂在正文尾巴上，而卡片里可能还有别的「查看更多」。
  const hits: HTMLElement[] = [];
  for (const node of card.querySelectorAll('a, button, span, div, [role="button"]')) {
    if (!(node instanceof HTMLElement)) continue;
    const text = (node.textContent ?? '').trim();
    if (!text || text.length > 8) continue;
    const mark = `${text}|${node.getAttribute('title') ?? ''}|${node.getAttribute('aria-label') ?? ''}`;
    if (!(EXPAND_TEXTS as readonly string[]).some((t) => mark.includes(t))) continue;
    hits.push(node);
  }
  if (hits.length === 0) return null;

  const clickable = hits.filter(
    (n) => n.tagName === 'A' || n.tagName === 'BUTTON' || n.getAttribute('role') === 'button',
  );
  const pool = clickable.length > 0 ? clickable : hits;
  return pool[pool.length - 1] ?? null;
}

/**
 * 正文节点的候选。DOM 兜底时只取正文，不要把作者名 / 计数一起抓进来。
 * `[class*="wbtext"]` 排最前：真机（2026-09）正文容器是 `_wbtext_1h76l_19` 这种哈希类名，
 * 而末尾的 `[class*="text"]` 太宽，可能先命中带有计数 / 作者名的外层包装节点。
 */
export const TEXT_SELECTORS = [
  '[class*="wbtext"]',
  '[node-type="feed_list_content_full"]',
  '[node-type="feed_list_content"]',
  '.WB_text',
  '[class*="detail_wbtext"]',
  '[class*="text"]',
] as const;

/**
 * 读卡片当前渲染出来的正文。用于「展开了但没抓到接口响应」时的兜底 ——
 * 展开成功后节点里的文本必然比截断版长，长度对比就是判据。
 *
 * 一个正文节点都没认出来时返回空串：宁可保留接口给的截断正文，
 * 也不要把作者名 / 转发数当成正文拼进去写进 md。
 */
export function cardTextOf(card: Element): string {
  for (const sel of TEXT_SELECTORS) {
    const node = card.querySelector(sel);
    if (!node) continue;
    // 零宽空格是微博塞在截断处的占位符，先清掉再判空
    const raw = (node.textContent ?? '').replace(/[\u200B\s]+/g, ' ').trim();
    // 与接口侧同一套判据：尾巴上挂着展开控件文案的，摘掉（含「展开」/「收起」这种裸文案）
    const withoutMarker = stripTruncationMarker(raw).text;
    const clean = withoutMarker.replace(/\s*(?:收起|展开)\s*$/, '').trim();
    if (clean) return clean;
  }
  return '';
}