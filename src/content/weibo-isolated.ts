import {
  BEE_NS,
  KIND,
  readUnlikePayload,
  type PageEvent,
  type RuntimeMsg,
  type UnlikePayload,
} from '../shared/protocol';
import { SITES } from '../shared/sites';
import type { TweetLite } from '../shared/types';
import { errorMessage, nowIso, randomBetween, randomDelay, sleep } from '../shared/util';
import {
  isWeiboWindowMsg,
  parseWeiboList,
  type WeiboEndpointKind,
  type WeiboListPayload,
  type WeiboUnlikeResult,
} from '../shared/weibo-parse';
import {
  WB_ERROR_BANNER_TEXTS,
  cardTextOf,
  docHeight,
  feedCards,
  findExpandButton,
  findLikeButton,
  likeStateOf,
  scrollByViewport,
  scrollContainer,
  scrollToBottom,
  scrollToTop,
} from './weibo-selectors';

/**
 * 微博 ISOLATED world 内容脚本。受信任的一侧：解析 likelist 响应、驱动滚动、
 * DOM 点击取消赞、上报错误横幅。跨域媒体下载不在这里做 —— 内容脚本的跨域请求受页面 CORS 约束。
 *
 * 与 X 的 isolated.ts 是同一套流程与同一套节流参数，但代码独立：
 * 微博的列表来自 fetch/XHR（不是 GraphQL）、滚动容器可能内嵌、取消赞只能靠 DOM 点。
 */

const BATCH_SIZE = 20;
const BATCH_INTERVAL_MS = 5000;

const SCROLL_MIN_MS = 800;
const SCROLL_MAX_MS = 1600;
/** 停止条件用「时间」而不是「轮数」：微博一页 likelist 常常要几秒才回来。 */
const SCAN_IDLE_TIMEOUT_MS = 15_000;
/** 一次响应都没抓到时的兜底上限；到点就报错，不静默结束。 */
const SCAN_NO_DATA_TIMEOUT_MS = 30_000;
/** 最近几次 likelist 原始载荷的环形缓冲，用来补回「开始扫描之前」那一页。 */
const LIST_BUFFER_MAX = 4;

/**
 * 长文展开。微博的列表接口对长文只给截断正文，必须点一次卡片上的「展开全文」，
 * 页面才会自己去请求全文 —— 我们只借这一下点击，不自己构造请求。
 * 每页/整轮都设上限：展开是串行的，不限量会让扫描被长文拖住。
 */
const EXPAND_MAX_PER_PAGE = 10;
const EXPAND_MAX_PER_SCAN = 80;
/** 等全文接口响应的上限；超时就走 DOM 兜底 */
const EXPAND_WAIT_MS = 2500;
const EXPAND_GAP_MIN_MS = 300;
const EXPAND_GAP_MAX_MS = 700;

/**
 * 取消赞的间隔比 X 更保守（微博风控更严）：2–5s。
 */
const UNLIKE_DELAY_MIN_MS = 2000;
const UNLIKE_DELAY_MAX_MS = 5000;
const UNLIKE_CONFIRM_TIMEOUT_MS = 8000;
/** 微博的按钮由 Vue 重渲染，状态翻转比 X 慢一些。 */
const UNLIKE_DOM_TIMEOUT_MS = 5000;
const UNLIKE_BUDGET_MAX = 300;
const MAX_PASSES = 3;

/* ---------------- 状态 ---------------- */

type ScanState = {
  runId: string;
  active: boolean;
  paused: boolean;
  seen: Set<string>;
  pageKeys: Set<string>;
  pending: TweetLite[];
  lastFlushAt: number;
  rawResponses: number;
  unavailable: number;
  /** 成功拿到全文的长文数 */
  expanded: number;
  /** 点了展开但没拿到全文、仍留着截断正文的条数 */
  stillTruncated: number;
  /** 被判为「可能被截断」的条数（0 = 截断根本没识别出来，问题在解析层而不在展开层） */
  longCandidates: number;
  /** 判为截断但卡片上没有展开按钮的条数 */
  longNoButton: number;
  terminated: boolean;
  generation: number;
};

type UnlikeState = {
  runId: string;
  active: boolean;
  budget: number;
  allowlist: Set<string>;
  done: number;
  unknown: number;
  rateLimitedUntil: number;
  consecutiveLimits: number;
  generation: number;
  dryRunIds: Set<string>;
};

const scan: ScanState = {
  runId: '',
  active: false,
  paused: false,
  seen: new Set(),
  pageKeys: new Set(),
  pending: [],
  lastFlushAt: 0,
  rawResponses: 0,
  unavailable: 0,
  expanded: 0,
  stillTruncated: 0,
  longCandidates: 0,
  longNoButton: 0,
  terminated: false,
  generation: 0,
};

const unlike: UnlikeState = {
  runId: '',
  active: false,
  budget: UNLIKE_BUDGET_MAX,
  allowlist: new Set(),
  done: 0,
  unknown: 0,
  rateLimitedUntil: 0,
  consecutiveLimits: 0,
  generation: 0,
  dryRunIds: new Set(),
};

/** 等待取消赞接口确认的回调，按微博 mid 索引。 */
const pendingConfirm = new Map<string, (r: { ok: boolean; reason?: string }) => void>();

/** 等待全文接口响应的回调，按微博 mid 索引。 */
const pendingLongtext = new Map<string, (text: string | null) => void>();
/**
 * 当前正在等全文的那一条。展开是串行的，所以同一时刻至多一个等待者；
 * 长文接口的 id 可能是 mblogid、我们手上是 mid，对不上号时靠它兜住（否则全文白丢）。
 */
let awaitingLongtext: { id: string; finish: (text: string | null) => void } | null = null;
/** 长文响应 id 与等待项对不上的次数（诊断用：它不为 0 说明微博换了 id 体系）。 */
let longIdMismatch = 0;
/** 全文接口命中限流后的冷却截止时间：冷却期内不再点展开。 */
let expandBlockedUntil = 0;
/**
 * 展开是串行且有序的：一页推文先全部展开、再进待发批次，
 * 这样 BATCH 里带的就一定是全文，不需要事后补发更新（协议里没有「更新正文」这种消息）。
 */
let expandChain: Promise<void> = Promise.resolve();

let mainWorldReady = false;
let firstUnparsedLogged = false;

/** MAIN world 的 wb_set_tap 回执。收不到回执 = patch 没装上 = 一定扫不到数据。 */
let tapAcked = false;
let tapArmedAt = 0;
let tapWarned = false;
let tapTimer: number | null = null;

/** 最近几次 likelist 原始载荷，含「开始扫描之前」页面自己发的那一次。 */
type ListBufferItem = { pageKey: string; payload: WeiboListPayload };
const listBuffer: ListBufferItem[] = [];
let listBufferPath = '';

/** 观测计数：页面发了多少命中端点的请求 / 多少 likelist。 */
let seenTotal = 0;
let seenLists = 0;
let noListWarned = false;

/** MAIN world 报来的、认不出结构的响应，最终写进 unparsed.json。 */
const unparsedLists: unknown[] = [];

/* ---------------- 与 service worker 的通信 ---------------- */

const outbox: RuntimeMsg[] = [];
let draining = false;

function emit(msg: RuntimeMsg): void {
  outbox.push(msg);
  void drain();
}

function emitPageEvent(
  runId: string,
  event: PageEvent,
  detail?: string,
  data?: Record<string, unknown>,
): void {
  emit({
    v: 1,
    kind: KIND.PAGE_EVENT,
    runId,
    event,
    ...(detail !== undefined ? { detail } : {}),
    ...(data !== undefined ? { data } : {}),
  });
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (outbox.length > 0) {
      const msg = outbox[0];
      if (!msg) break;
      let attempts = 0;
      // service worker 可能在空闲时被回收，发送失败就退避重试
      for (;;) {
        try {
          await chrome.runtime.sendMessage(msg);
          outbox.shift();
          break;
        } catch {
          attempts++;
          if (attempts >= 20) {
            console.warn('[小蜜蜂] 消息发送失败，已丢弃一条', msg.kind);
            outbox.shift();
            break;
          }
          await sleep(Math.min(1000 * attempts, 5000));
        }
      }
    }
  } finally {
    draining = false;
  }
}

/* ---------------- 与 MAIN world 的通信 ---------------- */

/** 只在需要时才让 MAIN world 去读响应体，平时不打扰页面。 */
function setTap(enabled: boolean, wantEndpoints: WeiboEndpointKind[]): void {
  tapArmedAt = Date.now();
  try {
    window.postMessage(
      { [BEE_NS]: 1, from: 'iso', type: 'wb_set_tap', enabled, wantEndpoints },
      location.origin,
    );
  } catch {
    /* ignore */
  }
}

/**
 * 反复重发 wb_set_tap 直到收到回执。
 * postMessage 是「发了就没了」的，MAIN world 脚本若因任何原因没装上监听，
 * 这一侧的取数会永久为空而毫无提示 —— 所以必须确认。
 */
function armTap(enabled: boolean, wantEndpoints: WeiboEndpointKind[]): void {
  setTap(enabled, wantEndpoints);
  if (tapTimer !== null) return;

  tapTimer = window.setInterval(() => {
    if (tapAcked) return;
    if (Date.now() - tapArmedAt > 20_000) {
      if (!tapWarned) {
        tapWarned = true;
        console.warn('[小蜜蜂] MAIN world 未回应 set_tap，取数不可用（可尝试刷新页面）');
        emitPageEvent(scan.runId, 'fatal', '注入脚本未就绪，请刷新微博页面后重试');
      }
      return;
    }
    setTap(enabled, wantEndpoints);
  }, 2000);
}

/* ---------------- likelist 原始载荷缓冲 ---------------- */

/**
 * 进点赞页时页面自己要的第一页是最新的那一页，而它发生在用户点「开始扫描」之前。
 * 微博只在滚动时才继续发请求，所以那一页不缓冲就永远拿不到了。
 */
function bufferList(payload: WeiboListPayload): void {
  const path = location.pathname.replace(/\/$/, '');
  if (path !== listBufferPath) {
    listBuffer.length = 0;
    listBufferPath = path;
  }
  if (!isOnLikesPage()) return;
  if (listBuffer.some((b) => b.pageKey === payload.pageKey)) return;

  listBuffer.push({ pageKey: payload.pageKey, payload });
  if (listBuffer.length > LIST_BUFFER_MAX) listBuffer.shift();
}

/** 开始扫描时把缓冲里的载荷按原顺序补进来。 */
function drainListBuffer(): void {
  if (listBuffer.length === 0) return;
  const items = listBuffer.splice(0, listBuffer.length);
  for (const item of items) handleListPayload(item.payload);
}

function flushBatch(force = false): void {
  if (!scan.active && !force) return;
  if (scan.pending.length === 0) return;
  const due = force || scan.pending.length >= BATCH_SIZE || Date.now() - scan.lastFlushAt >= BATCH_INTERVAL_MS;
  if (!due) return;

  const tweets = scan.pending.splice(0, scan.pending.length);
  scan.lastFlushAt = Date.now();
  emit({
    v: 1,
    kind: KIND.BATCH,
    runId: scan.runId,
    pageKey: tweets[0]?.source.pageKey ?? 'unknown',
    tweets,
    rawCount: scan.rawResponses,
  });
}

/* ---------------- 长文展开 ---------------- */

function waitForLongtext(id: string): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (text: string | null) => {
      if (pendingLongtext.get(id) === finish) pendingLongtext.delete(id);
      if (awaitingLongtext?.id === id) awaitingLongtext = null;
      window.clearTimeout(timer);
      resolve(text);
    };
    const timer = window.setTimeout(() => finish(null), EXPAND_WAIT_MS);
    pendingLongtext.set(id, finish);
    awaitingLongtext = { id, finish };
  });
}

function handleLongtextPayload(payload: { id: string; text: string; httpStatus: number }): void {
  // 全文接口自己也会被限流：命中就冷却一段时间，别再接着点展开。
  if (payload.httpStatus === 429) expandBlockedUntil = Date.now() + 30_000;

  const byId = pendingLongtext.get(payload.id);
  if (byId) {
    // 空正文是「这次响应里没拿到全文」的明确信号，交给调用方走 DOM 兜底，不干等超时。
    byId(payload.text || null);
    return;
  }

  // id 对不上：微博长文接口的 id 可能是 mblogid，而我们手上是 mid，两边对不上号。
  // 展开是串行的（同一时刻至多一个等待者），所以直接认给当前这一条，别让全文白丢。
  if (awaitingLongtext) {
    longIdMismatch++;
    console.info(
      `[小蜜蜂] 长文响应 id=${payload.id} 与等待中的 ${awaitingLongtext.id} 不一致，按当前展开项采纳`,
    );
    awaitingLongtext.finish(payload.text || null);
  }
}

/**
 * 展开这一页里「正文可能被截断」的条目。
 * 顺序：找卡片 → 登记等待 → 点按钮 → 等全文接口响应 → 拿不到就退回读 DOM。
 * 卡片已被虚拟滚动卸载的条目直接放弃，保留截断文本与 maybeTruncated 标记。
 */
async function expandLongPosts(
  posts: TweetLite[],
  generation: number,
  cards: Map<string, HTMLElement>,
): Promise<void> {
  const targets = posts.filter((p) => p.maybeTruncated);
  scan.longCandidates += targets.length;
  if (targets.length === 0) return;

  let handled = 0;

  for (const post of targets) {
    if (!scan.active || scan.generation !== generation) return;
    if (handled >= EXPAND_MAX_PER_PAGE || scan.expanded >= EXPAND_MAX_PER_SCAN) break;
    if (Date.now() < expandBlockedUntil) break;

    // 优先用当前 DOM 里的卡片（重渲染会换节点），退回调用那一刻抓到的引用
    const card = liveCardOf(post.id) ?? cards.get(post.id) ?? null;
    if (!card) continue;

    const button = findExpandButton(card);
    // 没有展开按钮 = 列表里给的已经是全文（或这版没有长文截断），不用动它
    if (!button) {
      scan.longNoButton++;
      continue;
    }
    // 已从文档里摘掉的按钮点不出页面的请求，别白等一次超时
    if (!button.isConnected) {
      scan.longNoButton++;
      continue;
    }

    const waiter = waitForLongtext(post.id);
    clickWithoutNavigate(button);
    handled++;

    const full = await waiter;
    if (full) {
      post.text = full;
      post.maybeTruncated = false;
      scan.expanded++;
    } else {
      // 页面没走接口（或响应结构又变了）时退回 DOM：展开后的正文节点必然比截断版长。
      // 重新取一次卡片 —— 页面展开后往往重渲染，点击前那个节点可能已经被换掉了。
      const fresh = liveCardOf(post.id) ?? card;
      const domText = cardTextOf(fresh);
      // 但必须确认读到的确实是同一条正文 —— 否则可能抓到作者名/计数那种更长的无关节点。
      const samePost = domText.includes(post.text.slice(0, 20));
      if (samePost && domText.length > post.text.length) {
        post.text = domText;
        post.maybeTruncated = false;
        scan.expanded++;
      } else {
        scan.stillTruncated++;
      }
    }

    await randomDelay(EXPAND_GAP_MIN_MS, EXPAND_GAP_MAX_MS);
  }
}

/** 当前还挂在文档里的那张卡片。 */
function liveCardOf(id: string): HTMLElement | null {
  for (const c of feedCards()) {
    if (c.id === id) return c.card;
  }
  return null;
}

/**
 * 点展开按钮，但不让它把当前页导航走。
 * 微博不同版本里，展开控件可能是真的 `<a href="/uid/mblogid">` —— 直接点会跳到详情页，
 * 扫描当场断掉（页面都换了）。点之前把 href 换成空锚点：`preventDefault` 挡不住
 * 页面自己的默认导航，改 href 才挡得住；点完也不用还原，卡片随后就会被重新渲染。
 */
function clickWithoutNavigate(button: HTMLElement): void {
  const original = button.tagName === 'A' ? button.getAttribute('href') : null;
  const navigates = !!original && !/^javascript:/i.test(original) && original !== '#';
  if (navigates) button.setAttribute('href', 'javascript:void(0)');
  button.click();
}

/**
 * 排进待发批次：长文先展开、再入库，这样 BATCH 里带的就是全文 ——
 * 协议里没有「更新正文」这种消息，事后补发会被账本当成已处理而丢掉。
 *
 * 卡片引用在这里「同步」抓一份：展开队列是异步的，等轮到它时扫描循环
 * 很可能已经又滚了一屏，把这批卡片虚拟滚动卸载掉了。
 */
function queuePosts(posts: TweetLite[], generation: number): void {
  if (posts.length === 0) return;
  const cards = new Map(feedCards().map((c) => [c.id, c.card]));

  expandChain = expandChain
    .then(() => expandLongPosts(posts, generation, cards))
    .then(() => {
      if (scan.generation !== generation) return;
      for (const post of posts) {
        if (scan.seen.has(post.id)) continue;
        scan.seen.add(post.id);
        scan.pending.push(post);
      }
      flushBatch();
    })
    .catch((err) => console.warn('[小蜜蜂] 展开长文失败（已忽略）', err));
}

function handleListPayload(payload: WeiboListPayload): void {
  if (!scan.active) return;

  // 响应级幂等：同一次响应被重复搬运时跳过
  if (scan.pageKeys.has(payload.pageKey)) return;
  scan.pageKeys.add(payload.pageKey);
  scan.rawResponses++;

  // 空列表 = 到底了。微博的 likelist 到底时返回空数组，没有另外的结束信号。
  if (!payload.hasMore) scan.terminated = true;

  const outcome = parseWeiboList(payload.list, payload.pageKey, nowIso());
  scan.unavailable += outcome.unavailable;

  if (outcome.unparsed.length > 0 && !firstUnparsedLogged) {
    firstUnparsedLogged = true;
    console.warn('[小蜜蜂] 出现无法识别的微博结构，已记录：', outcome.unparsed.slice(0, 3));
    emitPageEvent(scan.runId, 'fatal', '解析结构异常', {
      unparsed: outcome.unparsed.slice(0, 10),
    });
  }

  // 长文要先展开再入库，所以这里交给串行的展开队列，由它负责入 pending + flush。
  queuePosts(outcome.posts, scan.generation);
}

/* ---------------- 取消赞结果 ---------------- */

const FREQ_TEXT_RE = /(操作频繁|系统繁忙|访问频繁|frequent|too\s*many)/i;

function isRateLimited(r: WeiboUnlikeResult): boolean {
  return r.httpStatus === 429 || FREQ_TEXT_RE.test(r.bodyPreview ?? '');
}

function handleUnlikeResult(payload: WeiboUnlikeResult): void {
  const limited = isRateLimited(payload);

  if (limited) {
    // 限流判定优先于重试：继续点只会更糟
    unlike.consecutiveLimits++;
    const backoff = Math.min(30_000 * 2 ** (unlike.consecutiveLimits - 1), 300_000);
    unlike.rateLimitedUntil = Date.now() + backoff;
    emitPageEvent(unlike.runId, 'rate_limited', `命中限制，退避 ${Math.round(backoff / 1000)}s`, {
      httpStatus: payload.httpStatus,
      bodyCode: payload.bodyCode,
      consecutive: unlike.consecutiveLimits,
    });
  } else {
    unlike.consecutiveLimits = 0;
  }

  const resolve = pendingConfirm.get(payload.id);
  if (!resolve) return;

  if (limited) {
    resolve({ ok: false, reason: 'rate_limited' });
    return;
  }
  resolve(payload.ok ? { ok: true } : { ok: false, reason: `http_${payload.httpStatus}` });
}

function handleWindowMessage(ev: MessageEvent): void {
  if (ev.source !== window) return;
  const d: unknown = ev.data;
  if (!isWeiboWindowMsg(d) || d.from !== 'main') return;

  switch (d.type) {
    case 'wb_hello':
      mainWorldReady = d.hasFetchPatch;
      if (!d.hasFetchPatch) {
        console.warn('[小蜜蜂] MAIN world 未能 patch fetch，取数将不可用');
      }
      break;
    case 'wb_tap_ack':
      mainWorldReady = d.hasFetchPatch;
      tapAcked = true;
      console.info(
        `[小蜜蜂] 微博注入脚本已就绪：fetch=${d.hasFetchPatch}，监听=${d.wantEndpoints.join(',') || '无'}`,
      );
      break;
    case 'wb_sighting':
      seenTotal = d.payload.total;
      seenLists = d.payload.lists;
      if (scan.active && seenLists === 0 && seenTotal > 0 && !noListWarned) {
        noListWarned = true;
        emitPageEvent(
          scan.runId,
          'scan_progress',
          `提醒：页面已发出 ${seenTotal} 个相关请求，其中 0 个是 likelist —— 请确认停留在点赞页并保持向下滚动`,
        );
      }
      break;
    case 'wb_list_unparsed':
      unparsedLists.push({
        reason: 'extract_weibo_list_null',
        url: d.payload.url.split('?')[0] ?? d.payload.url,
        httpStatus: d.payload.httpStatus,
        keys: d.payload.keys,
      });
      if (!firstUnparsedLogged) {
        firstUnparsedLogged = true;
        emitPageEvent(scan.runId, 'fatal', 'likelist 响应结构无法识别（已记录到 unparsed.json）', {
          unparsed: unparsedLists.slice(0, 10),
        });
      }
      break;
    case 'wb_list_payload':
      bufferList(d.payload);
      handleListPayload(d.payload);
      break;
    case 'wb_longtext_payload':
      handleLongtextPayload(d.payload);
      break;
    case 'wb_longtext_unparsed':
      // 长文响应里没找到全文：把键名记下来（进 unparsed.json），这是「字段名对不上」的直接证据。
      unparsedLists.push({
        reason: 'longtext_unparsed',
        url: d.payload.url.split('?')[0] ?? d.payload.url,
        httpStatus: d.payload.httpStatus,
        id: d.payload.id,
        keys: d.payload.keys,
      });
      console.warn('[小蜜蜂] 长文响应里没找到全文，已记录响应键名', d.payload.keys);
      break;
    case 'wb_unlike_result':
      handleUnlikeResult(d.payload);
      break;
  }
}

/* ---------------- 滚动与 DOM 工具 ---------------- */

function isOnLikesPage(): boolean {
  return SITES.weibo.isLikePage(location.href);
}

function scrollTopNow(): number {
  const c = scrollContainer();
  return Math.round(c ? c.scrollTop : window.scrollY);
}

/**
 * 错误横幅探测。用整段精确匹配 + 长度上限，避免误伤正文里恰好写着「重试」的微博。
 */
function findErrorBanner(): HTMLElement | null {
  for (const node of document.querySelectorAll('div, span, p, a[role="button"]')) {
    const text = (node.textContent ?? '').trim();
    if (!text || text.length > 40) continue;
    if ((WB_ERROR_BANNER_TEXTS as readonly string[]).includes(text)) return node as HTMLElement;
  }
  return null;
}

/* ---------------- 阶段一：扫描 ---------------- */

async function runScan(runId: string): Promise<void> {
  if (!isOnLikesPage()) {
    emitPageEvent(runId, 'fatal', '请先打开微博点赞页（weibo.com/u/page/like/…）再开始扫描');
    return;
  }

  // 不静默忽略：上一次若因异常卡在 active，这里直接提升 generation 顶掉它。
  const generation = ++scan.generation;
  scan.runId = runId;
  scan.active = true;
  scan.paused = false;
  scan.seen.clear();
  scan.pageKeys.clear();
  scan.pending = [];
  scan.rawResponses = 0;
  scan.unavailable = 0;
  scan.expanded = 0;
  scan.stillTruncated = 0;
  scan.longCandidates = 0;
  scan.longNoButton = 0;
  scan.terminated = false;
  scan.lastFlushAt = Date.now();
  noListWarned = false;
  expandBlockedUntil = 0;
  longIdMismatch = 0;

  const startedAt = Date.now();
  let lastGrowthAt = startedAt;
  let lastSeen = scan.seen.size;
  let lastHeight = -1;
  let lastResponses = scan.pageKeys.size;

  try {
    armTap(true, ['list', 'longtext']);

    // 先把「开始扫描之前」页面自己加载的第一页补进来，再开始滚动。
    drainListBuffer();

    emitPageEvent(runId, 'scan_progress', '开始扫描', { seenTotal: scan.seen.size, fresh: 0 });
    lastSeen = scan.seen.size;
    lastResponses = scan.pageKeys.size;
    lastGrowthAt = Date.now();

    while (scan.active && scan.generation === generation) {
      if (scan.paused) {
        await sleep(500);
        continue;
      }

      if (scan.terminated && scan.pageKeys.size > 0) break;

      const banner = findErrorBanner();
      if (banner) {
        emitPageEvent(runId, 'error_banner', banner.textContent?.trim() ?? '', {
          seenTotal: scan.seen.size,
        });
        await sleep(30_000);
        if (scan.generation !== generation) break;
        continue;
      }

      scrollToBottom();
      await sleep(randomBetween(SCROLL_MIN_MS, SCROLL_MAX_MS));
      if (scan.generation !== generation) break;

      flushBatch();

      const now = Date.now();
      const height = docHeight();
      const seenNow = scan.seen.size;
      const responses = scan.pageKeys.size;
      const fresh = seenNow - lastSeen;
      const grew = height !== lastHeight;
      const newResponse = responses !== lastResponses;

      lastSeen = seenNow;
      lastHeight = height;
      lastResponses = responses;
      if (fresh > 0 || grew || newResponse) lastGrowthAt = now;

      emitPageEvent(runId, 'scan_progress', undefined, {
        seenTotal: seenNow,
        fresh,
        responses,
        scrollTop: scrollTopNow(),
        height,
      });

      // 一次 likelist 响应都没拿到之前不允许「空闲结束」——
      // 否则页面加载稍慢就会以 0 条收工，看起来就是「扫不到数据」。
      if (responses === 0) {
        if (now - startedAt > SCAN_NO_DATA_TIMEOUT_MS) {
          emitPageEvent(runId, 'fatal', '扫描期间未捕获到任何 likelist 响应', {
            diagnosis: {
              onLikesPage: isOnLikesPage(),
              seenTotal,
              seenLists,
              tapAcked,
              mainWorldReady,
              scannedMs: now - startedAt,
            },
          });
          break;
        }
        continue;
      }

      if (now - lastGrowthAt > SCAN_IDLE_TIMEOUT_MS) break;
    }
  } catch (err) {
    emitPageEvent(runId, 'fatal', `扫描异常：${errorMessage(err)}`);
  } finally {
    // 只有「还是我这一代」才允许收尾：被新一次 scan_start 顶掉时不能动全局状态，
    // 否则新扫描会被旧扫描的 finally 直接关掉。
    if (scan.generation !== generation) return;

    // 收尾前必须等展开队列跑完：否则这一页还没入库的推文会被丢掉。
    await expandChain.catch(() => {});

    // 等待期间可能又被新一次 scan_start 顶掉了 —— 这个检查必须放在 await 之后再做一次，
    // 否则旧扫描醒来时会把新扫描直接关掉。
    if (scan.generation !== generation) return;

    flushBatch(true);
    scan.active = false;
    setTap(true, ['list', 'longtext']);
    emitPageEvent(runId, 'caught_up', '扫描结束', {
      seenTotal: scan.seen.size,
      responses: scan.pageKeys.size,
      ...(scan.longCandidates > 0 ? { longCandidates: scan.longCandidates } : {}),
      ...(scan.expanded > 0 ? { longExpanded: scan.expanded } : {}),
      ...(scan.stillTruncated > 0 ? { longStillTruncated: scan.stillTruncated } : {}),
      ...(scan.longNoButton > 0 ? { longNoButton: scan.longNoButton } : {}),
      ...(longIdMismatch > 0 ? { longIdMismatch } : {}),
      ...(scan.unavailable > 0 ? { unavailable: scan.unavailable } : {}),
      ...(unparsedLists.length > 0 ? { unparsed: unparsedLists.slice(0, 20) } : {}),
    });
  }
}

/* ---------------- 阶段三：取消赞 ---------------- */

function waitForConfirm(id: string): Promise<{ ok: boolean; reason?: string }> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      pendingConfirm.delete(id);
      resolve({ ok: false, reason: 'unconfirmed' });
    }, UNLIKE_CONFIRM_TIMEOUT_MS);

    pendingConfirm.set(id, (r) => {
      window.clearTimeout(timer);
      pendingConfirm.delete(id);
      resolve(r);
    });
  });
}

/**
 * 点击后按钮状态从「已赞」翻成「未赞」即视为被页面接受。
 * 按钮会被 Vue 重渲染替换，所以每轮都重新查一次，不能用旧引用。
 */
async function waitForDomUnliked(card: HTMLElement): Promise<boolean> {
  const deadline = Date.now() + UNLIKE_DOM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const btn = findLikeButton(card);
    if (btn && likeStateOf(btn) === 'unliked') return true;
    await sleep(200);
  }
  return false;
}

async function runUnlike(runId: string, payload: UnlikePayload): Promise<void> {
  if (!isOnLikesPage()) {
    emitPageEvent(runId, 'fatal', '请先打开微博点赞页再取消点赞');
    return;
  }

  const generation = ++unlike.generation;
  unlike.runId = runId;
  unlike.active = true;
  unlike.budget = Math.min(UNLIKE_BUDGET_MAX, Math.max(1, payload.budget));
  unlike.allowlist = new Set(payload.allowlist);
  unlike.done = 0;
  unlike.unknown = 0;
  unlike.rateLimitedUntil = 0;
  unlike.consecutiveLimits = 0;
  unlike.dryRunIds = new Set();

  setTap(true, ['unlike']);
  emitPageEvent(runId, 'scan_progress', payload.dryRun ? '干跑开始' : '取消点赞开始', {
    eligible: unlike.allowlist.size,
  });

  try {
    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      if (!unlike.active || unlike.generation !== generation) break;

      let handledThisPass = 0;
      scrollToTop();
      await sleep(800);

      for (;;) {
        if (!unlike.active || unlike.generation !== generation) break;

        // 限流退避：优先于一切重试
        const waitMs = unlike.rateLimitedUntil - Date.now();
        if (waitMs > 0) {
          if (unlike.consecutiveLimits >= 5) {
            emitPageEvent(runId, 'rate_limited', '连续限流，已暂停取消赞阶段', {
              consecutive: unlike.consecutiveLimits,
            });
            return;
          }
          await sleep(Math.min(waitMs, 60_000));
          continue;
        }

        const candidates = feedCards().filter(
          (t) => unlike.allowlist.has(t.id) && !unlike.dryRunIds.has(t.id),
        );

        if (candidates.length === 0 && handledThisPass > 0) break;

        for (const candidate of candidates) {
          if (!unlike.active || unlike.generation !== generation) break;

          if (payload.dryRun) {
            unlike.dryRunIds.add(candidate.id);
            handledThisPass++;
            continue;
          }

          if (unlike.done + unlike.unknown >= unlike.budget) {
            emitPageEvent(runId, 'unlike_finished', '已达到单次运行上限', {
              done: unlike.done,
              unknown: unlike.unknown,
              reason: 'budget',
            });
            return;
          }

          const button = findLikeButton(candidate.card);
          if (!button) {
            unlike.unknown++;
            emit({ v: 1, kind: KIND.UNLIKE_RESULT, runId, tweetId: candidate.id, ok: false, reason: 'no_button' });
            continue;
          }

          const state = likeStateOf(button);

          // 页面已经显示未赞：目标状态已达成，直接记账，不需要再点。
          if (state === 'unliked') {
            unlike.allowlist.delete(candidate.id);
            unlike.done++;
            handledThisPass++;
            emit({ v: 1, kind: KIND.UNLIKE_RESULT, runId, tweetId: candidate.id, ok: true });
            continue;
          }

          // 状态判不出来就绝不点：微博的风控下最怕的是「把未赞的点成已赞」，
          // 宁可记一笔 unknown 留给用户复核，也不能误点。
          if (state === 'unknown') {
            unlike.unknown++;
            emit({
              v: 1,
              kind: KIND.UNLIKE_RESULT,
              runId,
              tweetId: candidate.id,
              ok: false,
              reason: 'state_unknown',
            });
            continue;
          }

          button.scrollIntoView({ block: 'center', behavior: 'auto' });
          await randomDelay(200, 500);
          if (!unlike.active || unlike.generation !== generation) break;

          unlike.allowlist.delete(candidate.id);
          button.click();
          handledThisPass++;

          const toggled = await waitForDomUnliked(candidate.card);
          const confirmed = await waitForConfirm(candidate.id);

          let ok: boolean;
          let reason: string | undefined;
          if (confirmed.reason === 'rate_limited') {
            ok = false;
            reason = 'rate_limited';
          } else if (toggled || confirmed.ok) {
            // DOM 翻转是页面状态的直接证据；接口确认是旁证，两者任一成立即算成功。
            ok = true;
          } else {
            ok = false;
            reason = confirmed.reason ?? 'unconfirmed';
          }

          if (ok) unlike.done++;
          else unlike.unknown++;

          emit({
            v: 1,
            kind: KIND.UNLIKE_RESULT,
            runId,
            tweetId: candidate.id,
            ok,
            ...(reason !== undefined ? { reason } : {}),
          });

          emitPageEvent(runId, 'scan_progress', undefined, {
            done: unlike.done,
            unknown: unlike.unknown,
            remaining: unlike.allowlist.size,
          });

          await randomDelay(UNLIKE_DELAY_MIN_MS, UNLIKE_DELAY_MAX_MS);

          // 限流已经触发时立刻停下做退避，不要再往下点
          if (unlike.rateLimitedUntil > Date.now()) break;
        }

        scrollByViewport(0.85);
        await sleep(randomBetween(700, 1400));
      }

      if (payload.dryRun) break;
      if (handledThisPass === 0) break;
    }
  } catch (err) {
    emitPageEvent(runId, 'fatal', `取消赞异常：${errorMessage(err)}`);
  } finally {
    unlike.active = false;
    // 恢复 likelist 监听：取消赞结束后用户可能还要再扫一轮
    setTap(true, ['list', 'longtext']);

    if (payload.dryRun) {
      emitPageEvent(runId, 'unlike_dry_run', '干跑结束', {
        ids: [...unlike.dryRunIds],
        count: unlike.dryRunIds.size,
      });
    } else {
      emitPageEvent(runId, 'unlike_finished', '取消赞结束', {
        done: unlike.done,
        unknown: unlike.unknown,
        remaining: unlike.allowlist.size,
      });
    }
  }
}

/* ---------------- 自检 ---------------- */

/**
 * 同步自检快照。任务页每次发命令都会拿到它，直接打进日志，
 * 「点了没反应」时靠这一行就能判断断在哪一环。
 */
function diag(): Record<string, unknown> {
  return {
    site: 'weibo',
    href: location.href,
    onLikesPage: isOnLikesPage(),
    scanActive: scan.active,
    unlikeActive: unlike.active,
    tapAcked,
    mainWorldReady,
    seenTotal,
    seenLists,
    buffered: listBuffer.length,
  };
}

/* ---------------- 命令分发 ---------------- */

function handleCommand(msg: RuntimeMsg): void {
  if (msg.kind !== KIND.CMD) return;

  switch (msg.cmd) {
    case 'scan_start':
      void runScan(msg.runId);
      break;
    case 'scan_pause':
      scan.paused = true;
      break;
    case 'scan_resume':
      scan.paused = false;
      break;
    case 'scan_stop':
      scan.active = false;
      scan.paused = false;
      break;
    case 'unlike_start': {
      if (unlike.active) return;
      const payload = readUnlikePayload(msg.payload);
      if (!payload) {
        emitPageEvent(msg.runId, 'fatal', '取消赞参数无效');
        return;
      }
      void runUnlike(msg.runId, { ...payload, dryRun: false });
      break;
    }
    case 'unlike_dry_run': {
      if (unlike.active) return;
      const payload = readUnlikePayload(msg.payload);
      if (!payload) {
        emitPageEvent(msg.runId, 'fatal', '干跑参数无效');
        return;
      }
      void runUnlike(msg.runId, { ...payload, dryRun: true });
      break;
    }
    case 'unlike_stop':
      unlike.active = false;
      break;
    case 'ping':
      emitPageEvent(msg.runId, 'scan_progress', 'pong', {
        onLikesPage: isOnLikesPage(),
        mainWorldReady,
      });
      break;
  }
}

function init(): void {
  window.addEventListener('message', handleWindowMessage, false);

  // 同步返回 ack：命令的实际执行是异步的，但发送方必须收到响应，
  // 否则 chrome.tabs.sendMessage 会以「消息端口提前关闭」为由 reject。
  chrome.runtime.onMessage.addListener(
    (message: unknown, _sender, sendResponse: (response?: unknown) => void) => {
      if (typeof message === 'object' && message !== null) {
        const m = message as { kind?: unknown };
        if (m.kind === KIND.CMD) {
          handleCommand(message as RuntimeMsg);
          sendResponse({ ok: true, diag: diag() });
        }
      }
      return false;
    },
  );

  // 一装上就把 likelist 与长文全文都打开监听：进点赞页时页面自己会发一次列表请求，
  // 那一页是列表最顶部，发生在用户点「开始扫描」之前，只能靠缓冲捡回来。
  armTap(true, ['list', 'longtext']);

  // MAIN world 的 hello 在 document_start 就发了，那时我们还没注册监听，所以补一次握手。
  window.postMessage({ [BEE_NS]: 1, from: 'iso', type: 'wb_hello_ack', version: 1 }, location.origin);

  console.info('[小蜜蜂] 微博内容脚本已就绪');
}

init();