/**
 * 生成 App 图标（零依赖）：蓝色圆角方块 + 白色手机轮廓 + 远程指针
 *   node tools/icon.mjs
 * 输出：android/res/drawable/icon.png（192×192）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePNG } from './png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 192;

// 圆角矩形有向距离（负数在内部）
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.min(Math.max(qx, qy), 0) + Math.sqrt(ax * ax + ay * ay) - r;
}

function sdCircle(px, py, cx, cy, r) {
  const dx = px - cx;
  const dy = py - cy;
  return Math.sqrt(dx * dx + dy * dy) - r;
}

const lerp = (a, b, t) => a + (b - a) * t;

/** 3×3 超采样估算覆盖率 */
function cover(fn) {
  let n = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (fn((i + 0.5) / 3, (j + 0.5) / 3) <= 0) n++;
    }
  }
  return n / 9;
}

const OUT = path.join(ROOT, 'android/res/drawable/icon.png');
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const png = encodePNG(SIZE, SIZE, (x, y) => {
  const u = x + 0.5;
  const v = y + 0.5;
  const c = SIZE / 2;

  // 背景圆角方块
  const bg = cover((sx, sy) => sdRoundRect(u + sx - 0.5, v + sy - 0.5, c, c, 88, 88, 40));
  const t = v / SIZE;
  let r = lerp(0x3b, 0x1d, t);
  let g = lerp(0x82, 0x4e, t);
  let b = lerp(0xf6, 0xd8, t);

  // 手机外框（白色描边）
  const phoneOuter = cover((sx, sy) => sdRoundRect(u + sx - 0.5, v + sy - 0.5, c, c + 2, 44, 70, 14));
  const phoneInner = cover((sx, sy) => sdRoundRect(u + sx - 0.5, v + sy - 0.5, c, c + 2, 34, 60, 8));
  const frame = Math.max(0, phoneOuter - phoneInner);

  // 屏幕内的小点（远程指针）
  const dot = cover((sx, sy) => sdCircle(u + sx - 0.5, v + sy - 0.5, c, c - 16, 12));

  let mix = frame * 0.96 + dot * 0.96;
  mix = Math.min(1, mix);
  r = lerp(r, 255, mix);
  g = lerp(g, 255, mix);
  b = lerp(b, 255, mix);

  // 圆角外的透明
  if (bg < 0.02) return [0, 0, 0];
  return [Math.round(r), Math.round(g), Math.round(b)];
});

fs.writeFileSync(OUT, png);
console.log('图标 →', OUT, (png.length / 1024).toFixed(1) + 'KB');
