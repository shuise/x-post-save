import type { TweetLite } from './types';

/** 日期一律用本地时区，因为用户在 X 界面上看到的就是本地时间。 */
export const TIME_ZONE = 'Asia/Shanghai';
/** Asia/Shanghai 无夏令时，偏移固定。 */
export const TZ_OFFSET = '+08:00';

export const CHECK_FILE = '.bee-check';
/** X 点赞页路径。任务页要用它定位标签页，内容脚本要用它判断当前页，放这里避免两处硬编码。 */
export const LIKES_PAGE_PATH = '/i/history/likes';
/**
 * 文字卡片应用。
 * 它没有 URL 参数入口（文本只来自自己的 localStorage 或那个受控 textarea），
 * 所以选中文字要靠 chrome.storage 交接给内容脚本，塞不进地址栏。
 */
export const CARD_APP_URL = 'https://note-card-mauve.vercel.app/';
/** 拼音注音小助手（tjsky 开源的单文件纯前端工具）。同样没有传文本的 URL 参数，URL 上只有版本选择。 */
export const PINYIN_APP_URL = 'https://pinyin-annotator.tjsky.net/pinyin';

/** service worker 写入、目标页内容脚本读取后删除的交接 key。 */
export const CARD_TEXT_KEY = 'pendingCardText';
export const PINYIN_TEXT_KEY = 'pendingPinyinText';
export const BEE_DIR = '_bee';
/** 所有推文的附件统一放在这一个目录下，文件名带推文 ID 前缀避免互相覆盖。 */
export const ASSETS_DIR = 'assets';
export const LEDGER_FILE = 'ledger.json';
export const REPORT_FILE = 'report.json';
export const SKIP_FILE = 'skipped.md';
export const UNPARSED_FILE = 'unparsed.json';
/** md 文件名（去掉扩展名后）的最大长度，按码点算，避免截断代理对。 */
const MD_BASE_MAX = 60;

const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function part(parts: Intl.DateTimeFormatPart[], type: string): string {
  return parts.find((p) => p.type === type)?.value ?? '';
}

/** 'YYYY-MM-DD'（Asia/Shanghai） */
export function localDateStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '0000-00-00';
  const p = dateFmt.formatToParts(d);
  return `${part(p, 'year')}-${part(p, 'month')}-${part(p, 'day')}`;
}

/** '2024-03-11T18:03:12+08:00' */
export function localIsoWithOffset(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = timeFmt.formatToParts(d);
  const date = localDateStamp(iso);
  return `${date}T${part(p, 'hour')}:${part(p, 'minute')}:${part(p, 'second')}${TZ_OFFSET}`;
}

/**
 * md 文件名的主体：推文正文的第一段非空文本。
 *
 * 用白名单过滤 —— 只保留字母、数字、空白、下划线和连字符，
 * 其余（emoji、`/ \ : * ? " < > |`、各种标点）一律换成空格。
 * 这样既不会出现路径分隔符，也不会有 macOS 上 HFS/NFC 与 Finder 显示成 `:` 的问题。
 */
export function mdBaseName(tweet: Pick<TweetLite, 'id' | 'createdAt' | 'text'>): string {
  const first = tweet.text.split('\n').find((l) => l.trim().length > 0) ?? '';
  const cleaned = first
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .replace(/[\s_]+/g, ' ')
    .trim();
  const capped = [...cleaned].slice(0, MD_BASE_MAX).join('').trim();
  // 正文为空、或整段被过滤空，就退回「日期_推文ID」，绝不产生无名文件。
  return capped.length > 0 ? capped : `${localDateStamp(tweet.createdAt)}_${tweet.id}`;
}

/**
 * 内容分类。扩展里没有模型可用，只能靠本地关键词命中推文正文。
 * 数组顺序即优先级：一条推文同时命中多个分类时，归入靠前的那个。
 */
export const CATEGORIES = ['敦煌', '帕米尔', '瓦罕', '乐器', '演奏', '书信', '数学'] as const;
export type Category = (typeof CATEGORIES)[number];

/** 拉丁关键词一律小写，匹配时整体转小写。中文关键词取具体词，避免单字误伤（如「信」「阮」「笛」）。 */
const CATEGORY_KEYWORDS: Record<Category, readonly string[]> = {
  敦煌: [
    '敦煌', '莫高窟', '千佛洞', '鸣沙山', '月牙泉', '藏经洞', '敦煌学', '敦煌研究院',
    'dunhuang', 'mogao',
  ],
  帕米尔: [
    '帕米尔', '帕米爾', '葱岭', '慕士塔格', '喀喇昆仑', '喀喇崑崙', '红其拉甫', '塔什库尔干',
    'pamir', 'muztagh', 'karakoram',
  ],
  瓦罕: ['瓦罕', '瓦汗', '瓦罕走廊', 'wakhan'],
  乐器: [
    '乐器', '琵琶', '古琴', '古筝', '二胡', '马头琴', '冬不拉', '热瓦普', '都塔尔', '艾捷克',
    '萨塔尔', '弹拨尔', '箜篌', '唢呐', '洞箫', '长笛', '竹笛', '羌笛', '笛子', '扬琴', '手鼓',
    '达甫', '三弦', '中阮', '钢琴', '小提琴', '大提琴', '吉他', '竖琴', '乌德琴', 'instrument',
  ],
  演奏: [
    '演奏', '弹奏', '独奏', '合奏', '齐奏', '重奏', '吹奏', '弹唱', '木卡姆', '音乐会', '演唱会',
    '交响', '乐队', 'recital', 'concert', 'performance',
  ],
  书信: [
    '书信', '信札', '信笺', '信函', '信件', '手札', '尺牍', '尺牘', '家书', '书简', '来函',
    '回函', '一封信', 'letter', 'letters', 'correspondence',
  ],
  // 「几何」「积分」「证明」「方程」这些单独用会误伤（人生几何、会员积分、事实证明、方程式赛车），
  // 所以只收带限定词的写法；数学家名字倒是干净的高置信词。
  数学: [
    '数学', '数论', '拓扑', '代数', '几何学', '平面几何', '立体几何', '解析几何', '微分几何',
    '代数几何', '微积分', '导数', '矩阵', '向量', '定理', '猜想', '素数', '质数', '不等式',
    '组合数学', '图论', '群论', '范畴论', '集合论', '概率论', '数理统计', '分形', '数学归纳法',
    '反证法', '欧拉', '黎曼', '哥德尔', '希尔伯特', '庞加莱', '拉马努金',
    'math', 'maths', 'mathematics', 'theorem', 'conjecture', 'topology', 'algebra', 'geometry',
    'calculus', 'euler', 'riemann', 'gauss', 'ramanujan', 'hilbert', 'poincare', 'godel', 'leibniz',
  ],
};

/** 命中的分类；一个都不命中返回 null，调用方不加前缀。 */
export function classify(text: string): Category | null {
  const hay = text.toLowerCase();
  for (const category of CATEGORIES) {
    if (CATEGORY_KEYWORDS[category].some((kw) => hay.includes(kw))) return category;
  }
  return null;
}

/**
 * md 文件名：`{分类}-{正文第一段话}.md`，没命中分类就是 `{正文第一段话}.md`。
 * 撞车时补推文 ID —— 推文 ID 全局唯一，所以补完一定不冲突。
 * `taken` 是本次运行已占用的文件名集合，调用方负责维护。
 */
export function mdFileName(
  tweet: Pick<TweetLite, 'id' | 'createdAt' | 'text'>,
  taken: ReadonlySet<string>,
): string {
  const category = classify(tweet.text);
  const stem = category ? `${category}-${mdBaseName(tweet)}` : mdBaseName(tweet);
  const first = `${stem}.md`;
  return taken.has(first) ? `${stem}_${tweet.id}.md` : first;
}

/** assets/ 下的文件名：推文 ID + 序号 + 扩展名。共用目录，必须带 ID 前缀。 */
export function mediaFileName(tweetId: string, index: number, ext: string): string {
  return `${tweetId}_${index + 1}.${ext}`;
}

export function posterFileName(tweetId: string, index: number, ext: string): string {
  return `${tweetId}_${index + 1}_poster.${ext}`;
}

/**
 * X 的附件基名：取 md 文件名（去掉 .md），再删掉所有非字母/数字字符。
 * 例：「敦煌-莫高窟的壁画.md」→「敦煌莫高窟的壁画」。
 */
export function compactMediaBase(mdName: string): string {
  return mdName.replace(/\.md$/i, '').replace(/[^\p{L}\p{N}]/gu, '');
}

/** X 的附件名：基名 + 序号，序号直接紧跟文件名。 */
export function compactMediaFileName(base: string, index: number, ext: string): string {
  return `${base}${index + 1}.${ext}`;
}

/** X 的封面名：与视频共用序号，后缀 poster。 */
export function compactPosterFileName(base: string, index: number, ext: string): string {
  return `${base}${index + 1}poster.${ext}`;
}

export function extFromUrl(url: string, fallback = 'jpg'): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').pop() ?? '';
    const m = /\.([A-Za-z0-9]{2,5})$/.exec(last);
    if (m?.[1]) return m[1].toLowerCase();
    const fmt = u.searchParams.get('format');
    if (fmt && /^[A-Za-z0-9]{2,5}$/.test(fmt)) return fmt.toLowerCase();
  } catch {
    /* URL 不合法时走 fallback */
  }
  return fallback;
}

export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}