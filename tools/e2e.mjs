/**
 * 端到端协议测试（零依赖，用 Node 自带的 WebSocket）
 *
 *   node tools/e2e.mjs
 *
 * 覆盖：房间注册 / 错误配对码 / 正确加入 / 控制指令下发 / 二进制画面上行 /
 *       ping-pong / 主机掉线通知
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8899 + Math.floor(Math.random() * 60);
const BASE = `http://127.0.0.1:${PORT}`;
const WSU = `ws://127.0.0.1:${PORT}/ws`;

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return true;
    } catch {}
    await sleep(120);
  }
  return false;
}

function open(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const inbox = [];
    const waiters = [];
    ws.__inbox = inbox;
    ws.addEventListener('message', (ev) => {
      const item = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      inbox.push(item);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(item)) { waiters[i].resolve(item); waiters.splice(i, 1); }
      }
    });
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', (e) => reject(new Error('ws error')));
    ws.__next = (pred, ms = 2500) => new Promise((res, rej) => {
      const hit = inbox.find(pred);
      if (hit) return res(hit);
      const w = { pred, resolve: res };
      waiters.push(w);
      setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) { waiters.splice(i, 1); rej(new Error('timeout waiting message')); }
      }, ms);
    });
  });
}

const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'server.mjs')], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', (d) => (srvLog += d));
srv.stderr.on('data', (d) => (srvLog += d));

try {
  console.log(`\n启动服务器 :${PORT}`);
  ok('服务器健康检查', await waitHealth());

  const host = await open(WSU);
  host.send(JSON.stringify({ t: 'host-register', name: '测试机' }));
  const codeMsg = await host.__next((m) => m.t === 'code');
  ok('主机拿到 6 位配对码', /^\d{6}$/.test(codeMsg.code), JSON.stringify(codeMsg));
  const code = codeMsg.code;

  const ctl = await open(WSU);
  ctl.send(JSON.stringify({ t: 'join', code: '000000' }));
  const err = await ctl.__next((m) => m.t === 'error');
  ok('错误配对码被拒绝', !!err.msg, err.msg);

  ctl.send(JSON.stringify({ t: 'join', code }));
  const joined = await ctl.__next((m) => m.t === 'joined');
  ok('配对码加入成功', joined.ok === true && joined.name === '测试机', JSON.stringify(joined));
  ok('主机收到 peer-joined', !!(await host.__next((m) => m.t === 'peer-joined')));

  ctl.send(JSON.stringify({ t: 'tap', x: 0.5, y: 0.25 }));
  const tap = await host.__next((m) => m.t === 'tap');
  ok('点击指令下发到主机', tap.x === 0.5 && tap.y === 0.25);

  ctl.send(JSON.stringify({ t: 'swipe', x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, ms: 300 }));
  const swipe = await host.__next((m) => m.t === 'swipe');
  ok('滑动指令下发到主机', swipe.ms === 300);

  ctl.send(JSON.stringify({ t: 'clip', s: '你好，妈妈' }));
  const clip = await host.__next((m) => m.t === 'clip');
  ok('中文文本下发（剪贴板）', clip.s === '你好，妈妈', clip.s);

  const frame = Buffer.alloc(5 + 4096);
  frame[0] = 1;
  frame.writeUInt32BE(7, 1);
  for (let i = 5; i < frame.length; i++) frame[i] = i & 0xff;
  host.send(frame);
  const got = await ctl.__next((m) => m instanceof ArrayBuffer);
  ok('二进制画面帧转发完整', got.byteLength === frame.length && new Uint8Array(got)[0] === 1,
    `len=${got.byteLength}`);

  ctl.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
  const pong = await host.__next((m) => m.t === 'ping');
  host.send(JSON.stringify({ t: 'pong', ts: pong.ts }));
  const back = await ctl.__next((m) => m.t === 'pong');
  ok('ping/pong 往返', back.ts === pong.ts);

  host.close();
  const left = await ctl.__next((m) => m.t === 'peer-left', 4000);
  ok('主机掉线通知控制端', left.t === 'peer-left');

  ctl.close();
} catch (e) {
  failed++;
  console.log('  ✗ 异常：' + e.message);
  console.log(srvLog.slice(-1500));
} finally {
  srv.kill();
}

console.log(`\n结果：${passed} 通过, ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
