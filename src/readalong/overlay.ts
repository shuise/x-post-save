import { assignTimes, spanIndexAt, type Timeline } from './timeline';

/**
 * 跟读界面。
 *
 * 全部塞在 Shadow DOM 里，不碰原页面的类名和样式 —— 这样 New Yorker 改版时
 * 不会因为选择器冲突把界面弄坏，反过来也一样。
 * 结构：顶部标题条 + 中间可滚动正文（一段一个 <p>）+ 底部固定播放条。
 *
 * 高亮粒度是「段」：站点没有时间戳，时间只能推算，段级高亮把段内的
 * 推算误差藏起来看不见，只要求段边界大致对得上。剩下的固定偏差
 * （比如音频开头有一段朗读标题）交给播放条上的「高亮延后」秒数让用户自己调。
 */

export type OverlayOptions = {
  title: string;
  timeline: Timeline;
  /** 嵌入脚本里给的时长，为 0 表示还没拿到 */
  duration: number;
  audioUrl: string;
  onClose?: () => void;
};

export type Overlay = { destroy(): void };

const HOST_ID = 'bee-readalong-host';
const NOTICE_ID = 'bee-readalong-notice';
const SPEEDS = ['0.5', '0.75', '1', '1.25', '1.5', '2'];
/** 偏移上下限，够覆盖任何合理的片头长度。 */
const OFFSET_LIMIT = 600;
/** 用户自己滚过之后，这段时间内不抢滚动条。 */
const SCROLL_HOLD_MS = 4000;

const SKELETON = `
<header class="ra__bar">
  <div class="ra__heading">
    <strong class="ra__title"></strong>
    <span class="ra__sub">小蜜蜂 · 跟读</span>
  </div>
  <button class="ra__close" type="button">退出</button>
</header>
<main class="ra__body"><div class="ra__col"></div></main>
<footer class="ra__player">
  <button class="ra__btn" data-act="prev" type="button">上一段</button>
  <button class="ra__btn ra__btn--play" data-act="play" type="button">播放</button>
  <button class="ra__btn" data-act="next" type="button">下一段</button>
  <input class="ra__seek" type="range" min="0" max="1000" value="0" step="1" aria-label="播放进度" />
  <span class="ra__time">00:00 / 00:00</span>
  <label class="ra__speed">倍速<select class="ra__speed-select" aria-label="播放速度"></select></label>
  <span class="ra__align">
    <label class="ra__align-label">高亮延后
      <input class="ra__offset" type="number" step="0.5" value="0" aria-label="高亮延后秒数" />
      秒
    </label>
    <button class="ra__btn" data-act="reset" type="button">归零</button>
  </span>
</footer>
`;

const CSS = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: block;
}
.ra {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  color: #1c1e21;
  font: 400 17px/1.75 Georgia, "Times New Roman", "Songti SC", serif;
}
.ra__bar {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 20px; border-bottom: 1px solid #e3e6ea; background: #ffffff;
}
.ra__heading { flex: 1; min-width: 0; }
.ra__title {
  display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font: 600 15px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: #1c1e21;
}
.ra__sub {
  font: 400 11px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  color: #6b7280; letter-spacing: .04em;
}
.ra__close {
  appearance: none; border: 1px solid #e3e6ea; background: #ffffff; color: #1c1e21;
  padding: 5px 12px; border-radius: 6px; cursor: pointer;
  font: 400 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
.ra__close:hover { border-color: #c8ccd2; }
.ra__body { flex: 1; overflow-y: auto; }
.ra__col { max-width: 700px; margin: 0 auto; padding: 32px 24px 80px; }
.ra__p {
  margin: 0 -6px 20px; padding: 2px 6px;
  border-radius: 4px; cursor: pointer;
  transition: background-color 120ms ease;
}
.ra__p:hover { background: rgba(242, 164, 19, .14); }
.ra__p.is-on { background: rgba(242, 164, 19, .30); box-shadow: inset 3px 0 0 #d18a00; }
.ra__player {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 10px 20px; border-top: 1px solid #e3e6ea; background: #f6f7f9;
  font: 400 12px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
.ra__btn {
  appearance: none; border: 1px solid #e3e6ea; background: #ffffff; color: #1c1e21;
  padding: 5px 10px; border-radius: 6px; cursor: pointer; font: inherit;
}
.ra__btn:hover { border-color: #c8ccd2; }
.ra__btn--play {
  background: #f2a413; border-color: #d18a00; color: #3a2a00; font-weight: 600; min-width: 64px;
}
.ra__seek { flex: 1; min-width: 160px; accent-color: #f2a413; }
.ra__time { font-variant-numeric: tabular-nums; color: #6b7280; white-space: nowrap; }
.ra__speed { display: inline-flex; align-items: center; gap: 6px; color: #6b7280; }
.ra__speed-select {
  font: inherit; padding: 4px 6px; border-radius: 6px;
  border: 1px solid #e3e6ea; background: #ffffff; color: #1c1e21;
}
.ra__align { display: inline-flex; align-items: center; gap: 6px; }
.ra__align-label {
  display: inline-flex; align-items: center; gap: 4px; color: #6b7280; white-space: nowrap;
}
.ra__offset {
  width: 66px; font: inherit; padding: 4px 6px; border-radius: 6px;
  border: 1px solid #e3e6ea; background: #ffffff; color: #1c1e21;
  font-variant-numeric: tabular-nums;
}
`;

const NOTICE_CSS = `
:host {
  all: initial;
  position: fixed; left: 0; right: 0; bottom: 0;
  z-index: 2147483647; display: block; padding: 12px 16px; pointer-events: none;
}
.n {
  max-width: 720px; margin: 0 auto; padding: 10px 14px;
  border: 1px solid #f0c4c4; border-left-width: 3px; border-radius: 8px;
  background: #ffffff; color: #d64545; box-shadow: 0 6px 18px rgba(0, 0, 0, .18);
  font: 400 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
`;

function need<T extends Element>(root: ParentNode, selector: string): T {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`跟读界面缺少 ${selector}`);
  return el as T;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi);
}

export function createOverlay(options: OverlayOptions): Overlay {
  const host = document.createElement('div');
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = CSS;

  const root = document.createElement('div');
  root.className = 'ra';
  root.innerHTML = SKELETON;
  shadow.append(style, root);

  const titleEl = need<HTMLElement>(shadow, '.ra__title');
  const closeBtn = need<HTMLButtonElement>(shadow, '.ra__close');
  const col = need<HTMLElement>(shadow, '.ra__col');
  const body = need<HTMLElement>(shadow, '.ra__body');
  const playBtn = need<HTMLButtonElement>(shadow, '[data-act="play"]');
  const prevBtn = need<HTMLButtonElement>(shadow, '[data-act="prev"]');
  const nextBtn = need<HTMLButtonElement>(shadow, '[data-act="next"]');
  const resetBtn = need<HTMLButtonElement>(shadow, '[data-act="reset"]');
  const offsetInput = need<HTMLInputElement>(shadow, '.ra__offset');
  const seek = need<HTMLInputElement>(shadow, '.ra__seek');
  const timeEl = need<HTMLElement>(shadow, '.ra__time');
  const speedSelect = need<HTMLSelectElement>(shadow, '.ra__speed-select');

  titleEl.textContent = options.title || 'New Yorker 跟读';

  /* ---------------- 正文：一段一个 <p>，直接作为高亮目标 ---------------- */

  const pEls = options.timeline.spans.map((span) => {
    const p = document.createElement('p');
    p.className = 'ra__p';
    p.dataset.i = String(span.index);
    p.textContent = span.text;
    col.appendChild(p);
    return p;
  });

  /* ---------------- 音频 ---------------- */

  const audio = new Audio(options.audioUrl);
  audio.preload = 'metadata';
  audio.playbackRate = 1;
  if (options.duration > 0) {
    assignTimes(options.timeline.spans, options.timeline.weights, options.timeline.total, options.duration);
  }

  // 页面自带的朗读播放器就压在下面，不停掉会跟这里一起响
  for (const el of document.querySelectorAll('audio')) el.pause();

  // 覆盖层期间锁住页面滚动，退出时还原
  const previousOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';

  /* ---------------- 状态 ---------------- */

  let currentIndex = -1;
  /** 高亮相对音频延后的秒数：模型时间 = 播放位置 - offset */
  let offset = 0;
  let seeking = false;
  let manualScrollUntil = 0;

  function durationSec(): number {
    const d = audio.duration;
    if (Number.isFinite(d) && d > 0) return d;
    // 元数据还没到时先用脚本里写死的；两者都没有就返回 0，调用方会跳过绘制
    return options.duration;
  }

  function paint(index: number): void {
    if (index === currentIndex) return;
    const previous = pEls[currentIndex];
    if (previous) previous.classList.remove('is-on');
    currentIndex = index;

    const el = pEls[index];
    if (!el) return;
    el.classList.add('is-on');
    if (Date.now() > manualScrollUntil) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  function repaint(): void {
    if (durationSec() <= 0) return;
    paint(spanIndexAt(options.timeline.spans, audio.currentTime - offset));
  }

  function renderTime(): void {
    const total = durationSec();
    if (total <= 0) return;
    timeEl.textContent = `${formatTime(audio.currentTime)} / ${formatTime(total)}`;
    if (!seeking) seek.value = String(Math.round((audio.currentTime / total) * 1000));
  }

  /** 跳到第 index 段的真实位置 —— 段的模型时间加上用户设的偏移。 */
  function seekTo(index: number): void {
    const span = options.timeline.spans[index];
    if (!span) return;
    audio.currentTime = Math.max(0, span.start + offset);
  }

  function step(delta: number): void {
    const base = currentIndex < 0 ? 0 : currentIndex;
    let target = base + delta;
    if (delta < 0 && currentIndex >= 0) {
      const span = options.timeline.spans[currentIndex];
      // 已经播进去超过 2 秒了，先回到本段开头，符合听读时的直觉
      if (span && audio.currentTime - (span.start + offset) > 2) target = currentIndex;
    }
    const last = options.timeline.spans.length - 1;
    seekTo(clamp(target, 0, last));
    if (audio.paused) void audio.play().catch(() => undefined);
  }

  async function togglePlay(): Promise<void> {
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        showReadAlongNotice('音频播放失败，地址可能已失效。');
      }
    } else {
      audio.pause();
    }
  }

  /* ---------------- 事件 ---------------- */

  audio.addEventListener('timeupdate', () => {
    repaint();
    renderTime();
  });
  audio.addEventListener('play', () => {
    playBtn.textContent = '暂停';
  });
  audio.addEventListener('pause', () => {
    playBtn.textContent = '播放';
  });
  audio.addEventListener('loadedmetadata', () => {
    const d = audio.duration;
    if (Number.isFinite(d) && d > 0) {
      assignTimes(options.timeline.spans, options.timeline.weights, options.timeline.total, d);
      currentIndex = -1;
      repaint();
      renderTime();
    }
  });

  playBtn.addEventListener('click', () => void togglePlay());
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));

  // 用户自己填秒数对齐：高亮比朗读快就调大，慢就调小
  offsetInput.addEventListener('input', () => {
    const value = Number(offsetInput.value);
    if (!Number.isFinite(value)) return;
    offset = clamp(value, -OFFSET_LIMIT, OFFSET_LIMIT);
    currentIndex = -1;
    repaint();
  });
  offsetInput.addEventListener('change', () => {
    offsetInput.value = String(offset);
  });
  resetBtn.addEventListener('click', () => {
    offset = 0;
    offsetInput.value = '0';
    currentIndex = -1;
    repaint();
  });

  speedSelect.addEventListener('change', () => {
    const rate = Number(speedSelect.value);
    audio.playbackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
  });

  seek.addEventListener('input', () => {
    seeking = true;
    audio.currentTime = (Number(seek.value) / 1000) * durationSec();
  });
  seek.addEventListener('change', () => {
    seeking = false;
  });

  // 点任意一段＝跳到那段
  col.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const paraEl = target.closest('.ra__p');
    if (!(paraEl instanceof HTMLElement)) return;
    const index = Number(paraEl.dataset.i);
    if (Number.isInteger(index)) seekTo(index);
  });

  // 用户自己滚动时让出滚动权，否则高亮会把页面拽回去
  const holdScroll = (): void => {
    manualScrollUntil = Date.now() + SCROLL_HOLD_MS;
  };
  body.addEventListener('wheel', holdScroll, { passive: true });
  body.addEventListener('touchmove', holdScroll, { passive: true });

  const onKeydown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') destroy();
  };
  document.addEventListener('keydown', onKeydown, true);

  for (const speed of SPEEDS) {
    const option = document.createElement('option');
    option.value = speed;
    option.textContent = `${speed}x`;
    speedSelect.append(option);
  }
  speedSelect.value = '1';
  renderTime();

  closeBtn.addEventListener('click', () => destroy());
  document.documentElement.appendChild(host);

  function destroy(): void {
    document.removeEventListener('keydown', onKeydown, true);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    document.documentElement.style.overflow = previousOverflow;
    host.remove();
    options.onClose?.();
  }

  return { destroy };
}

/** 启动失败时在页面底部给一条红条，不做成静默失败。 */
export function showReadAlongNotice(text: string): void {
  const host = document.createElement('div');
  host.id = NOTICE_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = NOTICE_CSS;

  const box = document.createElement('div');
  box.className = 'n';
  box.textContent = text;

  shadow.append(style, box);
  document.documentElement.appendChild(host);
  window.setTimeout(() => host.remove(), 8000);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
