/**
 * 跟读模块专用的消息约定。
 *
 * 刻意不复用 src/shared/protocol.ts —— 那条链路是「点赞批量下载」的，
 * 跟读跟它没有任何共同状态。这里只借用 service worker 做一次跨域取脚本文本，
 * 其余全部在本目录内闭环。
 */

export const RA_KIND = {
  /** popup → 内容脚本：开关跟读模式 */
  TOGGLE: 'BEE_RA_TOGGLE',
  /** 内容脚本 → service worker：代取跨域脚本文本 */
  FETCH_TEXT: 'BEE_RA_FETCH_TEXT',
} as const;

/**
 * 允许代取的域名白名单。
 * service worker 是扩展身份，能绕过 CORS，所以绝不能变成「取任意 URL」的开放代理。
 */
export const RA_FETCH_ALLOWLIST = ['embed-audio.cnevids.com'] as const;

export type RaToggleMsg = { kind: typeof RA_KIND.TOGGLE };

export type RaFetchTextMsg = { kind: typeof RA_KIND.FETCH_TEXT; url: string };

export type RaFetchTextResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

export function isRaToggle(m: unknown): m is RaToggleMsg {
  if (typeof m !== 'object' || m === null) return false;
  return (m as { kind?: unknown }).kind === RA_KIND.TOGGLE;
}

export function isRaFetchText(m: unknown): m is RaFetchTextMsg {
  if (typeof m !== 'object' || m === null) return false;
  const o = m as { kind?: unknown; url?: unknown };
  return o.kind === RA_KIND.FETCH_TEXT && typeof o.url === 'string';
}

/** 只放行白名单域名，且必须是 https。 */
export function isAllowedFetchUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (RA_FETCH_ALLOWLIST as readonly string[]).includes(u.hostname);
  } catch {
    return false;
  }
}
