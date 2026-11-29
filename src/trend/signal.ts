/**
 * 走势判断（纯函数，不碰 DOM、不碰网络）。
 *
 * 规则直接来自 走势.md：
 *   信号一：黄金和股票一起跌 → 上半场，什么都别想，留现金。
 *   信号二：股票还在跌、黄金自己往上走 → 下半场发令枪，换黄金。
 * 两个信号都不成立时（同涨 / 金跌股涨 / 一方横盘），按「未触发」处理，
 * 不硬给方向，但把差在哪一侧说清楚。
 *
 * 「在跌 / 在涨」用一段时间的变化幅度判定，而不是只看当日一根 K 线：
 * 单日噪声太大，容易天天闪信号。
 */

export type Stance = 'cash' | 'gold' | 'idle';

export type Verdict = {
  stance: Stance;
  /** 徽标上的短结论 */
  label: string;
  /** 一句话理由 */
  reason: string;
};

export type SignalInput = {
  /** 黄金区间涨跌幅（%） */
  goldChange: number;
  /** 大盘区间涨跌幅（%） */
  indexChange: number;
  /** 区间长度（交易日），0 表示按当日涨跌 */
  days: number;
};

/** 变化超过这个幅度才算「在涨 / 在跌」，避免横盘时来回跳。 */
const THRESHOLD = 1;

type Side = 'up' | 'down' | 'flat';

function sideOf(change: number): Side {
  if (change >= THRESHOLD) return 'up';
  if (change <= -THRESHOLD) return 'down';
  return 'flat';
}

function pct(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
}

export function decide(input: SignalInput): Verdict {
  const gold = sideOf(input.goldChange);
  const stock = sideOf(input.indexChange);
  const window = input.days > 0 ? `${input.days} 个交易日` : '当日';
  const g = pct(input.goldChange);
  const s = pct(input.indexChange);

  if (gold === 'down' && stock === 'down') {
    return {
      stance: 'cash',
      label: '留现金',
      reason: `黄金 ${g}、股票 ${s}（${window}）：同跌，上半场，现金为王。`,
    };
  }

  if (gold === 'up' && stock === 'down') {
    return {
      stance: 'gold',
      label: '换黄金',
      reason: `股票 ${s}、黄金 ${g}（${window}）：股票在跌、黄金独涨，下半场发令枪。`,
    };
  }

  if (gold === 'up' && stock === 'up') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `黄金 ${g}、股票 ${s}（${window}）：同涨，风险偏好还在，两个信号都不成立。`,
    };
  }

  if (gold === 'down' && stock === 'up') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `股票 ${s}、黄金 ${g}（${window}）：资金在风险资产，还没到换金的时点。`,
    };
  }

  if (gold === 'down') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `黄金 ${g}、大盘横盘 ${s}（${window}）：缺「股票同跌」的确认，先观察。`,
    };
  }

  if (gold === 'up') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `黄金 ${g}、大盘横盘 ${s}（${window}）：黄金在涨，但股票没跌，还不构成发令枪。`,
    };
  }

  if (stock === 'down') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `大盘 ${s}、黄金横盘 ${g}（${window}）：等黄金自己向上走，才是下半场。`,
    };
  }

  if (stock === 'up') {
    return {
      stance: 'idle',
      label: '未触发',
      reason: `大盘 ${s}、黄金横盘 ${g}（${window}）：未触发。`,
    };
  }

  return {
    stance: 'idle',
    label: '未触发',
    reason: `两边波动都不足 ${THRESHOLD}%（${window}）：按兵不动。`,
  };
}
