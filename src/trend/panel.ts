/**
 * popup 里的「走势」区块。
 *
 * 自成一体：样式带 tr- 前缀、运行时注入，DOM 也自己建，
 * 不读写 popup 其它元素，也不依赖 styles.css 里的类。
 * 入口只有一个挂载函数，调用方给一个空容器就行。
 */

import { fetchSnapshot, type Kline, type Quote } from './quote';
import { decide, type Stance } from './signal';

const STYLE_ID = 'bee-trend-style';
/** 判断「在涨 / 在跌」用的回看窗口（交易日）。 */
const WINDOW_DAYS = 20;
/** 小图最多画多少个点。 */
const SPARK_POINTS = 30;

const CSS = `
.tr { margin-top: 12px; padding-top: 12px; border-top: 1px solid #e3e6ea; }
.tr__head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.tr__title { font-size: 12px; font-weight: 600; letter-spacing: .04em; color: #6b7280; }
.tr__refresh {
  appearance: none; border: 1px solid #e3e6ea; background: #ffffff; color: #1c1e21;
  font: 400 11px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  padding: 3px 8px; border-radius: 6px; cursor: pointer;
}
.tr__refresh:disabled { opacity: .45; cursor: default; }
.tr__verdict { display: flex; align-items: center; gap: 8px; padding: 9px 10px; border-radius: 8px; background: #f6f7f9; }
.tr__badge {
  flex: none; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  background: #eceef1; color: #5c636e;
}
.tr--cash .tr__badge { background: #e6eef9; color: #2b5b9c; }
.tr--gold .tr__badge { background: #fdf0d5; color: #8a5a00; }
.tr--fail .tr__badge { background: #fbe9e9; color: #a63a3a; }
.tr__reason {
  margin: 0; font-size: 11px; line-height: 1.5; color: #3c4046;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
.tr__rows { display: flex; flex-direction: column; gap: 7px; margin-top: 10px; }
.tr__row { display: grid; grid-template-columns: 1fr auto 60px; align-items: center; gap: 8px; }
.tr__name { font-size: 12px; line-height: 1.35; color: #1c1e21; }
.tr__win { display: block; font-size: 10px; color: #8a9099; font-variant-numeric: tabular-nums; }
.tr__price { text-align: right; font-size: 12px; line-height: 1.35; font-variant-numeric: tabular-nums; color: #1c1e21; }
.tr__pct { display: block; font-size: 10px; }
.tr__up { color: #c0392b; }
.tr__down { color: #2f8a5b; }
.tr__spark { display: block; width: 60px; height: 22px; }
.tr__foot {
  margin: 8px 0 0; font-size: 10px; line-height: 1.5; color: #8a9099;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
`;

type Asset = {
  quote: Quote;
  kline: Kline;
  /** 实际用到的回看交易日数，0 表示 K 线不足、退回当日涨跌 */
  windowDays: number;
  windowChange: number;
};

function assetOf(quote: Quote, kline: Kline): Asset {
  const closes = kline.closes;
  const days = Math.min(WINDOW_DAYS, Math.max(0, closes.length - 1));
  const last = closes[closes.length - 1];
  const base = closes[closes.length - 1 - days];
  const change =
    days >= 1 && last !== undefined && base !== undefined ? (last / base - 1) * 100 : quote.changePct;
  return { quote, kline, windowDays: days, windowChange: change };
}

function pct(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function pctClass(value: number): string {
  return value >= 0 ? 'tr__up' : 'tr__down';
}

function sparkline(closes: number[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'tr__spark');
  svg.setAttribute('viewBox', '0 0 60 22');
  svg.setAttribute('aria-hidden', 'true');

  const data = closes.slice(-SPARK_POINTS);
  if (data.length < 2) return svg;

  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const step = 58 / (data.length - 1);
  const points = data
    .map((value, i) => `${(1 + i * step).toFixed(2)},${(20 - ((value - min) / span) * 18).toFixed(2)}`)
    .join(' ');

  const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', points);
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', (data[data.length - 1] ?? 0) >= (data[0] ?? 0) ? '#c0392b' : '#2f8a5b');
  line.setAttribute('stroke-width', '1.2');
  line.setAttribute('stroke-linejoin', 'round');
  line.setAttribute('stroke-linecap', 'round');
  svg.append(line);
  return svg;
}

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

const SKELETON = `
<header class="tr__head">
  <span class="tr__title">走势</span>
  <button class="tr__refresh" type="button">刷新</button>
</header>
<div class="tr__verdict">
  <span class="tr__badge">读取中</span>
  <p class="tr__reason">正在取黄金与大盘行情…</p>
</div>
<div class="tr__rows"></div>
<p class="tr__foot"></p>
`;

export function mountTrendPanel(container: HTMLElement): void {
  if (container.dataset.mounted === 'true') return;
  container.dataset.mounted = 'true';
  ensureStyles();

  const section = document.createElement('section');
  section.className = 'tr';
  section.innerHTML = SKELETON;
  container.append(section);

  const refreshEl = section.querySelector<HTMLButtonElement>('.tr__refresh');
  const badgeEl = section.querySelector<HTMLElement>('.tr__badge');
  const reasonEl = section.querySelector<HTMLElement>('.tr__reason');
  const rowsEl = section.querySelector<HTMLElement>('.tr__rows');
  const footEl = section.querySelector<HTMLElement>('.tr__foot');
  if (!refreshEl || !badgeEl || !reasonEl || !rowsEl || !footEl) return;

  const refresh = refreshEl;
  const badge = badgeEl;
  const reason = reasonEl;
  const rows = rowsEl;
  const foot = footEl;

  let busy = false;

  function setVerdict(label: string, text: string, stance: Stance | 'fail' | null): void {
    section.classList.remove('tr--cash', 'tr--gold', 'tr--idle', 'tr--fail');
    if (stance) section.classList.add(`tr--${stance}`);
    badge.textContent = label;
    reason.textContent = text;
  }

  function renderRow(asset: Asset): void {
    const row = document.createElement('div');
    row.className = 'tr__row';

    const name = document.createElement('div');
    name.className = 'tr__name';
    name.textContent = asset.quote.name;
    const win = document.createElement('span');
    win.className = 'tr__win';
    win.textContent =
      asset.windowDays > 0 ? `${asset.windowDays} 日 ${pct(asset.windowChange)}` : 'K 线不足，按当日';
    name.append(win);

    const price = document.createElement('div');
    price.className = 'tr__price';
    price.append(document.createTextNode(asset.quote.price.toFixed(2)));
    const today = document.createElement('span');
    today.className = `tr__pct ${pctClass(asset.quote.changePct)}`;
    today.textContent = `${pct(asset.quote.changePct)} 今日`;
    price.append(today);

    row.append(name, price, sparkline(asset.kline.closes));
    rows.append(row);
  }

  async function load(): Promise<void> {
    if (busy) return;
    busy = true;
    refresh.disabled = true;
    rows.textContent = '';
    foot.textContent = '';
    setVerdict('读取中', '正在取黄金与大盘行情…', null);

    try {
      const snapshot = await fetchSnapshot();
      if (!snapshot) {
        setVerdict('取数失败', '行情接口没有响应，点「刷新」重试。', 'fail');
        return;
      }

      const gold = assetOf(snapshot.gold, snapshot.goldKline);
      const index = assetOf(snapshot.index, snapshot.indexKline);
      const verdict = decide({
        goldChange: gold.windowChange,
        indexChange: index.windowChange,
        days: Math.min(gold.windowDays, index.windowDays),
      });

      setVerdict(verdict.label, verdict.reason, verdict.stance);
      renderRow(gold);
      renderRow(index);

      const date =
        snapshot.goldKline.dates[snapshot.goldKline.dates.length - 1] ??
        snapshot.indexKline.dates[snapshot.indexKline.dates.length - 1] ??
        '';
      foot.textContent = `${date ? `数据日期 ${date} · ` : ''}房价未接入（站点需浏览器渲染），信号只按黄金与大盘判定。`;
    } catch (err) {
      setVerdict('取数失败', `行情接口出错：${err instanceof Error ? err.message : String(err)}`, 'fail');
    } finally {
      busy = false;
      refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', () => {
    void load();
  });
  void load();
}
