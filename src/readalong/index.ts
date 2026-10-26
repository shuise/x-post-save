import { extractArticle, type Article } from './article';
import { findEmbedScriptUrl, parseNarration } from './narration';
import { createOverlay, showReadAlongNotice, type Overlay } from './overlay';
import { isRaToggle, RA_KIND, type RaFetchTextResult } from './protocol';
import { buildTimeline } from './timeline';

/**
 * 跟读内容脚本入口。只在 newyorker.com 上跑。
 *
 * 分工：popup 提供按钮并转发消息，本脚本负责取数、算时间轴、建界面。
 *
 * 两个取数坑，都在这里处理：
 *
 * 1. 正文。页面源码里有完整全文（含 articleBody 漏掉的首段），但付费墙的
 *    客户端脚本会在渲染后把正文节点摘掉或替换掉。所以不读实时 DOM，而是
 *    重新 fetch 一次同一个 URL 拿原始 HTML，用 DOMParser 解析——这份副本
 *    墙碰不到，也不存在「抓早抓晚」的时序问题。
 * 2. 音频。CNE 嵌入脚本是跨域的，内容脚本 fetch 受同源策略限制（实测不返回
 *    CORS 头），交给 service worker（扩展身份可跨域）代取，本脚本再解析。
 */

let overlay: Overlay | null = null;
let starting = false;

/** 重新拉一遍页面原始 HTML。拿不到就返回 null，调用方退回实时 DOM。 */
async function fetchPageHtml(): Promise<string | null> {
  try {
    const res = await fetch(window.location.href, { credentials: 'same-origin' });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function loadArticle(): Promise<Article | null> {
  const html = await fetchPageHtml();
  const fromHtml = html ? extractArticle(new DOMParser().parseFromString(html, 'text/html')) : null;

  // 原始 HTML 里拿到页面正文就是最完整的一份，直接用
  if (fromHtml?.source === 'dom') {
    console.info('[跟读] 正文来自原始 HTML：%d 段，首段=%s', fromHtml.paragraphs.length, fromHtml.paragraphs[0]?.slice(0, 60) ?? '');
    return fromHtml;
  }

  const fromLive = extractArticle(document);
  console.info(
    '[跟读] HTML=%s 原始解析=%s/%d 段 实时页面=%s/%d 段',
    html ? `${html.length} 字` : '取不到',
    fromHtml?.source ?? 'null',
    fromHtml?.paragraphs.length ?? 0,
    fromLive?.source ?? 'null',
    fromLive?.paragraphs.length ?? 0,
  );
  return fromLive ?? fromHtml;
}

async function fetchEmbedScript(url: string): Promise<string> {
  const res = (await chrome.runtime.sendMessage({
    kind: RA_KIND.FETCH_TEXT,
    url,
  })) as RaFetchTextResult | undefined;

  if (!res) throw new Error('后台没有响应');
  if (!res.ok) throw new Error(res.error);
  return res.text;
}

async function open(): Promise<void> {
  const embedUrl = findEmbedScriptUrl(document);
  if (!embedUrl) throw new Error('这个页面没有朗读音频');

  const narration = parseNarration(await fetchEmbedScript(embedUrl));
  if (!narration) throw new Error('没有从音频脚本里解析出音频地址');

  const article = await loadArticle();
  if (!article || article.paragraphs.length === 0) throw new Error('没有取到文章正文');

  const timeline = buildTimeline(article.paragraphs, narration.duration);
  overlay = createOverlay({
    title: article.title,
    timeline,
    duration: narration.duration,
    audioUrl: narration.audioUrl,
    onClose: () => {
      overlay = null;
    },
  });
}

async function toggle(): Promise<void> {
  // 再点一次＝关闭
  if (overlay) {
    overlay.destroy();
    overlay = null;
    return;
  }
  // 启动过程中连点：忽略后一次，避免建出两个界面
  if (starting) return;

  starting = true;
  try {
    await open();
  } catch (err) {
    showReadAlongNotice(`跟读启动失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    starting = false;
  }
}

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!isRaToggle(message)) return undefined;
  void toggle().finally(() => sendResponse({ ok: true }));
  return true;
});
