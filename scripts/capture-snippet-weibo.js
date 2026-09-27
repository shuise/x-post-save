/**
 * 阶段 0 抓包 snippet（微博版）—— 在真实账号上核对微博点赞页的接口与 DOM 形状。
 *
 * 用法：
 *   1. 打开 https://weibo.com/u/page/like/1652775697 并确认已登录（停在「我的赞」页）
 *   2. DevTools → Sources → Snippets → 新建 → 粘贴本文件 → Cmd+Enter 运行
 *   3. 慢慢往下滚 2~3 屏；然后手动点掉 1 个赞（抓「取消赞」请求）；
 *      若列表里有长文，再手动点 1 次「展开全文」（抓长文全文接口）
 *   4. 控制台执行：__wbCapture.summary()            看结论（含取消赞端点候选与长文接口）
 *                  __wbCapture.unlikeCandidates()   单看取消赞端点候选
 *                  __wbCapture.dom()                看列表容器 / 条目 / 已赞按钮 / 展开按钮结构
 *                  __wbCapture.expandButtons()      单看「展开全文」控件
 *                  __wbCapture.status()             看当前收集到多少
 *                  __wbCapture.save()               导出 JSON，回传给我
 *                  __wbCapture.stop()               卸载 patch
 *
 * 与 X 版共用同一套写法，但刻意做得更"粗"：微博的接口路径、取消赞端点、
 * 分页参数、DOM 结构全是未知数，所以这里不预设任何规则 ——
 * 凡是走 XHR/fetch 的 /ajax/ 请求（以及任何 statuses 相关请求）一律原样记录，
 * 由 summary() 按路径分组，再靠"点掉一个赞前后的差异"定位取消赞端点。
 *
 * 这个文件不参与构建，只是给人工核对用的工具。
 */
(() => {
  const KEY = '__wbCapture';

  if (window[KEY] && window[KEY].active) {
    console.warn('[wbCapture] 已经装过了。先执行 __wbCapture.stop() 再重新运行。');
    return;
  }

  const ajax = [];
  const scrollSamples = [];
  const errors = [];
  /** 点掉赞的那一刻，便于在时间轴上区分「哪些请求是取消赞引发的」 */
  let unlikeMarkAt = 0;

  const MAX_ENTRIES = 400;
  const MAX_BODY = 4000;

  /* ---------------- 归类 ---------------- */

  /** 只记录"可能就是我们要的"请求，避免把图片/埋点全抓进来。 */
  function classify(url) {
    const s = String(url || '');
    if (!s) return null;
    if (/\/ajax\//i.test(s)) return 'ajax';
    if (/statuses|likelist|setlike|attitudes/i.test(s)) return 'statuses-ish';
    if (/\/api\//i.test(s) && /like|status|feed|profile/i.test(s)) return 'api-ish';
    return null;
  }

  function interestingHeaders(read) {
    const out = {};
    try {
      read((value, name) => {
        if (/^(x-|content-type|referer|retry-after|set-cookie|server)/i.test(name)) {
          out[name.toLowerCase()] = String(value).slice(0, 300);
        }
      });
    } catch {
      /* ignore */
    }
    return out;
  }

  function queryOf(url) {
    try {
      return Object.fromEntries(new URL(url, location.origin).searchParams.entries());
    } catch {
      return {};
    }
  }

  function record(kind, method, url, httpStatus, headers, reqBody, bodyText) {
    const entry = {
      kind,
      method: String(method || 'GET').toUpperCase(),
      url,
      path: String(url).split('?')[0],
      query: queryOf(url),
      httpStatus,
      headers,
      requestBody: typeof reqBody === 'string' ? reqBody.slice(0, MAX_BODY) : null,
      at: new Date().toISOString(),
      msSinceUnlikeMark: unlikeMarkAt ? Date.now() - unlikeMarkAt : null,
      bodyLength: typeof bodyText === 'string' ? bodyText.length : 0,
    };

    try {
      entry.body = JSON.parse(bodyText);
    } catch {
      entry.bodyRaw = String(bodyText || '').slice(0, MAX_BODY);
    }

    ajax.push(entry);
    if (ajax.length > MAX_ENTRIES) ajax.shift();

    console.info(
      `[wbCapture] ${entry.method} ${entry.path} HTTP ${httpStatus} query=${JSON.stringify(entry.query)} ${entry.bodyLength}B`,
    );
    return entry;
  }

  /* ---------------- patch fetch ---------------- */

  const origFetch = window.fetch;

  window.fetch = function (...args) {
    const promise = origFetch.apply(this, args);

    try {
      const first = args[0];
      const url = typeof first === 'string' ? first : (first && first.url) || '';
      const kind = classify(url);

      if (kind) {
        const init = args[1] || {};
        const method = init.method || (first && first.method) || 'GET';
        const reqBody =
          typeof init.body === 'string'
            ? init.body
            : typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams
              ? init.body.toString()
              : null;

        // 必须 clone 之后异步读；绝不能先读完再还给页面，否则页面的 .json() 会抛 body already read
        promise
          .then((res) => {
            try {
              const clone = res.clone();
              clone
                .text()
                .then((text) => {
                  try {
                    record(
                      kind,
                      method,
                      url,
                      res.status,
                      interestingHeaders((cb) => res.headers.forEach(cb)),
                      reqBody,
                      text,
                    );
                  } catch (err) {
                    console.warn('[wbCapture] 记录失败', err);
                  }
                })
                .catch(() => {});
            } catch (err) {
              console.warn('[wbCapture] clone 失败', err);
            }
          })
          .catch(() => {});
      }
    } catch (err) {
      console.warn('[wbCapture] fetch patch 内部异常（已忽略）', err);
    }

    return promise;
  };

  /* ---------------- patch XHR ---------------- */

  const xhrProto = XMLHttpRequest.prototype;
  const origOpen = xhrProto.open;
  const origSend = xhrProto.send;

  xhrProto.open = function (method, url, ...rest) {
    try {
      this.__wbUrl = url;
      this.__wbMethod = method;
    } catch {
      /* ignore */
    }
    return origOpen.call(this, method, url, ...rest);
  };

  xhrProto.send = function (...args) {
    try {
      const url = this.__wbUrl || '';
      const kind = classify(url);
      if (kind) {
        const reqBody = typeof args[0] === 'string' ? args[0] : null;
        this.addEventListener('loadend', () => {
          try {
            const headers = interestingHeaders((cb) => {
              for (const line of (this.getAllResponseHeaders() || '').split('\r\n')) {
                const i = line.indexOf(': ');
                if (i > 0) cb(line.slice(i + 2), line.slice(0, i));
              }
            });
            const text =
              this.responseType === '' || this.responseType === 'text' ? this.responseText : '';
            record(kind, this.__wbMethod, url, this.status, headers, reqBody, text);
          } catch (err) {
            console.warn('[wbCapture] XHR 记录失败', err);
          }
        });
      }
    } catch (err) {
      console.warn('[wbCapture] XHR patch 内部异常（已忽略）', err);
    }
    return origSend.apply(this, args);
  };

  /* ---------------- 滚动节奏采样 ---------------- */

  const scrollTimer = setInterval(() => {
    scrollSamples.push({
      t: Date.now(),
      y: Math.round(window.scrollY),
      height: document.documentElement.scrollHeight,
      cards: countCards(),
    });
    if (scrollSamples.length > 3000) scrollSamples.shift();
  }, 1000);

  /* ---------------- DOM 探测 ---------------- */

  /** 条目数量的粗略估计：微博的卡片根节点带 mid / 指向 /{uid}/{mblogid} 的链接。 */
  function countCards() {
    const byMid = document.querySelectorAll('[mid], [data-mid], [tmid]').length;
    const byLink = document.querySelectorAll('a[href*="/status/"], a[href*="/u/page/like/"]').length;
    return Math.max(byMid, byLink);
  }

  /** 从节点向上生成一条带 class 的路径，便于反推选择器。 */
  function chainOf(node, depth = 6) {
    const parts = [];
    let cur = node;
    for (let i = 0; i < depth && cur && cur.nodeType === 1; i++) {
      const tag = cur.tagName.toLowerCase();
      const cls = (cur.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 3);
      const attrs = ['mid', 'data-mid', 'tmid', 'action-type']
        .filter((a) => cur.hasAttribute(a))
        .map((a) => `[${a}="${cur.getAttribute(a)}"]`)
        .join('');
      parts.unshift(`${tag}${cls.length ? '.' + cls.join('.') : ''}${attrs}`);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  /** 已赞 / 赞 按钮的真实结构（文案可能是"已赞"，图标按钮则没有文案，所以也按 aria 找）。 */
  function likeButtons() {
    const hits = [];
    const nodes = document.querySelectorAll('button, a, span, div, i');
    for (const n of nodes) {
      const text = (n.textContent || '').trim();
      const aria = n.getAttribute('aria-label') || '';
      const title = n.getAttribute('title') || '';
      const mark = `${text}|${aria}|${title}`;
      if (!/已赞|取消赞|讚|赞/i.test(mark)) continue;
      if (text.length > 12) continue;
      hits.push({
        text,
        aria,
        title,
        tag: n.tagName,
        cls: n.getAttribute('class'),
        actionType: n.getAttribute('action-type'),
        nodeId: n.getAttribute('node-type'),
        chain: chainOf(n),
        html: n.outerHTML.slice(0, 800),
      });
      if (hits.length >= 8) break;
    }
    return hits;
  }

  /**
   * 「展开全文」控件的真实结构。长文在列表里只给截断正文，扩展要靠点这个控件
   * 让页面自己去请求全文接口，所以它的类名/文案必须定标（现在是按猜测写的候选）。
   */
  function expandButtons() {
    const hits = [];
    for (const n of document.querySelectorAll('a, button, span, div')) {
      const text = (n.textContent || '').trim();
      if (!text || text.length > 6) continue;
      if (!/展开|全文/.test(text)) continue;
      hits.push({
        text,
        tag: n.tagName,
        cls: n.getAttribute('class'),
        actionType: n.getAttribute('action-type'),
        nodeType: n.getAttribute('node-type'),
        chain: chainOf(n),
        html: n.outerHTML.slice(0, 500),
      });
      if (hits.length >= 6) break;
    }
    return hits;
  }

  /** 长文全文接口的响应（body 里带 longTextContent / long_text_content）。 */
  function longtextResponses() {
    return ajax.filter((e) => {
      const b = e.body;
      if (!b || typeof b !== 'object') return false;
      const inner = b.data && typeof b.data === 'object' ? b.data : b;
      return Boolean(inner.longTextContent || inner.long_text_content);
    });
  }

  /** 列表容器 + 前两张卡片的 HTML（截断），用来定条目选择器与取 mid 的方式。 */
  function dom() {
    const out = {
      href: location.href,
      title: document.title,
      cardCount: countCards(),
      recycleScroller: document.querySelectorAll('.vue-recycle-scroller, [class*="scroller"]').length,
      containers: [],
      cards: [],
      likeButtons: likeButtons(),
      expandButtons: expandButtons(),
      midSources: [],
    };

    // 滚动容器：把「可滚动且高度可观」的祖先都列出来
    for (const node of document.querySelectorAll('main, section, div[class*="main"], div')) {
      if (out.containers.length >= 6) break;
      const cls = node.getAttribute('class') || '';
      if (!/scroller|feed|list|main|content|page/i.test(cls)) continue;
      if (node.scrollHeight <= node.clientHeight + 40) continue;
      out.containers.push({
        tag: node.tagName,
        cls,
        chain: chainOf(node, 3),
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
        childCount: node.children.length,
      });
    }

    // 卡片：优先带 mid 属性的节点
    const cardNodes = [
      ...document.querySelectorAll('[mid]'),
      ...document.querySelectorAll('[data-mid]'),
      ...document.querySelectorAll('[tmid]'),
    ];
    for (const node of cardNodes.slice(0, 3)) {
      out.cards.push({
        mid: node.getAttribute('mid') || node.getAttribute('data-mid') || node.getAttribute('tmid'),
        tag: node.tagName,
        cls: node.getAttribute('class'),
        chain: chainOf(node, 5),
        html: node.outerHTML.slice(0, 3000),
      });
    }

    // mid 都有哪些来源：属性名 + 链接形态
    const attrNames = new Set();
    for (const node of document.querySelectorAll('*')) {
      for (const a of node.getAttributeNames()) {
        if (/mid|moid|tmid/i.test(a)) attrNames.add(a);
      }
      if (attrNames.size > 12) break;
    }
    const linkSamples = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (!/\/(\d{6,}|u\/\d+)\//.test(href) && !/mblogid|status/.test(href)) continue;
      linkSamples.push({ href, text: (a.textContent || '').trim().slice(0, 40), chain: chainOf(a, 3) });
      if (linkSamples.length >= 10) break;
    }
    out.midSources = [{ attributes: [...attrNames], links: linkSamples }];

    console.log('[wbCapture] DOM 探测：', out);
    return out;
  }

  /* ---------------- 结论 / 导出 ---------------- */

  function groupByPath(list = ajax) {
    const groups = new Map();
    for (const e of list) {
      const key = `${e.method} ${e.path}`;
      const g = groups.get(key) || {
        method: e.method,
        path: e.path,
        count: 0,
        statuses: new Set(),
        queries: new Set(),
        requestBodies: new Set(),
        msSinceUnlikeMark: [],
      };
      g.count++;
      g.statuses.add(e.httpStatus);
      g.queries.add(JSON.stringify(e.query));
      if (e.requestBody) g.requestBodies.add(e.requestBody.slice(0, 300));
      if (e.msSinceUnlikeMark !== null) g.msSinceUnlikeMark.push(e.msSinceUnlikeMark);
      groups.set(key, g);
    }
    return [...groups.values()].map((g) => ({
      ...g,
      statuses: [...g.statuses],
      queries: [...g.queries],
      requestBodies: [...g.requestBodies],
      // 距「点了取消赞」最近的一次出现在多久之后 —— 越小越可能是取消赞端点
      firstMsAfterUnlikeMark: g.msSinceUnlikeMark.length ? Math.min(...g.msSinceUnlikeMark) : null,
    }));
  }

  /**
   * 取消赞端点的定位法：把「标记之后才出现的路径」和「路径里就带 unlike/setlike/attitude 的」
   * 合起来，按「距离点击的毫秒数」排序。真凶一定排在很前面（点击后几十~几百毫秒内）。
   * 只有相对时间是不够的 —— 滚动本身也会在同时刻触发 likelist，所以必须同时给出
   * 「标记前从来没出现过」的差集，后者才是强信号。
   */
  function unlikeCandidates() {
    const marked = unlikeMarkAt > 0;
    const pathsBefore = new Set(
      ajax.filter((e) => e.msSinceUnlikeMark === null).map((e) => `${e.method} ${e.path}`),
    );
    const hit = ajax.filter(
      (e) => e.msSinceUnlikeMark !== null || /unlike|setlike|attitude|like\//i.test(e.path),
    );
    const grouped = groupByPath(hit).sort(
      (a, b) => (a.firstMsAfterUnlikeMark ?? 1e9) - (b.firstMsAfterUnlikeMark ?? 1e9),
    );
    return {
      markedAt: marked ? new Date(unlikeMarkAt).toISOString() : null,
      note: marked ? undefined : '还没执行 markUnlike()：下面只能按路径名猜',
      onlyAfterMark: grouped
        .filter((g) => !pathsBefore.has(`${g.method} ${g.path}`))
        .map((g) => `${g.method} ${g.path} ×${g.count} 首次出现在点击后 ${g.firstMsAfterUnlikeMark ?? '?'}ms`),
      all: grouped,
    };
  }

  function download(name, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /** 列表响应：按"带 list 数组"的特征找，不依赖具体路径。 */
  function listResponses() {
    return ajax.filter((e) => {
      const body = e.body;
      return Boolean(
        body && (Array.isArray(body.data?.list) || Array.isArray(body.list) || body.data?.statuses),
      );
    });
  }

  window[KEY] = {
    active: true,
    get ajax() {
      return ajax;
    },
    scrollSamples,
    errors,

    /** 「刚点掉一个赞」的标记：之后收到的请求会被打上相对时间 */
    markUnlike() {
      unlikeMarkAt = Date.now();
      console.log('[wbCapture] 已标记「刚点了取消赞」，现在去点掉一个赞，相关请求会记下相对时间。');
    },

    status() {
      const out = {
        ajaxEntries: ajax.length,
        listResponses: listResponses().length,
        groups: groupByPath().map((g) => `${g.method} ${g.path} ×${g.count}`),
        cards: countCards(),
      };
      console.log('[wbCapture] 当前状态：', out);
      return out;
    },

    /** 单独看取消赞端点候选（summary() 里也带） */
    unlikeCandidates,

    summary() {
      const lists = listResponses()[0];
      const one = lists?.body
        ? (lists.body.data?.list?.[0] ?? lists.body.list?.[0] ?? lists.body.data?.statuses?.[0])
        : null;
      const out = {
        ajaxEntries: ajax.length,
        groups: groupByPath(),
        listResponses: listResponses().length,
        listSample: one
          ? {
              topLevelKeys: Object.keys(lists.body),
              dataKeys: lists.body.data ? Object.keys(lists.body.data) : [],
              statusKeys: Object.keys(one),
              statusPreview: {
                id: one.id,
                mid: one.mid,
                mblogid: one.mblogid,
                created_at: one.created_at,
                text: typeof one.text === 'string' ? one.text.slice(0, 200) : one.text,
                text_raw: typeof one.text_raw === 'string' ? one.text_raw.slice(0, 200) : undefined,
                pic_ids: one.pic_ids,
                pics: Array.isArray(one.pics) ? one.pics.slice(0, 1) : one.pics,
                page_info: one.page_info,
                url_struct: one.url_struct,
                retweeted_status: one.retweeted_status ? Object.keys(one.retweeted_status) : null,
                isLongText: one.isLongText,
                longTextContent: one.longTextContent,
                attitudes_count: one.attitudes_count,
                comments_count: one.comments_count,
                reposts_count: one.reposts_count,
                user: one.user
                  ? {
                      keys: Object.keys(one.user),
                      id: one.user.id,
                      idstr: one.user.idstr,
                      screen_name: one.user.screen_name,
                      name: one.user.name,
                    }
                  : null,
              },
            }
          : '还没有抓到带 list 的响应（请确认停在「我的赞」页并往下滚）',
        unlikeCandidates: unlikeCandidates(),
        likeButtons: likeButtons(),
        expandButtons: expandButtons(),
        longtext: (() => {
          const hit = longtextResponses()[0];
          if (!hit) return '还没抓到长文全文响应（请手动点一次「展开全文」后再执行 summary）';
          const inner = hit.body?.data && typeof hit.body.data === 'object' ? hit.body.data : hit.body;
          return {
            method: hit.method,
            path: hit.path,
            query: hit.query,
            topLevelKeys: Object.keys(hit.body ?? {}),
            dataKeys: hit.body?.data ? Object.keys(hit.body.data) : [],
            statusPreview: Object.keys(inner).slice(0, 30),
            textPreview: String(inner.longTextContent ?? inner.long_text_content ?? '').slice(0, 200),
          };
        })(),
        cards: countCards(),
      };
      console.log('[wbCapture] 结论：', out);
      console.log(
        '[wbCapture] 取消赞端点最可能就在 onlyAfterMark 里：',
        out.unlikeCandidates.onlyAfterMark,
      );
      return out;
    },

    skeletonOf(index = 0) {
      const lists = listResponses()[index];
      if (!lists) {
        console.warn('[wbCapture] 还没有带 list 的响应');
        return null;
      }
      console.log('[wbCapture] 完整响应：', lists.body);
      return lists.body;
    },

    dom,
    likeButtons,
    expandButtons,
    longtextResponses,

    save() {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      download(`wb-ajax-${stamp}.json`, ajax);
      download(`wb-dom-${stamp}.json`, dom());
      download(`wb-scroll-${stamp}.json`, scrollSamples);
      console.log(
        '[wbCapture] 已导出 3 个文件（wb-ajax / wb-dom / wb-scroll），全部回传给我即可。',
      );
    },

    stop() {
      window.fetch = origFetch;
      xhrProto.open = origOpen;
      xhrProto.send = origSend;
      clearInterval(scrollTimer);
      this.active = false;
      console.log('[wbCapture] 已卸载 patch');
    },
  };

  console.log(
    [
      '[wbCapture] 已开始抓包。请在「我的赞」页往下滚 2~3 屏，然后执行 __wbCapture.markUnlike() 并手动点掉一个赞。',
      '  如果列表里有长文，再手动点一次「展开全文」—— 扩展要靠这个动作拿到全文接口。',
      '  __wbCapture.summary()            看结论（含取消赞端点候选 + 长文接口）',
      '  __wbCapture.unlikeCandidates()   单看取消赞端点候选（onlyAfterMark 最关键）',
      '  __wbCapture.dom()                看列表容器 / 卡片 / 已赞按钮 / 展开按钮结构',
      '  __wbCapture.likeButtons()        看「已赞」按钮的真实类名（用于校准点击靶点）',
      '  __wbCapture.expandButtons()      看「展开全文」控件的真实类名（用于校准展开靶点）',
      '  __wbCapture.save()               导出 JSON',
      '  __wbCapture.stop()               卸载',
    ].join('\n'),
  );
})();