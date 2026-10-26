/**
 * 音频地址不在 DOM 上，藏在 CNE（Condé Nast）的嵌入脚本里。
 *
 * 页面上的样子：
 *   <script id="cneaudio-embed-xxxx" src="https://embed-audio.cnevids.com/script/narrated/<uuid>?skin=the-new-yorker&target=xxxx">
 * 该脚本的正文里内联了一段赋值：
 *   var data = {... "files":["https://audio-resources.cnevids.com/audio/narrated/<uuid>-<ts>.mp3"], "duration":3012};
 *
 * 所以流程是：拿 script.src → 交给 service worker 取文本 → 在这里解析。
 * 解析不出来就返回 null，绝不猜一个地址出来。
 */

export type Narration = {
  audioUrl: string;
  /** 脚本里给的时长（秒）。为 0 表示不可信，调用方用 audio.duration 兜底。 */
  duration: number;
};

/**
 * 不带 /g：带 g 的正则 exec 会记住 lastIndex，跨次调用互相干扰。
 *
 * 注意引号前的反斜杠是可选的 —— 实测同一段脚本里转义并不统一：
 * URL 是裸的，而 "duration" 是以 \"duration\" 的形式出现的。
 * 所以两种写法都得吃下来，URL 再统一去掉反斜杠还原。
 */
const MP3_RE = /https:\\?\/\\?\/[^\s"']+?\.mp3/;
const DURATION_RE = /\\?"duration\\?"\s*:\s*(\d+)/;

export function parseNarration(scriptText: string): Narration | null {
  const matched = MP3_RE.exec(scriptText)?.[0];
  if (!matched) return null;
  const audioUrl = matched.replace(/\\/g, '');

  const raw = DURATION_RE.exec(scriptText)?.[1];
  const duration = raw ? Number(raw) : 0;
  return { audioUrl, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 };
}

/** 靠 src 认，别靠 id —— id 是 cneaudio-embed-<hash>，hash 每次都变。 */
export function findEmbedScriptUrl(doc: Document): string | null {
  const el = doc.querySelector<HTMLScriptElement>('script[src*="embed-audio.cnevids.com"]');
  const src = el?.src ?? '';
  return src.startsWith('https://embed-audio.cnevids.com/') ? src : null;
}
