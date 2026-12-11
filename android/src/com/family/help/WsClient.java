package com.family.help;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.security.SecureRandom;
import java.util.Base64;

import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 极简 WebSocket 客户端（RFC 6455 子集，零第三方依赖）
 * 只支持：文本帧、二进制帧、ping/pong、分片重组、客户端掩码。
 * 没有 android 依赖，可以直接在桌面 JDK 上跑测试。
 */
public class WsClient {

    public interface Listener {
        void onOpen();
        void onText(String text);
        void onBinary(byte[] data);
        void onClosed(String reason);
    }

    private static final int MAX_FRAME = 12 * 1024 * 1024;

    private final String url;
    private final Listener listener;
    private final SecureRandom random = new SecureRandom();
    private final Object writeLock = new Object();

    private Socket socket;
    private InputStream in;
    private OutputStream out;
    private volatile boolean open = false;
    private volatile boolean closed = false;

    public WsClient(String url, Listener listener) {
        this.url = url;
        this.listener = listener;
    }

    public boolean isOpen() {
        return open;
    }

    public void connect() throws IOException {
        URI u = URI.create(url);
        String scheme = u.getScheme() == null ? "ws" : u.getScheme().toLowerCase();
        if (!"ws".equals(scheme) && !"wss".equals(scheme)) {
            throw new IOException("地址必须以 ws:// 或 wss:// 开头");
        }
        String host = u.getHost();
        if (host == null) throw new IOException("地址格式不对: " + url);
        boolean tls = "wss".equals(scheme);
        int port = u.getPort() > 0 ? u.getPort() : (tls ? 443 : 80);
        String path = u.getRawPath();
        if (path == null || path.isEmpty()) path = "/";
        if (u.getRawQuery() != null) path += "?" + u.getRawQuery();

        Socket s;
        if (tls) {
            SSLSocket ss = (SSLSocket) SSLSocketFactory.getDefault().createSocket();
            ss.connect(new InetSocketAddress(host, port), 10000);
            ss.startHandshake();
            s = ss;
        } else {
            s = new Socket();
            s.connect(new InetSocketAddress(host, port), 10000);
        }
        s.setTcpNoDelay(true);
        s.setSoTimeout(90000);
        socket = s;
        in = new BufferedInputStream(s.getInputStream());
        out = new BufferedOutputStream(s.getOutputStream());

        byte[] nonce = new byte[16];
        random.nextBytes(nonce);
        String key = Base64.getEncoder().encodeToString(nonce);
        String hostHeader = host + ((port == 80 && !tls) || (port == 443 && tls) ? "" : ":" + port);
        String req = "GET " + path + " HTTP/1.1\r\n"
                + "Host: " + hostHeader + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "User-Agent: FamilyHelp/1.0 (Android)\r\n"
                + "\r\n";
        out.write(req.getBytes("UTF-8"));
        out.flush();

        String status = readLine();
        if (status == null || !status.contains("101")) {
            throw new IOException("服务器拒绝连接: " + status);
        }
        while (true) {
            String line = readLine();
            if (line == null || line.isEmpty()) break;
        }

        open = true;
        listener.onOpen();

        Thread t = new Thread(this::readLoop, "ws-read");
        t.setDaemon(true);
        t.start();
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') bos.write(c);
            if (bos.size() > 8192) throw new IOException("响应头过长");
        }
        if (c < 0 && bos.size() == 0) return null;
        return new String(bos.toByteArray(), "ISO-8859-1");
    }

    private void readLoop() {
        String reason = "连接断开";
        try {
            ByteArrayOutputStream frag = new ByteArrayOutputStream();
            int fragOp = 0;
            while (!closed) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) {
                    len = ((long) readByte() << 8) | readByte();
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | readByte();
                }
                if (len < 0 || len > MAX_FRAME) throw new IOException("帧过大: " + len);
                byte[] mask = null;
                if (masked) {
                    mask = new byte[4];
                    readFully(mask, 0, 4);
                }
                byte[] payload = new byte[(int) len];
                readFully(payload, 0, payload.length);
                if (mask != null) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                }

                if (opcode == 0x8) {
                    reason = "服务器关闭连接";
                    break;
                } else if (opcode == 0x9) {
                    writeFrame(0xA, payload);
                } else if (opcode == 0xA) {
                    // 心跳回包，忽略
                } else if (opcode == 0x0) {
                    frag.write(payload);
                    if (frag.size() > MAX_FRAME) throw new IOException("分片过大");
                    if (fin) {
                        byte[] all = frag.toByteArray();
                        frag.reset();
                        dispatch(fragOp, all);
                    }
                } else {
                    if (fin) {
                        dispatch(opcode, payload);
                    } else {
                        frag.reset();
                        frag.write(payload);
                        fragOp = opcode;
                    }
                }
            }
        } catch (IOException e) {
            reason = e.getMessage() == null ? "网络错误" : e.getMessage();
        } catch (Exception e) {
            reason = "读取异常: " + e;
        } finally {
            open = false;
            closed = true;
            closeQuietly();
            listener.onClosed(reason);
        }
    }

    private void dispatch(int opcode, byte[] payload) {
        try {
            if (opcode == 0x1) {
                listener.onText(new String(payload, "UTF-8"));
            } else if (opcode == 0x2) {
                listener.onBinary(payload);
            }
        } catch (Exception ignored) {
        }
    }

    private int readByte() throws IOException {
        int c = in.read();
        if (c < 0) throw new IOException("连接已被对方关闭");
        return c;
    }

    private void readFully(byte[] buf, int off, int len) throws IOException {
        while (len > 0) {
            int n = in.read(buf, off, len);
            if (n < 0) throw new IOException("连接已被对方关闭");
            off += n;
            len -= n;
        }
    }

    public void sendText(String text) {
        try {
            writeFrame(0x1, text.getBytes("UTF-8"));
        } catch (IOException e) {
            close();
        }
    }

    public void sendBinary(byte[] data) {
        try {
            writeFrame(0x2, data);
        } catch (IOException e) {
            close();
        }
    }

    private void writeFrame(int opcode, byte[] payload) throws IOException {
        synchronized (writeLock) {
            if (!open || out == null) return;
            int len = payload.length;
            ByteArrayOutputStream head = new ByteArrayOutputStream(14);
            head.write(0x80 | opcode);
            if (len < 126) {
                head.write(0x80 | len);
            } else if (len < 65536) {
                head.write(0x80 | 126);
                head.write((len >>> 8) & 0xff);
                head.write(len & 0xff);
            } else {
                head.write(0x80 | 127);
                for (int i = 7; i >= 0; i--) {
                    head.write((int) (((long) len >>> (8 * i)) & 0xff));
                }
            }
            byte[] mask = new byte[4];
            random.nextBytes(mask);
            head.write(mask, 0, 4);

            byte[] data = payload.clone();
            for (int i = 0; i < data.length; i++) data[i] ^= mask[i & 3];

            out.write(head.toByteArray());
            out.write(data);
            out.flush();
        }
    }

    public void close() {
        closed = true;
        open = false;
        try {
            if (out != null) writeFrame(0x8, new byte[0]);
        } catch (Exception ignored) {
        }
        closeQuietly();
    }

    private void closeQuietly() {
        try {
            if (socket != null) socket.close();
        } catch (Exception ignored) {
        }
        socket = null;
    }
}
