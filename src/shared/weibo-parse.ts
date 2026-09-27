import { extFromUrl } from './paths';
import { parseTwitterDate } from './tweet-parse';
import type { MediaItem, TweetAuthor, TweetKind, TweetLite, VideoVariant } from './types';

/**
 * 微博站点的取数与解析。与 X 的 tweet-parse.ts 一一对应，但两侧完全不共享代码 ——
 * 微博的响应形状（`data.list[]` + 中文 HTML 正文 + sinaimg CDN）与 X 毫无关系，
 * 强行抽象只会让两边都难改。
 *
 * 所有字段访问都走 ?? 兜底：微博接口的字段随时可能被裁，认不出来的结构进 unparsed，
 * dump 到 _bee/unparsed.json，改版时能立刻定位。
 *
 * 本文件既是解析器，也承担微博站点包内部的"协议"职责（MAIN ↔ ISOLATED 的 window 消息）。
 */
type Json = any;

/* ------------------------------------------------------------------ *
 * 站点包内部协议（MAIN world ↔ ISOLATED world，window.postMessage）
 * ------------------------------------------------------------------ */

/**
 * 端点种类。名称与 X 的 EndpointKind 保持同一套语义（likes / unfavorite），
 * 但不复用 X 的 matchEndpoint —— X 那边一行都不能改，改版风险也各不相同。
 */
export type WeiboEndpointKind = 'list' | 'unlike' | 'longtext';

/** 微博的点赞列表接口路径。P0 抓包已确认的形态：/ajax/statuses/likelist */
const LIST_PATH_RE = /\/ajax\/statuses\/likelist$/i;
/**
 * 长文正文接口。列表响应里的 text 是截断版，点「展开全文」时页面自己会去请求这个端点，
 * 把全文取回来 —— 我们只监听页面这次请求的响应，不自己构造请求（不伪造鉴权头）。
 *
 * 路径写法按「历史上出现过的形态」全部收进来：`/ajax/` 与老的 `/aj/`、`/v2/`，
 * 中间可能夹一层模块名（`statuses` / `mblog` / `statuses_ext`），末尾是 longtext / long_text。
 * 过窄的正则会让整条链路静默失效（点了展开但一个响应都没搬运回来），所以这里宁可放宽。
 */
const LONGTEXT_PATH_RE = /\/(?:ajax|aj|v2)\/(?:[\w-]+\/)*long_?text$/i;
/**
 * 取消赞端点。真实路径由 P0 抓包定标，在拿到样本之前先把微博历史上出现过的几种
 * 写法全部收进来（`/ajax/` 与老的 `/aj/`、`statuses/setlike` 与 `destructive_unlike`、
 * `like/destructive_unlike`）—— 宁可多认一个路径，也不要因为认不出而拿不到确认信号。
 * 认不出来时不会静默失效：会打日志，且 DOM 侧的「已赞 → 未赞」翻转仍可作旁证。
 */
const UNLIKE_PATH_RE =
  /(?:\/ajax|\/aj)\/(?:statuses\/(?:unlike|destructive_unlike|setlike)|like\/destructive_unlike)$/i;

function pathOf(url: string): string {
  const s = String(url || '');
  const q = s.indexOf('?');
  return q >= 0 ? s.slice(0, q) : s;
}

export function matchWeiboEndpoint(url: string): WeiboEndpointKind | null {
  const path = pathOf(url);
  if (LIST_PATH_RE.test(path)) return 'list';
  if (LONGTEXT_PATH_RE.test(path)) return 'longtext';
  if (UNLIKE_PATH_RE.test(path)) return 'unlike';
  return null;
}

/**
 * 从 URL 的 query 里取 status id。长文接口把 id 放在 query（`?id=…`）而不是 body，
 * 所以用它来把响应和某条微博对上。
 */
export function weiboQueryId(url: string): string | null {
  try {
    const u = new URL(url, 'https://weibo.com');
    return u.searchParams.get('id') ?? u.searchParams.get('mid') ?? null;
  } catch {
    return null;
  }
}

/** 全文正文可能被包在几层 `data` 里，逐层下钻找「看起来是长文正文」的字段。 */
const LONGTEXT_FIELDS = [
  'longTextContent',
  'long_text_content',
  'longText',
  'longtext',
  'content',
] as const;

function pickLongtext(node: unknown): string | null {
  let cur: Json = node;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    for (const f of LONGTEXT_FIELDS) {
      if (nonEmpty(cur[f])) return String(cur[f]);
    }
    cur = cur.data;
  }
  return null;
}

/** 长文响应里认出来的顶层/内层键名，认不出正文时把它 dump 出来定位（站点改版的第一手证据）。 */
export function longtextKeys(data: unknown): string[] {
  const d = data as Json;
  const out: string[] = [];
  let cur: Json = d;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const prefix = depth === 0 ? 'root' : `${'data.'.repeat(depth).slice(0, -1)}`;
    for (const k of Object.keys(cur).slice(0, 20)) out.push(`${prefix}.${k}`);
    cur = cur.data;
  }
  return out.slice(0, 24);
}

/**
 * 长文接口的正文。微博把全文放在 `data.longTextContent`（带 HTML），
 * 不同版本还见过 `long_text_content` / `longText` / 多层 `data.data`，一并兼容。
 * 返回 null = 这条响应里没有可用正文，调用方应保留截断文本并走 DOM 兜底。
 */
export function parseLongtext(
  data: unknown,
  fallbackId: string,
): { id: string; text: string } | null {
  const d = data as Json;
  const raw = pickLongtext(d);
  if (!raw) return null;

  const inner = (d?.data && typeof d.data === 'object' ? d.data : d) as Json;
  const id = String(inner?.id ?? inner?.mid ?? inner?.mblogid ?? d?.id ?? fallbackId ?? '');
  if (!id) return null;

  const text = stripWeiboHtml(raw).trim();
  return text ? { id, text } : null;
}

/** 取消赞请求体里取 mid。微博的 ajax 多数是 form-encoded，也可能是 JSON。 */
export function weiboIdFromBody(body: unknown): string | null {
  if (typeof body === 'string') {
    const form = /(?:^|&)(?:id|mid|ids)=([^&]+)/.exec(body);
    if (form?.[1]) return decodeURIComponent(form[1]);
    try {
      return weiboIdFromBody(JSON.parse(body) as unknown);
    } catch {
      return null;
    }
  }
  if (typeof body === 'object' && body !== null) {
    const b = body as Json;
    const v = b.id ?? b.mid ?? b.ids ?? b.idstr;
    return v === undefined || v === null ? null : String(v);
  }
  return null;
}

export type WeiboListPayload = {
  url: string;
  httpStatus: number;
  pageKey: string;
  /** 原始 status 数组，不在这里裁剪 —— 解析放在 isolated world，认不出的结构才好 dump */
  list: unknown[];
  /** 该响应里是否还有下一页的信号 */
  hasMore: boolean;
};

export type WeiboUnlikeResult = {
  /** 站点内的裸 id（mid） */
  id: string;
  ok: boolean;
  httpStatus: number;
  bodyCode?: number;
  bodyPreview?: string;
};

/** 微博站点包自己的 window 消息命名空间：type 一律带 `wb_` 前缀，与 X 的消息不会互相误认。 */
export type WeiboWindowMsg =
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_hello';
      version: number;
      hasFetchPatch: boolean;
      hasXhrPatch: boolean;
    }
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_tap_ack';
      enabled: boolean;
      wantEndpoints: string[];
      hasFetchPatch: boolean;
    }
  | { __bee: 1; from: 'main'; type: 'wb_list_payload'; payload: WeiboListPayload }
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_longtext_payload';
      /** text 为空串 = 这次响应里没拿到全文，isolated 侧应立刻走 DOM 兜底而不是干等超时 */
      payload: { id: string; text: string; httpStatus: number };
    }
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_longtext_unparsed';
      /** 认不出全文时的顶层键名 dump —— 站点改版时这是唯一的第一手证据 */
      payload: { url: string; httpStatus: number; id: string; keys: string[] };
    }
  | { __bee: 1; from: 'main'; type: 'wb_unlike_result'; payload: WeiboUnlikeResult }
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_sighting';
      payload: { total: number; lists: number; unlikes: number };
    }
  | {
      __bee: 1;
      from: 'main';
      type: 'wb_list_unparsed';
      payload: { url: string; httpStatus: number; keys: string[] };
    }
  | { __bee: 1; from: 'iso'; type: 'wb_set_tap'; enabled: boolean; wantEndpoints: WeiboEndpointKind[] }
  | { __bee: 1; from: 'iso'; type: 'wb_hello_ack'; version: number };

export function isWeiboWindowMsg(d: unknown): d is WeiboWindowMsg {
  if (typeof d !== 'object' || d === null) return false;
  const m = d as Record<string, unknown>;
  if (m.__bee !== 1) return false;
  if (m.from !== 'main' && m.from !== 'iso') return false;
  return typeof m.type === 'string' && m.type.startsWith('wb_');
}

/* ------------------------------------------------------------------ *
 * 列表响应
 * ------------------------------------------------------------------ */

/**
 * 从响应体里取出 status 数组。微博把列表放在 `data.list`，
 * 但历史上也出现过 `data.statuses` / 直接 `list` 的形态，一并兼容。
 * 返回 null 表示「结构不认识」—— 由调用方 dump 顶层键。
 */
export function extractWeiboList(data: unknown): unknown[] | null {
  const d = data as Json;
  for (const root of [d?.data, d]) {
    if (!root || typeof root !== 'object') continue;
    for (const key of ['list', 'statuses', 'status_list', 'items']) {
      const v = (root as Json)[key];
      if (Array.isArray(v)) return v as unknown[];
    }
  }
  return null;
}

/** 该页之后是否还可能继续。判据只有「本页有没有条目」—— 到底的那一页是空数组。 */
export function weiboHasMore(data: unknown): boolean {
  return (extractWeiboList(data) ?? []).length > 0;
}

/**
 * 响应级幂等 key：路径 + page/since_id。
 * 同一次响应被重复搬运（页面重试、我们重复 patch）时用它去重。
 * 用固定 base 解析，避免依赖 location（离线探针里也能跑）。
 */
export function weiboPageKey(url: string): string {
  let path = pathOf(url);
  let key = '';
  try {
    const u = new URL(url, 'https://weibo.com');
    path = u.pathname;
    key =
      u.searchParams.get('page') ??
      u.searchParams.get('since_id') ??
      u.searchParams.get('max_id') ??
      '';
  } catch {
    /* URL 不合法时退回原始路径 */
  }
  return `${path}:${key || 'top'}`;
}

export type WeiboParseOutcome = {
  posts: TweetLite[];
  /** 已删除 / 不可见 */
  unavailable: number;
  /** 认不出来的条目骨架 */
  unparsed: Array<{ reason: string; keys?: string[] }>;
};

export function parseWeiboList(
  list: unknown[],
  pageKey: string,
  capturedAt: string,
): WeiboParseOutcome {
  const out: WeiboParseOutcome = { posts: [], unavailable: 0, unparsed: [] };

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      out.unparsed.push({ reason: 'not_object' });
      continue;
    }
    const r = raw as Json;
    // 被删/不可见的微博在列表里是占位对象
    if (r.deleted === true || r.visible === false || r.deleted === '1') {
      out.unavailable++;
      continue;
    }
    const post = buildWeiboPost(r, pageKey, capturedAt);
    if (!post) {
      out.unparsed.push({ reason: 'no_id_or_user', keys: Object.keys(r).slice(0, 24) });
      continue;
    }
    out.posts.push(post);
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * 单条微博
 * ------------------------------------------------------------------ */

export function buildWeiboPost(raw: Json, pageKey: string, capturedAt: string): TweetLite | null {
  const id = weiboIdOf(raw);
  if (!id) return null;

  const author = extractAuthor(raw.user);
  // 列表里偶尔混入占位对象：拿到 id 却没有 user。这种条目写不出 md 标题，也定位不到作者，直接丢弃。
  if (!author.id && !author.handle) return null;

  const retweeted = raw.retweeted_status ?? raw.retweetedStatus ?? null;
  const kind: TweetKind = retweeted ? 'retweet' : 'original';

  const createdRaw = String(raw.created_at ?? '');
  const parsed = parseTwitterDate(createdRaw);
  const createdAt = (parsed ?? new Date(0)).toISOString();

  const text = weiboTextOf(raw, retweeted);
  const trunc = truncationOf(raw, text);

  return {
    id,
    createdAt,
    createdAtRaw: createdRaw,
    text: trunc.text,
    isLongForm: raw.isLongText === true,
    maybeTruncated: trunc.truncated,
    url: postUrlOf(author.id, author.handle, raw),
    author,
    metrics: {
      likes: num(raw.attitudes_count ?? raw.like_count),
      retweets: num(raw.reposts_count),
      replies: num(raw.comments_count),
      quotes: 0,
    },
    kind,
    media: extractMedia(raw, retweeted),
    source: { pageKey, capturedAt },
    site: 'weibo',
  };
}

/**
 * 尾巴上的展开控件文案。P0 真机实测控件是 `<span class="expand">展开</span>` ——
 * 剥掉 HTML 之后「展开」两个字会留在正文尾巴上，所以裸的「展开」必须收进来
 * （只收「展开全文」这类长文案的话，截断判据永远不命中、整条展开链路压根不会启动）。
 * 展开成功后同一个位置会变成「收起」，一并摘掉。
 */
const EXPAND_MARKER_TAIL_RE = /(?:展开全文|阅读全文|查看全文|查看更多|展开|收起|全文|更多)\s*$/;
/**
 * 控件文案紧邻前面的截断痕迹：省略号或零宽空格。
 * 真机的截断长这样：`…并不给人一种歌 &ZeroWidthSpace;×3 ...<span>展开</span>`。
 */
const TRUNCATION_TRACE_RE = /(?:\.{3}|…|\u200B)\s*$/;
/** 截断的尾巴标记。 */
const TRUNCATED_TAIL_RE = /(?:\.{3}|…)$/;
/** 只有够长的正文才用「省略号结尾」判截断，否则正常句子的省略号会误伤。 */
const TRUNCATED_MIN_LEN = 60;

/**
 * 从正文尾巴上摘掉展开控件文案（含它前面的零宽空格）。
 *
 * 必须是「控件文案」+「紧邻前面有截断痕迹」两个条件同时成立才算数 ——
 * 只看文案的话，「请阅读全文」「想了解更多」这种正常结尾会被误摘两个字。
 * 导出让 DOM 兜底（weibo-selectors 的 cardTextOf）复用同一份判据，两边不留两套正则。
 */
export function stripTruncationMarker(text: string): { text: string; marked: boolean } {
  const marker = EXPAND_MARKER_TAIL_RE.exec(text)?.[0] ?? '';
  if (!marker) return { text, marked: false };

  const head = text.slice(0, text.length - marker.length);
  if (!TRUNCATION_TRACE_RE.test(head)) return { text, marked: false };

  // 只清尾巴上的零宽空格与空白：省略号保留 —— 它本身就是「这里被截断了」的诚实标记
  return { text: head.replace(/[\u200B\s]+$/, '').trim(), marked: true };
}

/**
 * 判定「正文是不是被截断了」，并把截断痕迹（尾巴上的展开控件文案）从正文里摘掉。
 *
 * 三个信号，任一成立即算截断：
 *   1. 尾巴上是展开控件文案、且紧邻前面有截断痕迹 —— 真机最可靠的信号，
 *      且不依赖接口给不给 `isLongText`（likelist 并不一定给这个字段）；
 *   2. 接口明确给了 `isLongText: true`；
 *   3. 足够长的正文以 `...` / `…` 结尾（阈值用来避免把「今天真开心…」这种正常结尾误判）。
 * 只要列表响应里已经带出 `longTextContent` 全文，就不算截断。
 */
function truncationOf(raw: Json, text: string): { text: string; truncated: boolean } {
  if (nonEmpty(raw.longTextContent)) return { text, truncated: false };

  const stripped = stripTruncationMarker(text);
  // 零宽空格是微博的排版填充（截断处要塞三个），出现在正文任何位置都是脏字符。
  // 注意：只能在标记判据跑完之后清 —— 它是判据里的截断痕迹之一。
  const clean = stripped.text.replace(/\u200B/g, '');

  return {
    text: clean,
    truncated:
      stripped.marked ||
      raw.isLongText === true ||
      (clean.length >= TRUNCATED_MIN_LEN && TRUNCATED_TAIL_RE.test(clean)),
  };
}

/** 微博的三套 id：mid/id 是数字主键（DOM 与接口都用它），mblogid 是 base62 短链 id。 */
function weiboIdOf(raw: Json): string {
  const v = raw.mid ?? raw.idstr ?? raw.id;
  return v === undefined || v === null ? '' : String(v);
}

/** 原文地址。优先 mblogid（微博的短链形态），没有就退回数字 id。 */
function postUrlOf(authorId: string, handle: string, raw: Json): string {
  const shortId = nonEmpty(raw.mblogid) ? String(raw.mblogid) : weiboIdOf(raw);
  return `https://weibo.com/${authorId || handle}/${shortId}`;
}

function extractAuthor(user: Json): TweetAuthor {
  const u = user ?? {};
  const handle = String(u.screen_name ?? '');
  const name = String(u.name ?? handle);
  const id = String(u.idstr ?? u.id ?? '');
  const avatar = u.avatar_large ?? u.avatar_hd ?? u.profile_image_url ?? u.avatar;
  return {
    id,
    name,
    handle,
    ...(typeof avatar === 'string' && avatar ? { avatar: httpsUrl(avatar) } : {}),
    ...(u.verified === true || u.verified_type >= 0 ? { verified: true } : {}),
  };
}

/**
 * 正文。
 * `text_raw` 是纯文本（最干净）；`text` 是带 HTML 的版本，需要剥标签。
 * 转发：微博的展示就是「转发语 //@原作者：原文」，这里照样拼进去，让 md 自成一体。
 */
function weiboTextOf(raw: Json, retweeted: Json): string {
  const own = nonEmpty(raw.longTextContent)
    ? stripWeiboHtml(String(raw.longTextContent))
    : nonEmpty(raw.text_raw)
      ? String(raw.text_raw)
      : stripWeiboHtml(String(raw.text ?? ''));

  if (!retweeted) return own.trim();

  const originAuthor = String(retweeted.user?.screen_name ?? '');
  const originText = nonEmpty(retweeted.text_raw)
    ? String(retweeted.text_raw)
    : stripWeiboHtml(String(retweeted.text ?? ''));

  const quoted = `//@${originAuthor}：${originText.trim()}`;
  return `${own.trim()}\n\n${quoted}`.trim();
}

/** 微博正文里的 HTML：表情是 <img alt="[doge]">，@ 与链接是 <a>，换行是 <br>。 */
export function stripWeiboHtml(html: string): string {
  return html
    .replace(/<img[^>]*alt=["']([^"']*)["'][^>]*>/gi, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeChar(parseInt(dec, 10)))
    // 微博在截断处塞的是零宽空格（`&ZeroWidthSpace;` 或 `&#8203;`）。它是排版占位，
    // 留着会变成 md 里看不见但真实存在的脏字符，直接清掉。
    .replace(/&ZeroWidthSpace;/gi, '')
    .replace(/\u200B/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function safeChar(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/* ------------------------------------------------------------------ *
 * 媒体
 * ------------------------------------------------------------------ */

/** sinaimg 的尺寸段。原图统一用 `large`。 */
const IMG_SIZE_SEGMENT_RE =
  /^\/(?:thumb(?:nail)?\d*|small|bmiddle|mw\d+|orj\d+|wap\d+|crop(?:\.\d+){3}|square|slide|thumbnail)\//i;

/** 把 CDN 的缩略图地址改写成原图地址；认不出来就原样返回。 */
export function originalImageUrl(url: string): string {
  const abs = httpsUrl(url);
  try {
    const u = new URL(abs);
    if (!/sinaimg\.cn$/i.test(u.hostname) && !/weibo\.cn$/i.test(u.hostname)) return abs;
    if (IMG_SIZE_SEGMENT_RE.test(u.pathname)) {
      u.pathname = u.pathname.replace(IMG_SIZE_SEGMENT_RE, '/large/');
    }
    return u.toString();
  } catch {
    return abs;
  }
}

/** 微博返回的媒体地址常见 `//host/...` 与 `http://` 两种前缀，统一成 https。 */
export function httpsUrl(url: string): string {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  return s.replace(/^http:\/\//i, 'https://');
}

function extractMedia(raw: Json, retweeted: Json): MediaItem[] {
  // 转发时媒体属于原微博（外层只有转发语），与 X 的处理保持一致。
  const host = retweeted ?? raw;
  const items: MediaItem[] = [];
  const seen = new Set<string>();

  const pics = Array.isArray(host?.pics) ? (host.pics as Json[]) : [];
  for (const pic of pics) {
    const raw_url = pic?.large?.url ?? pic?.url ?? pic?.pic_big ?? '';
    if (!nonEmpty(raw_url)) continue;
    const url = originalImageUrl(String(raw_url));
    if (seen.has(url)) continue;
    seen.add(url);
    items.push({ kind: 'photo', url, ext: extFromUrl(url, 'jpg') });
  }

  const video = extractVideo(host);
  if (video) items.push(video);

  return items;
}

/** 视频：page_info.media_info 里的多个码率候选，挑最好的一个 mp4；只有 m3u8 时走 HLS。 */
function extractVideo(raw: Json): MediaItem | null {
  const pageInfo = raw?.page_info ?? raw?.pageInfo;
  if (!pageInfo) return null;

  const info = pageInfo.media_info ?? pageInfo.mediaInfo ?? {};
  const type = String(pageInfo.type ?? info.media_type ?? '');

  const candidates = [
    info.mp4_1080p_mp4,
    info.mp4_720p_mp4,
    info.mp4_hd_url,
    info.stream_url_hd,
    info.stream_url,
    info.mp4_sd_url,
  ]
    .filter((u: unknown): u is string => nonEmpty(u))
    .map((u: string) => httpsUrl(u));

  const mp4Url = candidates.find((u: string) => /\.mp4(\?|$)/i.test(u)) ?? candidates[0];
  const hlsUrl = candidates.find((u: string) => /\.m3u8(\?|$)/i.test(u))
    ?? (nonEmpty(info.hls_url) ? httpsUrl(String(info.hls_url)) : undefined)
    ?? (nonEmpty(pageInfo.stream_url) && /\.m3u8/i.test(String(pageInfo.stream_url))
      ? httpsUrl(String(pageInfo.stream_url))
      : undefined);

  const isVideo = type === 'video' || Boolean(info.stream_url) || candidates.length > 0;
  if (!isVideo) return null;

  const poster = coverOf(pageInfo, info);
  const seconds = Number(info.duration ?? pageInfo.duration ?? NaN);
  const durationMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;

  const mp4: VideoVariant | undefined =
    mp4Url && !/\.m3u8(\?|$)/i.test(mp4Url) ? { url: mp4Url, bitrate: 0 } : undefined;

  if (!mp4 && !hlsUrl) return null;

  return {
    kind: 'video',
    ...(mp4 ? { mp4 } : {}),
    ...(hlsUrl ? { hls: hlsUrl } : {}),
    ...(poster ? { poster } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function coverOf(pageInfo: Json, info: Json): string | undefined {
  const raw =
    info.cover_image ??
    pageInfo.page_pic?.url ??
    pageInfo.big_pic_info?.pic_big?.url ??
    pageInfo.page_pic_info?.pic_basic?.url;
  return nonEmpty(raw) ? originalImageUrl(String(raw)) : undefined;
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}