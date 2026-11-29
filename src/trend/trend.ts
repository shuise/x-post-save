/**
 * 走势区块的独立入口。
 *
 * 单独打包成 trend.js，由 popup.html 单独引入，
 * 不改 popup.ts、不共享状态：删除这个 script 标签就完全移除该功能。
 */

import { mountTrendPanel } from './panel';

function boot(): void {
  const root = document.getElementById('trend-root');
  if (root instanceof HTMLElement) mountTrendPanel(root);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
