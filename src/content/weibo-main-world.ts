import { BEE_NS, PROTOCOL_VERSION } from '../shared/protocol';
import {
  extractWeiboList,
  isWeiboWindowMsg,
  longtextKeys,
  matchWeiboEndpoint,
  parseLongtext,
  weiboHasMore,
  weiboIdFromBody,
  weiboPageKey,
  weiboQueryId,
  type WeiboEndpointKind,
} from '../shared/weibo-parse';

/** isolated 侧允许打开监听的端点，未知值一律丢弃（防止协议漂移）。 */
const KNOWN_KINDS: readonly WeiboEndpointKind[] = ['list', 'longtext', 'unlike'];

/**
 * 微博的 MAIN world 脚本。架构与 X 的 main-world.ts 相同 —— 只 patch fetch/XHR、
 * 把命中的响应原样搬运给 isolated world、并上报取消赞的结果，不做任何解析、
 * 不发 chrome.* 消息（Chrome 111 起 chrome.runtime 在 MAIN world 已彻底 undefined）。
 *
 * 代码刻意不复用 X 的那份：端点、响应形状、分页方式全不一样，共用只会让两边都难改。
 * 三个必须守住的坑与 X 一致：
 *   1. 必须 res.clone() 后在分离的 async 任务里读，绝不能读完再还给页面；
 *   2. 所有 patch 全包 try/catch，任何异常都不能影响页面；
 *   3. 只对命中规则的 URL 读 body，否则会去读图片/视频响应，直接炸内存。
 */
type Json = any;

declare global {
  interface XMLHttpRequest {
    /** patch 后的 XHR 上挂载的请求 URL，供 send 阶段判断是否需要读响应 */
    __wbUrl?: string;
  }
}

/**
 * 默认就打开点赞列表的监听。
 * 点赞页首次打开时页面自己会发一次 likelist 请求，那一页正好是列表最顶部；
 * 若等用户点「开始扫描」才开监听，这一页就永远抓不到了（微博只在滚动时才继续发请求）。
 */
const tappedKinds = new Set<WeiboEndpointKind>(['list']);

/** 观测计数：用来区分「页面压根没发 likelist」和「发了但认不出结构」。 */
let seenTotal = 0;
let seenLists = 0;
let seenUnlikes = 0;
let reportedKey = '';

function post(msg: Record<string, unknown>): void {
  try {
    window.postMessage({ [BEE_NS]: 1, ...msg }, location.origin);
  } catch {
    /* postMessage 失败不影响页面 */
  }
}

function postList(
  url: string,
  httpStatus: number,
  pageKey: string,
  list: unknown[],
  hasMore: boolean,
): void {
  post({ from: 'main', type: 'wb_list_payload', payload: { url, httpStatus, pageKey, list, hasMore } });
}

function postUnlike(
  id: string,
  ok: boolean,
  httpStatus: number,
  bodyCode?: number,
  bodyPreview?: string,
): void {
  post({
    from: 'main',
    type: 'wb_unlike_result',
    payload: {
      id,
      ok,
      httpStatus,
      ...(bodyCode !== undefined ? { bodyCode } : {}),
      ...(bodyPreview ? { bodyPreview } : {}),
    },
  });
}

/**
 * 长文全文。id 一律以「请求 URL 上的 id」为准 —— 响应里的 id 字段在不同版本里
 * 可能是 mid、也可能是 mblogid，用它去对 isolated 那边的 waiter 会对不上，
 * 而 query 上的 id 必然就是我们点的那张卡片对应的 status id。
 */
function postLongtext(id: string, text: string, httpStatus: number): void {
  post({ from: 'main', type: 'wb_longtext_payload', payload: { id, text, httpStatus } });
}

/** 认不出全文时把响应的键名送出去：站点改版后「字段叫什么」只能靠这个定位。 */
function postLongtextUnparsed(url: string, httpStatus: number, id: string, data: unknown): void {
  post({
    from: 'main',
    type: 'wb_longtext_unparsed',
    payload: { url, httpStatus, id, keys: longtextKeys(data) },
  });
}

function postUnparsed(url: string, httpStatus: number, data: unknown): void {
  const d = data as Json;
  const inner = d?.data;
  const keys = [
    ...Object.keys(typeof d === 'object' && d !== null ? d : {}).map((k) => `root.${k}`),
    ...Object.keys(typeof inner === 'object' && inner !== null ? inner : {}).map((k) => `data.${k}`),
  ].slice(0, 20);
  post({ from: 'main', type: 'wb_list_unparsed', payload: { url, httpStatus, keys } });
}

/** 每 5 秒上报一次观测计数，只在数字变化时发。 */
function startSightingsReporter(): void {
  window.setInterval(() => {
    try {
      const key = `${seenTotal}/${seenLists}/${seenUnlikes}`;
      if (key === reportedKey) return;
      reportedKey = key;
      post({ from: 'main', type: 'wb_sighting', payload: { total: seenTotal, lists: seenLists, unlikes: seenUnlikes } });
    } catch {
      /* ignore */
    }
  }, 5000);
}

/**
 * 记一次观测。返回命中的端点与是否已打开监听 ——
 * 没打开监听时只计数、不读响应体。
 */
function track(url: string | null): { kind: WeiboEndpointKind | null; tapped: boolean } {
  if (!url) return { kind: null, tapped: false };
  const kind = matchWeiboEndpoint(url);
  if (!kind) return { kind: null, tapped: false };
  seenTotal++;
  if (kind === 'list') seenLists++;
  else seenUnlikes++;
  return { kind, tapped: tappedKinds.has(kind) };
}

/* ---------- 请求 / 响应工具 ---------- */

function urlOf(input: unknown): string | null {
  try {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
    if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * 微博的 ajax 绝大多数是 form-encoded（`id=...&page=1`），JSON 是少数。
 * 非 JSON 一律原样返回字符串，交给 weiboIdFromBody 用表单规则取 id。
 */
function parseMaybeJson(body: unknown): unknown {
  if (typeof body !== 'string') return undefined;
  const s = body.trim();
  if (!s) return undefined;
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }
  return s;
}

/** 在调用真正的 fetch 之前同步启动，Request 的 clone() 必须抢在 body 被消费前。 */
async function readRequestBody(input: unknown, init: RequestInit | undefined): Promise<unknown> {
  try {
    const body = init?.body;
    if (typeof body === 'string') return parseMaybeJson(body);
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      return Object.fromEntries(body);
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof Request !== 'undefined' && input instanceof Request) {
      const text = await input.clone().text();
      return text ? parseMaybeJson(text) : undefined;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

const TOP_SUFFIX = ':top';

/** 列表里第一条的 mid。用来给「分页参数不在 URL 上」的响应兜一个区分度。 */
function firstStatusId(list: unknown[]): string {
  for (const raw of list) {
    const r = raw as Json;
    if (!r || typeof r !== 'object') continue;
    const v = r.mid ?? r.idstr ?? r.id;
    if (v !== undefined && v !== null && String(v)) return String(v);
  }
  return '';
}

/**
 * 响应级幂等 key。
 *
 * 优先用 URL 上的分页参数（微博多数版本把 page/since_id 放 query）。
 * 但也有把 page 放进 POST body 的版本 —— 那时 URL 上认不出分页，key 会退化成 `:top`，
 * 所有页共用一个 key，除第一页外全被当作重复丢掉（表现就是「只扫到 20 条」）。
 * 所以这里再兜两层：body 里的分页参数 → 首条 mid。
 */
function pageKeyOf(url: string, body: unknown, list: unknown[]): string {
  const base = weiboPageKey(url);
  if (!base.endsWith(TOP_SUFFIX)) return base;

  const stem = base.slice(0, -TOP_SUFFIX.length);
  const b = body as Json;
  const paging = b?.page ?? b?.since_id ?? b?.max_id;
  if (paging !== undefined && paging !== null && String(paging)) return `${stem}:${String(paging)}`;

  const head = firstStatusId(list);
  return head ? `${stem}:id-${head}` : base;
}

/* ---------- 列表响应 ---------- */

async function handleList(res: Response, url: string, bodyPromise: Promise<unknown>): Promise<void> {
  const copy = res.clone();
  const text = await copy.text();

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return;
  }

  const list = extractWeiboList(data);
  if (!list) {
    // 静默丢弃会让「扫不到数据」无从定位，所以把顶层键带出去。
    postUnparsed(url, res.status, data);
    return;
  }

  const body = await bodyPromise;
  postList(url, res.status, pageKeyOf(url, body, list), list, weiboHasMore(data));
}

/* ---------- 长文全文响应 ---------- */

async function handleLongtext(res: Response, url: string): Promise<void> {
  const id = weiboQueryId(url) ?? '';
  let text = '';
  try {
    const raw = await res.clone().text();
    const data: unknown = JSON.parse(raw);
    const parsed = parseLongtext(data, id);
    text = parsed?.text ?? '';
    // 解析不出来时把键名 dump 出去：这是「字段名猜错了」的唯一直接证据。
    if (!text) postLongtextUnparsed(url, res.status, id, data);
  } catch {
    text = '';
  }
  // text 为空也要回一条：isolated 侧据此立刻走 DOM 兜底，而不是干等到超时。
  postLongtext(id, text, res.status);
}

/* ---------- 取消赞响应 ---------- */

/** 微博失败响应里常见的文案：HTTP 200 但其实是拒绝。 */
const FAIL_TEXT_RE = /(操作频繁|系统繁忙|系統繁忙|访问频繁|frequent|too\s*many)/i;

/** 微博的成功码不止一种（`{ok:1}` / `{code:100000}` / 空对象），所以只判定「明确的失败」。 */
function failureOf(data: unknown, text: string): boolean {
  const d = data as Json;
  if (d && typeof d === 'object') {
    if (d.ok === 0 || d.ok === false) return true;
    const code = d.code ?? d.error_code;
    if (code !== undefined && code !== null) {
      const s = String(code);
      if (s !== '0' && s !== '200' && s !== '100000' && s !== '1') return true;
    }
  }
  return FAIL_TEXT_RE.test(text);
}

async function handleUnlike(res: Response, bodyPromise: Promise<unknown>): Promise<void> {
  const body = await bodyPromise;
  const id = weiboIdFromBody(body);
  // 取不到 id 就没法把结果和某条微博对上；不猜，直接丢弃（DOM 侧状态翻转仍可作旁证）。
  if (!id) return;

  let text = '';
  try {
    text = await res.clone().text();
  } catch {
    /* 读不出来就只按状态码判定 */
  }

  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON 走文案判定 */
  }

  const failed = failureOf(data, text);
  const rawCode = (data as Json)?.code;
  const bodyCode = typeof rawCode === 'number' ? rawCode : undefined;

  postUnlike(id, res.ok && !failed, res.status, bodyCode, res.ok && !failed ? undefined : text.slice(0, 200));
}

/* ---------- patch ---------- */

function patchFetch(): boolean {
  const original = window.fetch;
  if (typeof original !== 'function') return false;

  window.fetch = function patchedFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let url: string | null = null;
    let kind: WeiboEndpointKind | null = null;
    let bodyPromise: Promise<unknown> | null = null;

    try {
      url = urlOf(input);
      const hit = track(url);
      kind = hit.tapped ? hit.kind : null;
      if (kind) {
        // clone() 必须在原始 fetch 真正消费 body 之前同步发起
        bodyPromise = readRequestBody(input, init);
      }
    } catch {
      kind = null;
    }

    const promise = original.call(window, input, init);

    try {
      if (kind && bodyPromise) {
        const activeKind = kind;
        const activeBody = bodyPromise;
        const activeUrl = url ?? '';
        promise
          .then((res) => {
            if (activeKind === 'list') return handleList(res, activeUrl, activeBody);
            if (activeKind === 'longtext') return handleLongtext(res, activeUrl);
            return handleUnlike(res, activeBody);
          })
          .catch(() => {
            /* 任何异常都不能冒泡到页面 */
          });
      }
    } catch {
      /* ignore */
    }

    return promise;
  };

  return true;
}

function patchXhr(): boolean {
  const proto = XMLHttpRequest.prototype as Json;
  const origOpen = proto.open as (...args: Json[]) => void;
  const origSend = proto.send as (...args: Json[]) => void;
  if (typeof origOpen !== 'function' || typeof origSend !== 'function') return false;

  proto.open = function patchedOpen(this: XMLHttpRequest, ...args: Json[]): void {
    try {
      const target = args[1];
      this.__wbUrl = typeof target === 'string' ? target : String(target);
    } catch {
      /* ignore */
    }
    return origOpen.apply(this, args);
  };

  proto.send = function patchedSend(this: XMLHttpRequest, ...args: Json[]): void {
    try {
      const url = this.__wbUrl as string | undefined;
      const hit = track(url ?? null);
      if (hit.tapped && hit.kind) {
        const kind = hit.kind;
        const bodyPromise = Promise.resolve(parseMaybeJson(args[0]));
        this.addEventListener('loadend', () => {
          void handleXhr(this, url ?? '', kind, bodyPromise);
        });
      }
    } catch {
      /* ignore */
    }
    return origSend.apply(this, args);
  };

  return true;
}

async function handleXhr(
  xhr: XMLHttpRequest,
  url: string,
  kind: WeiboEndpointKind,
  bodyPromise: Promise<unknown>,
): Promise<void> {
  try {
    if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
    const text = xhr.responseText;

    if (kind === 'list') {
      const data = JSON.parse(text) as unknown;
      const list = extractWeiboList(data);
      if (!list) {
        postUnparsed(url, xhr.status, data);
        return;
      }
      const body = await bodyPromise;
      postList(url, xhr.status, pageKeyOf(url, body, list), list, weiboHasMore(data));
      return;
    }

    if (kind === 'longtext') {
      const id = weiboQueryId(url) ?? '';
      // 注意别叫 text：外层那个 text 是 xhr.responseText，同名会把响应体遮成空串。
      let full = '';
      try {
        const data: unknown = JSON.parse(text);
        full = parseLongtext(data, id)?.text ?? '';
        if (!full) postLongtextUnparsed(url, xhr.status, id, data);
      } catch {
        full = '';
      }
      postLongtext(id, full, xhr.status);
      return;
    }

    const body = await bodyPromise;
    const id = weiboIdFromBody(body);
    if (!id) return;

    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* 非 JSON 走文案判定 */
    }
    const failed = failureOf(data, text);
    const rawCode = (data as Json)?.code;
    const bodyCode = typeof rawCode === 'number' ? rawCode : undefined;
    postUnlike(id, xhr.status === 200 && !failed, xhr.status, bodyCode, failed ? text.slice(0, 200) : undefined);
  } catch {
    /* ignore */
  }
}

/* ---------- 与 isolated world 的握手 ---------- */

let hasFetch = false;
let hasXhr = false;

function postTapAck(): void {
  post({
    from: 'main',
    type: 'wb_tap_ack',
    enabled: tappedKinds.size > 0,
    wantEndpoints: [...tappedKinds],
    hasFetchPatch: hasFetch,
  });
}

function listenForTapConfig(): void {
  window.addEventListener(
    'message',
    (ev: MessageEvent) => {
      if (ev.source !== window) return;
      const d: unknown = ev.data;
      if (!isWeiboWindowMsg(d) || d.from !== 'iso') return;

      // isolated world 的 hello_ack 是它在等我们；hello 在 document_start 就发了，
      // 那时它还没注册监听器，所以这里补发一次回执，握手上不依赖时序。
      if (d.type === 'wb_hello_ack') {
        postTapAck();
        return;
      }

      if (d.type !== 'wb_set_tap') return;

      tappedKinds.clear();
      if (d.enabled) {
        for (const e of d.wantEndpoints) {
          if (KNOWN_KINDS.includes(e)) tappedKinds.add(e);
        }
      }
      postTapAck();
    },
    false,
  );
}

function main(): void {
  try {
    hasFetch = patchFetch();
    hasXhr = patchXhr();
    listenForTapConfig();
    startSightingsReporter();
    post({
      from: 'main',
      type: 'wb_hello',
      version: PROTOCOL_VERSION,
      hasFetchPatch: hasFetch,
      hasXhrPatch: hasXhr,
    });
  } catch {
    /* MAIN world 脚本失败也不能影响页面 */
  }
}

main();