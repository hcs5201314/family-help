/**
 * 按"打印版式"预览 HTML（A4 正文宽度 688px、媒体类型 print），整页截图
 *
 *   node tools/preview_print.mjs docs/妈妈操作卡.html shots/card.png
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = path.resolve(process.argv[2] || 'docs/妈妈操作卡.html');
const OUT = path.resolve(process.argv[3] || 'shots/card.png');

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));

const PORT = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-pr-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });

let ws;
let id = 0;
const pending = new Map();
const send = (method, params = {}) => {
  const mid = ++id;
  return new Promise((resolve, reject) => {
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
    setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); reject(new Error('CDP timeout ' + method)); } }, 20000);
  });
};

async function main() {
  let target = null;
  for (let i = 0; i < 80 && !target; i++) {
    await sleep(120);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {}
  }
  if (!target) throw new Error('无法连接 Edge DevTools');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });

  await send('Page.enable');
  await send('Emulation.setEmulatedMedia', { media: 'print' });
  await send('Emulation.setDeviceMetricsOverride', { width: 688, height: 1096, deviceScaleFactor: 2, mobile: false });
  await send('Page.navigate', { url: pathToFileURL(SRC).href });
  await sleep(1000);

  const h = await send('Runtime.evaluate', { expression: 'document.body.scrollHeight', returnByValue: true });
  const total = h.result.value;
  // 按 A4 高度分页截，每页生成一张
  const pages = Math.ceil(total / 1096);
  for (let i = 0; i < pages; i++) {
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: i * 1123, width: 688, height: 1096, scale: 2 },
      captureBeyondViewport: true,
    });
    const out = pages === 1 ? OUT : OUT.replace(/\.png$/, `-p${i + 1}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
    console.log('页面', i + 1, '→', out);
  }
  console.log('总高度', total, 'px，共', pages, '页');
}

main()
  .catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; })
  .finally(async () => {
    try { ws?.close(); } catch {}
    try { edge.kill(); } catch {}
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    process.exit(process.exitCode || 0);
  });
