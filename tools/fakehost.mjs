/**
 * 模拟被控端（测试用）—— 让你在没有安卓手机时也能把整条链路跑通
 *
 *   node tools/fakehost.mjs [ws://127.0.0.1:8787/ws]
 *
 * 连上后终端会打印 6 位配对码；浏览器打开 http://127.0.0.1:8787 输入配对码，
 * 就能看到这里生成的模拟手机画面，点击会留下红点，用来验证「画面 + 输入」双通道。
 */
import { encodePNG } from './png.mjs';

const URL = process.argv[2] || 'ws://127.0.0.1:8787/ws';
const W = 480, H = 1024;
const FPS = 6;

let ws = null;
let code = '';
let seq = 0;
let tap = null;
let t0 = Date.now();

function connect() {
  ws = new WebSocket(URL);
  ws.binaryType = 'arraybuffer';

  ws.addEventListener('open', () => {
    console.log('已连接中继服务器，注册房间…');
    ws.send(JSON.stringify({ t: 'host-register', name: '模拟手机（测试）' }));
  });

  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.t === 'code') {
        code = m.code;
        console.log('');
        console.log('  ╔══════════════════════════════╗');
        console.log(`  ║   配对码：  ${code}         ║`);
        console.log('  ╚══════════════════════════════╝');
        console.log(`  浏览器打开 http://127.0.0.1:8787 输入上面的数字`);
        console.log('');
      } else if (m.t === 'tap') {
        tap = { x: m.x, y: m.y, at: Date.now() };
        console.log('  ← tap', m.x.toFixed(3), m.y.toFixed(3));
      } else if (m.t === 'swipe') {
        tap = { x: m.x2, y: m.y2, at: Date.now(), swipe: true };
        console.log('  ← swipe', `${m.x1.toFixed(2)},${m.y1.toFixed(2)} → ${m.x2.toFixed(2)},${m.y2.toFixed(2)}`, m.ms + 'ms');
      } else if (m.t === 'key') {
        console.log('  ← key', m.k);
      } else if (m.t === 'clip') {
        console.log('  ← clip', JSON.stringify(m.s));
      } else if (m.t === 'ping') {
        ws.send(JSON.stringify({ t: 'pong', ts: m.ts }));
      } else if (m.t === 'quality') {
        console.log('  ← quality', JSON.stringify(m));
      } else if (m.t === 'peer-joined') {
        console.log('  ✓ 控制端已加入，开始推画面');
        if (!timer) start();
      }
    }
  });

  ws.addEventListener('close', () => {
    console.log('连接断开，3 秒后重连…');
    timer = null;
    setTimeout(connect, 3000);
  });

  ws.addEventListener('error', () => {});
}

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function render(frame) {
  const t = frame / FPS;
  const dot = tap && Date.now() - tap.at < 1200 ? tap : null;

  return encodePNG(W, H, (x, y) => {
    // 壁纸渐变
    let r = Math.round(lerp(16, 26, y / H));
    let g = Math.round(lerp(22, 44, x / W));
    let b = Math.round(lerp(34, 74, (x + y) / (W + H)));

    // 顶部状态栏
    if (y < 44) {
      r = 10; g = 14; b = 20;
      if (x > 20 && x < 60 && y > 18 && y < 26) { r = 200; g = 210; b = 225; }
      if (x > W - 70 && x < W - 20 && y > 16 && y < 28) { r = 160; g = 170; b = 190; }
    }

    // 时间大字块（模拟时钟数字）
    const cx = W / 2;
    if (y > 90 && y < 150) {
      const dx = Math.abs(x - cx);
      if (dx < 12 && (y % 6 < 3)) { r = 230; g = 240; b = 255; }
      if (dx > 55 && dx < 79 && Math.abs(y - 120) < 22) { r = 56; g = 96; b = 140; }
    }

    // 图标网格 3×4
    const cols = 3, rows = 3, iw = 86, ih = 86, gapX = 34, gapY = 40;
    const gridW = cols * iw + (cols - 1) * gapX;
    const ox = (W - gridW) / 2;
    const oy = 250;
    const colors = [
      [64, 140, 255], [46, 204, 143], [255, 138, 76],
      [168, 96, 255], [255, 86, 110], [40, 200, 210],
      [245, 196, 66], [120, 200, 90], [90, 120, 255],
    ];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const ix = ox + col * (iw + gapX);
        const iy = oy + row * (ih + gapY);
        // 圆角矩形近似
        const rad = 22;
        const dx = Math.max(ix + rad - x, 0, x - (ix + iw - rad));
        const dy = Math.max(iy + rad - y, 0, y - (iy + ih - rad));
        if (x >= ix && x <= ix + iw && y >= iy && y <= iy + ih && dx * dx + dy * dy <= rad * rad) {
          const c = colors[row * cols + col];
          const sh = 1 - (y - iy) / ih * 0.25;
          r = Math.round(c[0] * sh); g = Math.round(c[1] * sh); b = Math.round(c[2] * sh);
        }
      }
    }

    // 底部 dock
    if (y > H - 110 && y < H - 30) {
      const bx = 40, bw = W - 80;
      if (x > bx && x < bx + bw) {
        const rad = 26;
        const dx = Math.max(bx + rad - x, 0, x - (bx + bw - rad));
        const dy = Math.max(H - 110 + rad - y, 0, y - (H - 30 - rad));
        if (dx * dx + dy * dy <= rad * rad) { r = 26; g = 34; b = 48; }
      }
      // dock 里三个点
      for (let i = 0; i < 3; i++) {
        const px = W / 2 - 70 + i * 70, py = H - 70;
        if ((x - px) ** 2 + (y - py) ** 2 < 16 * 16) { r = 120; g = 150; b = 200; }
      }
    }

    // 运动的圆（证明是实时画面）
    const mx = W / 2 + Math.sin(t * 1.4) * 120;
    const my = 190 + Math.cos(t * 1.1) * 24;
    if ((x - mx) ** 2 + (y - my) ** 2 < 13 * 13) { r = 76; g = 141; b = 255; }

    // 点击红点
    if (dot) {
      const px = dot.x * W, py = dot.y * H;
      const d2 = (x - px) ** 2 + (y - py) ** 2;
      if (d2 < 26 * 26) { r = 255; g = 70; b = 90; }
      else if (d2 < 40 * 40) { r = Math.min(255, r + 80); g = Math.min(255, g + 20); b = Math.min(255, b + 20); }
    }

    return [clamp(r, 0, 255) | 0, clamp(g, 0, 255) | 0, clamp(b, 0, 255) | 0];
  });
}

let timer = null;
function start() {
  const tick = () => {
    if (!ws || ws.readyState !== 1) return;
    const png = render(seq++);
    // 二进制帧：[0x01][seq:4][图片数据]
    const head = Buffer.alloc(5);
    head[0] = 1;
    head.writeUInt32BE(seq & 0xffffffff, 1);
    ws.send(Buffer.concat([head, png]));
    timer = setTimeout(tick, 1000 / FPS);
  };
  tick();
}

connect();
