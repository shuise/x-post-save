/**
 * 段落时间轴。
 *
 * 站点不提供任何逐词/逐句时间戳（官方播放器脚本里连 transcript 字段都没有，
 * 也没有任何字幕接口），所以时间只能推算。
 *
 * 关键：不能按「字符数」摊时间。实测那篇音频（Any Human Heart, 3012s）：
 *   纯朗读 2382.7s（79.1%）  静音 629.6s（20.9%）  共 1190 处停顿
 * 正文 32866 个字符里标点只有 864 个（2.6%），却贡献了 20.9% 的时长。
 * 按字符摊等于把标点的权重压低约 8 倍，误差会累积成明显的漂移。
 *
 * 所以按「朗读时间 ∝ 词数，停顿时间 ∝ 标点数」摊：
 *   5747 词 / 2382.7s -> 每个词 0.4146s（145.0 wpm）
 *   标点权重按实测停顿分布分档：句内 0.51s、句末 0.85s、段末再加 0.62s
 * 三者合计 631.8s，与实测 629.6s 吻合。
 *
 * 高亮粒度是「段」，所以对外只暴露段级 start/end。
 * 本文件是纯函数，不碰 DOM，方便单独验证。
 */

export type ParagraphSpan = {
  index: number;
  text: string;
  start: number;
  end: number;
};

export type Timeline = {
  spans: ParagraphSpan[];
  /** 每段权重（秒），拿到真实时长后要靠它重算 */
  weights: number[];
  total: number;
};

/* ---------------- 时长模型（常数实测自真实音频，见文件头） ---------------- */

const SEC_PER_WORD = 60 / 145;
const SEC_PER_INNER_MARK = 0.51;
const SEC_PER_SENTENCE_END = 0.85;
const SEC_PER_PARAGRAPH_END = 0.62;

export function buildTimeline(paragraphs: string[], duration: number): Timeline {
  const spans: ParagraphSpan[] = paragraphs.map((text, index) => ({
    index,
    text,
    start: 0,
    end: 0,
  }));
  const weights = paragraphs.map(weightOf);

  const total = weights.reduce((sum, w) => sum + w, 0) || 1;
  assignTimes(spans, weights, total, duration);
  return { spans, weights, total };
}

function weightOf(text: string): number {
  return (
    wordCount(text) * SEC_PER_WORD +
    innerMarkCount(text) * SEC_PER_INNER_MARK +
    sentenceEndCount(text) * SEC_PER_SENTENCE_END +
    SEC_PER_PARAGRAPH_END
  );
}

/** 英文按空白分词；纯标点不算词。 */
function wordCount(text: string): number {
  let count = 0;
  for (const token of text.split(/\s+/)) {
    if (/[A-Za-z0-9]/.test(token)) count += 1;
  }
  return count;
}

/** 段内标点：逗号/分号/冒号/破折号。句末标点单独算，所以这里不收 . ! ? 。 */
function innerMarkCount(text: string): number {
  return text.match(/[,;:—–]/g)?.length ?? 0;
}

/**
 * 句末标点计数，允许后面跟收尾引号/括号。
 * 段级粒度下没必要做得太细 —— 就算把 "Mr." 误判成句末，
 * 也只影响 0.85s，而一段平均 29s。
 */
function sentenceEndCount(text: string): number {
  return text.match(/[.!?…]+["'”’)\]]*(?=\s|$)/g)?.length ?? 0;
}

/**
 * 时长可能在两个时刻拿到：嵌入脚本里写死的、和 audio.duration 的真实值。
 * 后者更准，拿到就重算一遍 —— 段数不变，所以 DOM 不用重建。
 */
export function assignTimes(
  spans: ParagraphSpan[],
  weights: number[],
  total: number,
  duration: number,
): void {
  let accumulated = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span) continue;
    span.start = (accumulated / total) * duration;
    accumulated += weights[i] ?? 1;
    span.end = (accumulated / total) * duration;
  }
}

/** 二分找 t 落在哪一段。t 是模型时间（调用方已扣掉偏移）。 */
export function spanIndexAt(spans: ParagraphSpan[], t: number): number {
  if (spans.length === 0) return -1;
  let lo = 0;
  let hi = spans.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid];
    if (!span) break;
    if (t < span.start) {
      hi = mid - 1;
    } else {
      best = mid;
      lo = mid + 1;
    }
  }
  return best;
}
