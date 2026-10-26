/**
 * 取正文。
 *
 * 这个页面有付费墙：被墙挡住时正文节点会从页面里消失。
 * 但首次加载时正文是完整渲染的，另外 ld+json 里也有一份 articleBody。
 *
 * 实测两者并不一致：articleBody 会缺正文最前面的段落
 * （那篇小说的 articleBody 直接从第二段 "Maureen remembered..." 开始，
 * 真正的首段 "Rossi's Auto Repair..." 只存在于页面 DOM 里，音频却照念）。
 * ld+json 的 description 也不可靠，那只是给搜索引擎/分享用的摘录引文。
 *
 * 所以这里以页面 DOM 为准：取「长段落最多」的容器当正文容器，它天然包含
 * 第一段；只有 DOM 里拿不到正文（已被墙挡掉）时才退回 articleBody。
 * 付费墙摘节点的时机不确定，调用方应在页面刚打开时就把结果缓存下来
 * （见 index.ts 的捕获逻辑）。
 */

export type Article = {
  title: string;
  paragraphs: string[];
  /** 正文来自哪里：页面 DOM 还是 ld+json。用于排查取数问题。 */
  source: 'dom' | 'jsonld';
};

/** 单段超过这个字数就在句子边界再切一刀，否则渲染出来是一大坨。 */
const MAX_PARAGRAPH_CHARS = 900;
/** articleBody 短于这个长度基本是摘要，不是全文。 */
const MIN_BODY_CHARS = 200;
/** 选正文容器时，「像样的段落」的门槛。 */
const LONG_PARAGRAPH_CHARS = 80;
/** 容器里至少有这么多长段落、这么多字符，才认为它是正文容器（而不是侧栏或页脚）。 */
const MIN_DOM_PARAGRAPHS = 5;
const MIN_DOM_CHARS = 1200;

export function extractArticle(doc: Document): Article | null {
  const title = titleOf(doc);
  const fromDom = paragraphsFromDom(doc);

  const body = findArticleBody(doc);
  const fromLd = body && body.length >= MIN_BODY_CHARS ? buildParagraphs(body) : [];

  // DOM 看起来像全文时以 DOM 为准（它包含 articleBody 缺的首段）。
  // 若 DOM 明显比 articleBody 少，或和 articleBody 根本对不上（侧栏、页脚），就不用它。
  if (
    fromDom.length >= MIN_DOM_PARAGRAPHS &&
    fromDom.length * 2 >= fromLd.length &&
    sameArticle(fromDom, fromLd)
  ) {
    return { title, paragraphs: fromDom, source: 'dom' };
  }

  if (fromLd.length > 0) return { title, paragraphs: fromLd, source: 'jsonld' };

  if (fromDom.length > 0) return { title, paragraphs: fromDom, source: 'dom' };
  return null;
}

/* ---------------- 页面正文 ---------------- */

/**
 * 页面段落和 articleBody 是不是同一篇文章。
 * 只要有一段的前 60 个字符能在 articleBody 里找到，就算同一篇；
 * 侧栏卡片、页脚文字对不上，会在这里被挡掉。
 */
function sameArticle(fromDom: string[], fromLd: string[]): boolean {
  if (fromLd.length === 0) return true;

  const ldText = normalizeForCompare(fromLd.join(' '));
  return fromDom.some((text) => {
    const prefix = normalizeForCompare(text).slice(0, 60);
    return prefix.length >= 40 && ldText.includes(prefix);
  });
}

function normalizeForCompare(text: string): string {
  // 引号直接去掉：页面用弯引号、结构化数据里可能用直引号，留着就对不上
  return text
    .replace(/[“”‘’'"«»]/g, '')
    .replace(/[—–]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function paragraphsFromDom(doc: Document): string[] {
  const container = findBodyContainer(doc);
  const scope: ParentNode = container ?? doc;

  const raw: string[] = [];
  for (const p of scope.querySelectorAll('p')) {
    const text = cleanText(p.textContent);
    if (text.length === 0) continue;
    if (isChromeText(text)) continue;
    // 没找到正文容器时只能扫全页，这时短句多半是导航/按钮文字，丢掉
    if (!container && text.length < LONG_PARAGRAPH_CHARS) continue;
    raw.push(text);
  }
  return chunkParagraphs(raw);
}

/**
 * 正文容器 = 子树里长段落最多的元素，同分时取更深的那个。
 *
 * 注意不能只数「直接父元素」：页面组件常把每个 <p> 各包一层 <div>，
 * 那样每个父元素都只有 1 段，反而会选中侧栏卡片列表。所以沿祖先链
 * 累加每段长段落，取计数最大的那一层；排除 html/body，否则整页文本
 * 永远「最多」。
 */
function findBodyContainer(doc: Document): Element | null {
  const counts = new Map<Element, { count: number; chars: number }>();

  for (const p of doc.querySelectorAll('p')) {
    const length = cleanText(p.textContent).length;
    if (length < LONG_PARAGRAPH_CHARS) continue;

    let node = p.parentElement;
    while (node && node !== doc.body && node !== doc.documentElement) {
      const entry = counts.get(node) ?? { count: 0, chars: 0 };
      entry.count += 1;
      entry.chars += length;
      counts.set(node, entry);
      node = node.parentElement;
    }
  }

  let best: Element | null = null;
  let bestCount = 0;
  let bestDepth = -1;
  for (const [element, entry] of counts) {
    if (entry.count < MIN_DOM_PARAGRAPHS || entry.chars < MIN_DOM_CHARS) continue;
    const depth = depthOf(element);
    if (entry.count > bestCount || (entry.count === bestCount && depth > bestDepth)) {
      best = element;
      bestCount = entry.count;
      bestDepth = depth;
    }
  }
  if (best) return best;

  for (const selector of ['article', 'main']) {
    const scope = doc.querySelector(selector);
    if (!scope) continue;
    const count = Array.from(scope.querySelectorAll('p')).filter(
      (p) => cleanText(p.textContent).length >= LONG_PARAGRAPH_CHARS,
    ).length;
    if (count >= MIN_DOM_PARAGRAPHS && totalChars(scope) >= MIN_DOM_CHARS) return scope;
  }
  return null;
}

function depthOf(element: Element): number {
  let depth = 0;
  let node: Element | null = element;
  while (node) {
    depth += 1;
    node = node.parentElement;
  }
  return depth;
}

function totalChars(scope: Element): number {
  let total = 0;
  for (const p of scope.querySelectorAll('p')) {
    total += cleanText(p.textContent).length;
  }
  return total;
}

/** 图注、署名这类页面附属文字，不是正文。 */
function isChromeText(text: string): boolean {
  return /^(photograph|illustration|image|video|credit)\b/i.test(text);
}

/* ---------------- 结构化数据 ---------------- */

function findArticleBody(doc: Document): string | null {
  return findLdString(doc, 'articleBody', MIN_BODY_CHARS);
}

function findLdString(doc: Document, key: string, minLength: number): string | null {
  const nodes = doc.querySelectorAll('script[type="application/ld+json"]');
  for (const node of nodes) {
    const raw = node.textContent;
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const hit = deepFindString(parsed, key, minLength);
    if (hit) return hit;
  }
  return null;
}

/** ld+json 的形态不固定（可能是对象、数组、或 @graph），所以递归找字段。 */
function deepFindString(node: unknown, key: string, minLength: number): string | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = deepFindString(item, key, minLength);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== 'object' || node === null) return null;

  const record = node as Record<string, unknown>;
  const direct = record[key];
  if (typeof direct === 'string' && direct.trim().length >= minLength) return direct;

  for (const child of Object.values(record)) {
    const hit = deepFindString(child, key, minLength);
    if (hit) return hit;
  }
  return null;
}

function titleOf(doc: Document): string {
  const headline = findLdString(doc, 'headline', 1);
  if (headline) return headline.trim();
  return (doc.title || '').replace(/\s*\|\s*The New Yorker\s*$/i, '').trim();
}

/* ---------------- 分段 ---------------- */

function cleanText(text: string | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function buildParagraphs(body: string): string[] {
  const raw = body
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  return chunkParagraphs(raw);
}

/** 长段在句子边界切开，保证每段不超过 MAX_PARAGRAPH_CHARS。 */
function chunkParagraphs(paragraphs: string[]): string[] {
  const out: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= MAX_PARAGRAPH_CHARS) {
      out.push(para);
      continue;
    }
    let buf = '';
    for (const sentence of splitForChunking(para)) {
      if (buf.length > 0 && buf.length + sentence.length > MAX_PARAGRAPH_CHARS) {
        out.push(buf);
        buf = '';
      }
      buf = buf.length > 0 ? `${buf} ${sentence}` : sentence;
    }
    if (buf.length > 0) out.push(buf);
  }
  return out;
}

function splitForChunking(text: string): string[] {
  const pieces = text.split(/(?<=[.!?…]["'”’)\]]*)\s+/);
  return pieces.map((s) => s.trim()).filter((s) => s.length > 0);
}
