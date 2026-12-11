#!/usr/bin/env node
/**
 * 家庭远程协助 —— 中继服务器（零依赖）
 *
 * 职责：
 *   1. 托管 web/ 下的控制端页面
 *   2. 在 /ws 上提供 WebSocket 中继：被控端(App) 注册房间 → 拿到 6 位配对码；
 *      控制端(浏览器) 用配对码加入 → 双方消息原样互转
 *
 * 协议（应用层，服务端只认识这几条，其余原样转发）：
 *   App  → {"t":"host-register","name":"iQOO Z10 Turbo"}
 *   服务 → {"t":"code","code":"483920"}
 *   Web  → {"t":"join","code":"483920"}
 *   服务 → {"t":"joined","ok":true,"name":"..."} / {"t":"error","msg":"..."}
 *   双方 → {"t":"ping","ts":...} 由对端回 {"t":"pong","ts":...}（服务端不介入）
 *
 * 用法：node server/server.mjs  [PORT=8787]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');
const PORT = Number(process.env.PORT || 8787);
const BIND = process.env.BIND || '0.0.0.0';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 12 * 1024 * 1024;   // 单帧上限 12MB，够 4K JPEG
const IDLE_MS = 90_000;               // 90s 无任何数据视为死连接
const CODE_TTL_MS = 12 * 60 * 60 * 1000; // 房间最长存活 12h

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** @type {Map<string, Room>} */
const rooms = new Map();
let stats = { hosts: 0, controllers: 0, frames: 0, bytes: 0, startedAt: Date.now() };

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address });
    }
  }
  return out;
}

/* ────────────────────────────── HTTP ────────────────────────────── */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/info') {
    const ips = lanAddresses();
    return json(res, 200, {
      ok: true,
      port: PORT,
      addresses: ips,
      wsUrl: ips[0] ? `ws://${ips[0].address}:${PORT}` : `ws://127.0.0.1:${PORT}`,
      stats: { ...stats, rooms: rooms.size, uptime: Math.round((Date.now() - stats.startedAt) / 1000) },
    });
  }
  if (url.pathname === '/health') {
    return json(res, 200, { ok: true, rooms: rooms.size });
  }

  // 静态文件（默认 index.html���
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.resolve(WEB_DIR, '.' + rel);
  if (!file.startsWith(WEB_DIR)) return json(res, 403, { ok: false, msg: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { ok: false, msg: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  });
});

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

/* ─────────────────────────── WebSocket 基础 ─────────────────────────── */

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.open = true;
    this.role = null;        // 'host' | 'controller'
    this.room = null;
    this.lastSeen = Date.now();
    this.attempts = 0;
    this.frag = [];          // 分片累积
    this.fragOp = 0;
    this.fragSize = 0;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('error', () => this.destroy());
    // 升级后的 socket 是半开状态：对方异常断线时只会来 end，不会来 close，
    // 必须在这里收尾，否则要等 90 秒心跳超时才通知对端。
    socket.on('end', () => this.destroy());
    socket.on('close', () => this.destroy());
    this.pinger = setInterval(() => {
      if (!this.open) return;
      if (Date.now() - this.lastSeen > IDLE_MS) return this.destroy();
      try { this.socket.write(frame(0x9, Buffer.alloc(0))); } catch { this.destroy(); }
    }, 25_000);
  }

  onData(d) {
    if (!this.open) return;
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    // 防止恶意连接堆积
    if (this.buf.length > MAX_FRAME * 2) return this.destroy();

    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return this.destroy();
        len = Number(big);
        off = 10;
      }
      if (len > MAX_FRAME) return this.destroy();
      if (masked) {
        if (this.buf.length < off + 4) return;
        off += 4;
      }
      if (this.buf.length < off + len) return;

      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const maskKey = this.buf.subarray(off - 4, off);
        const copy = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) copy[i] = payload[i] ^ maskKey[i & 3];
        payload = copy;
      }
      this.buf = this.buf.subarray(off + len);
      this.onFrame(fin, opcode, payload);
      if (!this.open) return;
    }
  }

  onFrame(fin, opcode, payload) {
    // 控制帧
    if (opcode === 0x8) { this.bye('peer-close'); return; }
    if (opcode === 0x9) { this.raw(0xA, payload); return; }
    if (opcode === 0xA) return;

    if (opcode === 0x0) {
      // 续帧
      this.frag.push(payload);
      this.fragSize += payload.length;
      if (this.fragSize > MAX_FRAME) return this.destroy();
      if (fin) {
        const all = Buffer.concat(this.frag);
        this.frag = []; this.fragSize = 0;
        this.dispatch(this.fragOp, all);
      }
      return;
    }
    if (!fin) {
      this.frag = [payload];
      this.fragOp = opcode;
      this.fragSize = payload.length;
      return;
    }
    this.dispatch(opcode, payload);
  }

  dispatch(opcode, payload) {
    if (opcode === 0x1) return this.onText(payload.toString('utf8'));
    if (opcode === 0x2) return this.onBinary(payload);
  }

  onText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (this.role === null) return this.onFirstMessage(msg);
    this.relay(msg, Buffer.from(text, 'utf8'), false);
  }

  onBinary(buf) {
    if (!this.room || this.role !== 'host') return;
    const peer = this.room.controller;
    if (peer) {
      stats.frames++;
      stats.bytes += buf.length;
      peer.sendRaw(0x2, buf);
    }
  }

  relay(msg, rawText, isBinary) {
    const room = this.room;
    if (!room) return;
    if (msg && msg.t === 'bye') return this.bye('bye');
    const peer = this.role === 'host' ? room.controller : room.host;
    if (!peer) {
      if (this.role === 'controller') this.sendJSON({ t: 'error', msg: '对方尚未连接' });
      return;
    }
    peer.sendRaw(0x1, rawText);
  }

  onFirstMessage(msg) {
    if (!msg || typeof msg.t !== 'string') return this.destroy();

    if (msg.t === 'host-register') {
      let code;
      do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (rooms.has(code));
      const room = {
        code,
        host: this,
        controller: null,
        createdAt: Date.now(),
        name: String(msg.name || 'Android'),
      };
      rooms.set(code, room);
      this.role = 'host';
      this.room = room;
      stats.hosts++;
      this.sendJSON({ t: 'code', code });
      log(`host 上线  ${room.name}  配对码 ${code}  房间数 ${rooms.size}`);
      return;
    }

    if (msg.t === 'join') {
      const code = String(msg.code || '').trim();
      const room = rooms.get(code);
      this.attempts++;
      if (!room) {
        this.sendJSON({ t: 'error', msg: '配对码无效，请核对手机屏幕上的数字' });
        if (this.attempts >= 5) this.bye('too-many-attempts');
        return;
      }
      if (room.controller && room.controller.open) {
        this.sendJSON({ t: 'error', msg: '该配对码已被占用，请重新输入' });
        return;
      }
      this.role = 'controller';
      this.room = room;
      room.controller = this;
      stats.controllers++;
      this.sendJSON({ t: 'joined', ok: true, name: room.name });
      room.host.sendJSON({ t: 'peer-joined' });
      log(`controller 加入 配对码 ${code}`);
      return;
    }

    this.sendJSON({ t: 'error', msg: '未知指令' });
  }

  sendJSON(obj) { this.sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }
  sendRaw(opcode, payload) {
    if (!this.open) return;
    try { this.socket.write(frame(opcode, payload)); } catch { this.destroy(); }
  }
  raw(opcode, payload) {
    if (!this.open) return;
    try { this.socket.write(frame(opcode, payload)); } catch { this.destroy(); }
  }

  bye(reason) {
    if (!this.open) return;
    try { this.socket.write(frame(0x8, Buffer.from(JSON.stringify({ t: 'bye', reason })))); } catch {}
    try { this.socket.end(); } catch {}
    this.destroy();
  }

  destroy() {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.pinger);
    try { this.socket.destroy(); } catch {}
    const room = this.room;
    this.room = null;
    if (!room) return;

    if (this.role === 'host' && room.host === this) {
      rooms.delete(room.code);
      if (room.controller && room.controller.open) {
        room.controller.room = null;
        room.controller.role = null;
        room.controller.sendJSON({ t: 'peer-left' });
      }
      log(`host 下线 配对码 ${room.code} 房间数 ${rooms.size}`);
    } else if (this.role === 'controller' && room.controller === this) {
      room.controller = null;
      if (room.host && room.host.open) room.host.sendJSON({ t: 'peer-left' });
      log(`controller 离开 配对码 ${room.code}`);
    }
  }
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  new Conn(socket);
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > CODE_TTL_MS) {
      rooms.delete(code);
      try { room.host?.sendJSON({ t: 'error', msg: '房间已过期，请重启共享' }); } catch {}
      try { room.controller?.sendJSON({ t: 'peer-left' }); } catch {}
    }
  }
}, 60_000).unref();

function log(...a) {
  console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a);
}

server.listen(PORT, BIND, () => {
  const ips = lanAddresses();
  console.log('');
  console.log('  家庭远程协助 · 中继服务器已启动');
  console.log('  ─────────────────────────────────────────');
  console.log(`  控制端页面   http://127.0.0.1:${PORT}`);
  for (const { iface, address } of ips) {
    console.log(`  局域网访问   http://${address}:${PORT}   (${iface})`);
  }
  if (ips[0]) console.log(`  手机填地址   ws://${ips[0].address}:${PORT}`);
  console.log('  ─────────────────────────────────────────');
  console.log('  按 Ctrl+C 停止');
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\n正在退出…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});
