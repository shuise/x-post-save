/**
 * 行情取数（走势功能专用，不依赖项目里其它模块）。
 *
 * 数据源是东方财富公开行情接口：
 *   黄金 118.AU9999  上海黄金交易所黄金 9999
 *   大盘 1.000001    上证指数
 * 这两个 secid 实测可用；接口返回的数值要除以 10^f59 才是真实价格。
 *
 * 只做 GET，不带 cookie。扩展有对应 host 权限即可跨域。
 */

export type Quote = {
  name: string;
  price: number;
  /** 当日涨跌幅（%） */
  changePct: number;
};

export type Kline = {
  /** 交易日，形如 2026-11-27 */
  dates: string[];
  closes: number[];
};

export type Snapshot = {
  gold: Quote;
  index: Quote;
  goldKline: Kline;
  indexKline: Kline;
};

const SECID = {
  gold: '118.AU9999',
  index: '1.000001',
} as const;

/** 实时报价域名，主站不通时退到延时站。 */
const QUOTE_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
/** K 线走另一个域名。 */
const KLINE_HOSTS = ['https://push2his.eastmoney.com', 'https://push2.eastmoney.com'];

type RawQuote = {
  f43?: number; // 最新价（整数，需按 f59 缩放）
  f58?: string; // 名称
  f59?: number; // 小数位数
  f170?: number; // 涨跌幅（百分数的 100 倍）
};

async function getJson(hosts: string[], path: string): Promise<unknown | null> {
  for (const host of hosts) {
    try {
      const res = await fetch(`${host}${path}`, { credentials: 'omit' });
      if (!res.ok) continue;
      return await res.json();
    } catch {
      /* 换下一个域名 */
    }
  }
  return null;
}

async function fetchQuote(secid: string): Promise<Quote | null> {
  const json = (await getJson(
    QUOTE_HOSTS,
    `/api/qt/stock/get?secid=${secid}&fields=f43,f58,f59,f170`,
  )) as { data?: RawQuote } | null;

  const data = json?.data;
  if (!data || typeof data.f43 !== 'number' || typeof data.f59 !== 'number') return null;

  const scale = 10 ** data.f59;
  return {
    name: data.f58 ?? secid,
    price: data.f43 / scale,
    changePct: (data.f170 ?? 0) / 100,
  };
}

async function fetchKline(secid: string, limit: number): Promise<Kline> {
  const json = (await getJson(
    KLINE_HOSTS,
    `/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2&fields2=f51,f53&klt=101&fqt=1&end=20500101&lmt=${limit}`,
  )) as { data?: { klines?: string[] } } | null;

  const dates: string[] = [];
  const closes: number[] = [];
  for (const row of json?.data?.klines ?? []) {
    const [date, close] = row.split(',');
    const value = Number(close);
    if (!date || !Number.isFinite(value)) continue;
    dates.push(date);
    closes.push(value);
  }
  return { dates, closes };
}

export async function fetchSnapshot(): Promise<Snapshot | null> {
  const [gold, index, goldKline, indexKline] = await Promise.all([
    fetchQuote(SECID.gold),
    fetchQuote(SECID.index),
    fetchKline(SECID.gold, 60),
    fetchKline(SECID.index, 60),
  ]);

  // 报价是硬要求；K 线缺了只是没有走势小图，不影响判断
  if (!gold || !index) return null;
  return { gold, index, goldKline, indexKline };
}
