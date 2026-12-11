package com.family.help;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 桌面 JDK 上跑的联调测试：用真实中继服务器验证 WsClient 的握手、文本/二进制帧、分片长度。
 * 前置：先启动 server/server.mjs（默认 8787）。
 *   javac -d build/test android/src/com/family/help/WsClient.java test/WsClientTest.java
 *   java -cp build/test com.family.help.WsClientTest ws://127.0.0.1:8787
 */
public class WsClientTest {

    static final class Box implements WsClient.Listener {
        final CountDownLatch open = new CountDownLatch(1);
        final AtomicReference<String> lastText = new AtomicReference<>("");
        final AtomicReference<byte[]> lastBin = new AtomicReference<>();
        final AtomicReference<String> closed = new AtomicReference<>();
        final String tag;
        WsClient client;

        Box(String tag) { this.tag = tag; }

        public void onOpen() { System.out.println("[" + tag + "] open"); open.countDown(); }
        public void onText(String t) { System.out.println("[" + tag + "] <- " + t); lastText.set(t); }
        public void onBinary(byte[] d) { System.out.println("[" + tag + "] <- binary " + d.length + "B"); lastBin.set(d); }
        public void onClosed(String r) { System.out.println("[" + tag + "] closed: " + r); closed.set(r); }
    }

    static int pass = 0, fail = 0;

    static void check(boolean ok, String what) {
        if (ok) { pass++; System.out.println("  ✓ " + what); }
        else { fail++; System.out.println("  ✗ " + what); }
    }

    static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException ignored) {} }

    static String waitText(Box b, String prefix, long ms) {
        long end = System.currentTimeMillis() + ms;
        while (System.currentTimeMillis() < end) {
            String t = b.lastText.get();
            if (t != null && t.startsWith(prefix)) return t;
            sleep(50);
        }
        return null;
    }

    public static void main(String[] args) throws Exception {
        String base = args.length > 0 ? args[0] : "ws://127.0.0.1:8787";
        System.out.println("测试中继: " + base);

        Box host = new Box("host");
        host.client = new WsClient(base + "/ws", host);
        host.client.connect();
        check(host.open.await(5, TimeUnit.SECONDS), "被控端握手成功 (101)");

        host.client.sendText("{\"t\":\"host-register\",\"name\":\"JDK-TestPhone\"}");
        String codeMsg = waitText(host, "{\"t\":\"code\"", 5000);
        check(codeMsg != null, "收到 6 位配对码: " + codeMsg);
        if (codeMsg == null) { System.exit(1); }
        String code = codeMsg.replaceAll(".*\"code\":\"([^\"]+)\".*", "$1");
        check(code.matches("\\d{6}"), "配对码格式正确: " + code);

        Box viewer = new Box("viewer");
        viewer.client = new WsClient(base + "/ws", viewer);
        viewer.client.connect();
        check(viewer.open.await(5, TimeUnit.SECONDS), "控制端握手成功");

        viewer.client.sendText("{\"t\":\"join\",\"code\":\"" + code + "\"}");
        String joined = waitText(viewer, "{\"t\":\"joined\"", 5000);
        check(joined != null && joined.contains("\"ok\":true"), "配对码加入成功: " + joined);
        check(waitText(host, "{\"t\":\"peer-joined\"", 5000) != null, "被控端收到 peer-joined");

        // 控制端 -> 被控端：点击
        viewer.client.sendText("{\"t\":\"tap\",\"x\":0.5,\"y\":0.25}");
        String tap = waitText(host, "{\"t\":\"tap\"", 3000);
        check(tap != null && tap.contains("0.25"), "点击指令转发到被控端: " + tap);

        // 被控端 -> 控制端：300 字节二进制（>125，需要 16 位长度头）
        byte[] frame = new byte[300];
        frame[0] = 1;
        for (int i = 1; i < frame.length; i++) frame[i] = (byte) (i & 0xff);
        host.client.sendBinary(frame);
        long end = System.currentTimeMillis() + 3000;
        while (viewer.lastBin.get() == null && System.currentTimeMillis() < end) sleep(50);
        byte[] got = viewer.lastBin.get();
        check(got != null && got.length == 300 && got[0] == 1 && got[299] == (byte) (299 & 0xff),
                "300 字节二进制帧原样到达");

        // 被控端掉线 -> 控制端收到 peer-left
        host.client.close();
        check(waitText(viewer, "{\"t\":\"peer-left\"", 5000) != null, "被控端掉线后控制端收到 peer-left");
        viewer.client.close();

        System.out.println("\n结果: " + pass + " 通过, " + fail + " 失败");
        System.exit(fail == 0 ? 0 : 1);
    }
}
