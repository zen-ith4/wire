// scripts/tui/lib/format.mjs
//
// Formatting helpers for the read-only screens. Pure functions, no ink, no
// React — unit-tested in tests/tui/format.test.mjs.

// 0 B, 1.4 kB, 8.2 MB … binary units, one decimal above 1 kB.
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '?';
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

// 0s, 59s, 3m 12s, 2h 05m, 3d 04h — short and stable width-ish.
export function formatUptime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  const total = Math.floor(n / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

// ISO timestamp → HH:MM:SS in local time; falls back to the raw string.
export function formatClockTime(iso) {
  if (!iso) return '--:--:--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// ISO timestamp → YYYY-MM-DD HH:MM:SS (local), for the Overview clock block.
export function formatDateTime(iso) {
  if (!iso) return '(none)';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Signed millisecond delta: +2.0s, -350ms, 0.
export function formatDelta(ms) {
  const n = Number(ms) || 0;
  if (n === 0) return '0';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '+';
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}s`;
  return `${sign}${abs}ms`;
}
