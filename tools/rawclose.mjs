// 用裸 TCP 摸清：客户端直接 destroy 掉连接时，服务器有没有收到 close 并通知对端
import net from 'node:net';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);

function maskFrame(opcode, payload) {
  const len = payload.length;
  const head = [];
  head.push(0x80 | opcode);
  if (len < 126) head.push(0x80 | len);
  else if (len < 65536) head.push(0x80 | 126, (len >> 8) & 0xff, len & 0xff);
  else {
    head.push(0x80 | 127);
    for (let i = 7; i >= 0; i--) head.push(Number((BigInt(len) >> BigInt(8 * i)) & 0xffn));
  }
  const key = [1, 2, 3, 4];
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= key[i & 3];
  return Buffer.concat([Buffer.from(head), Buffer.from(key), body]);
}

function connect(tag, onText) {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, HOST);
    let handshook = false;
    let buf = Buffer.alloc(0);
    sock.on('connect', () => {
      sock.write(
        `GET /ws HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!handshook) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        handshook = true;
        console.log(tag, '握手完成');
        buf = buf.subarray(i + 4);
        resolve(sock);
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x1) onText(payload.toString('utf8'));
      }
    });
    sock.on('close', () => console.log(tag, 'socket close'));
  });
}

let code = null;
const host = await connect('host', (t) => { console.log('host <-', t); const m = /"code":"(\d{6})"/.exec(t); if (m) code = m[1]; });
host.write(maskFrame(0x1, JSON.stringify({ t: 'host-register', name: 'raw-test' })));

const viewer = await connect('viewer', (t) => console.log('viewer <-', t));
await new Promise((r) => setTimeout(r, 400));
console.log('host 配对码', code);
viewer.write(maskFrame(0x1, JSON.stringify({ t: 'join', code })));
await new Promise((r) => setTimeout(r, 400));

console.log('--- host 直接 destroy 连接 ---');
host.destroy();

await new Promise((r) => setTimeout(r, 1500));
viewer.destroy();
process.exit(0);
