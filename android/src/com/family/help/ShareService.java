package com.family.help;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 前台服务：抓屏 -> JPEG -> WebSocket 发到中继；同时接收控制端指令交给 ControlService 执行。
 * 只要这个服务活着，即使 App 界面被划掉也还在工作（并常驻通知栏，随时可停）。
 */
public class ShareService extends Service implements WsClient.Listener {

    private static final String TAG = "FamilyHelp";
    private static final String CHANNEL_ID = "share";
    private static final int NOTIF_ID = 1001;

    public static final String ACTION_START = "com.family.help.action.START";
    public static final String ACTION_STOP = "com.family.help.action.STOP";
    public static final String EXTRA_URL = "url";
    public static final String EXTRA_RESULT = "result";
    public static final String EXTRA_DATA = "data";

    public static volatile ShareService instance;

    /** 界面读这些字段 */
    public volatile String code = "";
    public volatile String status = "未连接";
    public volatile boolean connected = false;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean encoding = new AtomicBoolean(false);
    private ExecutorService encoder;
    private HandlerThread capThread;
    private Handler capHandler;

    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private Bitmap frameBitmap;

    private WsClient ws;
    private volatile boolean wantConnect = false;
    private String serverUrl = "";
    private int fps = 10;
    private int quality = 55;

    private long seq = 0;
    private long lastFrameAt = 0;
    private long lastCodeAt = 0;

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        encoder = Executors.newSingleThreadExecutor();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            return START_NOT_STICKY;
        }
        if (ACTION_STOP.equals(intent.getAction())) {
            stopSharing();
            return START_NOT_STICKY;
        }
        serverUrl = intent.getStringExtra(EXTRA_URL);
        if (serverUrl == null || serverUrl.isEmpty()) {
            serverUrl = getSharedPreferences("conf", MODE_PRIVATE).getString("url", "");
        }
        Intent data = intent.getParcelableExtra(EXTRA_DATA);
        int resultCode = intent.getIntExtra(EXTRA_RESULT, 0);

        startForeground(NOTIF_ID, buildNotification("正在连接服务器…", ""));

        if (data != null && projection == null) {
            MediaProjectionManager mgr = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            try {
                projection = mgr.getMediaProjection(resultCode, data);
            } catch (Exception e) {
                status = "无法启动屏幕捕获: " + e.getMessage();
                notifyState(status, "");
                return START_NOT_STICKY;
            }
            if (projection == null) {
                status = "录屏权限已被系统回收，请重新点「开始共享屏幕」";
                notifyState(status, "");
                return START_NOT_STICKY;
            }
            projection.registerCallback(new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    Log.i(TAG, "系统回收了录屏权限");
                    main.post(() -> {
                        status = "录屏已停止（系统回收），请重新开始";
                        notifyState(status, "");
                    });
                }
            }, main);
            startCapture();
        }

        connect();
        return START_NOT_STICKY;
    }

    /* ---------------- 屏幕捕获 ---------------- */

    private void startCapture() {
        DisplayMetrics dm = new DisplayMetrics();
        WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        wm.getDefaultDisplay().getRealMetrics(dm);

        int fullW = dm.widthPixels;
        int fullH = dm.heightPixels;
        int w = Math.max(2, (int) (fullW * 0.6f) & ~1);
        int h = Math.max(2, (int) (fullH * 0.6f) & ~1);

        if (capThread != null) capThread.quitSafely();
        capThread = new HandlerThread("capture");
        capThread.start();
        capHandler = new Handler(capThread.getLooper());

        try {
            if (reader != null) reader.close();
            reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
            reader.setOnImageAvailableListener(this::onImage, capHandler);

            if (display != null) display.release();
            display = projection.createVirtualDisplay(
                    "family-help",
                    w, h, dm.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.getSurface(), null, capHandler);
            status = "准备就绪，等对方输入配对码";
            notifyState(status, "");
        } catch (Exception e) {
            Log.e(TAG, "创建虚拟屏幕失败", e);
            status = "创建录屏失败: " + e.getMessage();
            notifyState(status, "");
        }
    }

    private void onImage(ImageReader ir) {
        Image img = null;
        try {
            img = ir.acquireLatestImage();
        } catch (Exception e) {
            return;
        }
        if (img == null) return;

        long now = SystemClock.elapsedRealtime();
        long interval = 1000L / Math.max(1, fps);
        if (now - lastFrameAt < interval) {
            img.close();
            return;
        }
        if (!encoding.compareAndSet(false, true)) {
            img.close();
            return;
        }
        lastFrameAt = now;

        final Bitmap bmp;
        try {
            Image.Plane plane = img.getPlanes()[0];
            ByteBuffer buf = plane.getBuffer();
            int rowStride = plane.getRowStride();
            int pixelStride = plane.getPixelStride();
            int srcW = img.getWidth();
            int srcH = img.getHeight();
            int bufW = pixelStride > 0 ? rowStride / pixelStride : srcW;

            if (frameBitmap == null || frameBitmap.getWidth() != bufW || frameBitmap.getHeight() != srcH) {
                if (frameBitmap != null) frameBitmap.recycle();
                frameBitmap = Bitmap.createBitmap(bufW, srcH, Bitmap.Config.ARGB_8888);
            }
            buf.rewind();
            frameBitmap.copyPixelsFromBuffer(buf);
            bmp = (bufW == srcW) ? frameBitmap : Bitmap.createBitmap(frameBitmap, 0, 0, srcW, srcH);
        } catch (Exception e) {
            Log.w(TAG, "读帧失败: " + e);
            encoding.set(false);
            img.close();
            return;
        } finally {
            try {
                img.close();
            } catch (Exception ignored) {
            }
        }

        encoder.execute(() -> {
            try {
                WsClient c = ws;
                if (c == null || !c.isOpen()) return;
                ByteArrayOutputStream bos = new ByteArrayOutputStream(64 * 1024);
                bmp.compress(Bitmap.CompressFormat.JPEG, quality, bos);
                byte[] jpg = bos.toByteArray();
                if (bmp != frameBitmap) bmp.recycle();

                byte[] frame = new byte[jpg.length + 5];
                frame[0] = 1;
                long s = ++seq;
                frame[1] = (byte) (s >>> 24);
                frame[2] = (byte) (s >>> 16);
                frame[3] = (byte) (s >>> 8);
                frame[4] = (byte) s;
                System.arraycopy(jpg, 0, frame, 5, jpg.length);
                c.sendBinary(frame);
            } catch (Exception e) {
                Log.w(TAG, "编码/发送失败: " + e);
            } finally {
                encoding.set(false);
            }
        });
    }

    /* ---------------- WebSocket ---------------- */

    private void connect() {
        if (serverUrl == null || serverUrl.isEmpty()) {
            status = "还没设置服务器地址";
            notifyState(status, "");
            return;
        }
        if (ws != null && ws.isOpen()) return;
        wantConnect = true;
        status = "正在连接 " + serverUrl + " …";
        notifyState(status, "");
        final String url = serverUrl.trim();
        new Thread(() -> {
            try {
                WsClient c = new WsClient(url, this);
                ws = c;
                c.connect();
            } catch (Exception e) {
                Log.w(TAG, "连接失败: " + e);
                status = "连不上服务器: " + e.getMessage();
                notifyState(status, "");
                if (wantConnect) main.postDelayed(this::connect, 4000);
            }
        }, "ws-connect").start();
    }

    @Override
    public void onOpen() {
        connected = true;
        status = "已连上服务器，正在登记…";
        notifyState(status, "");
        try {
            JSONObject o = new JSONObject();
            o.put("t", "host-register");
            o.put("name", Build.MANUFACTURER + " " + Build.MODEL);
            ws.sendText(o.toString());
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onText(String text) {
        try {
            JSONObject o = new JSONObject(text);
            String t = o.optString("t");
            if ("code".equals(t)) {
                code = o.optString("code");
                lastCodeAt = SystemClock.elapsedRealtime();
                status = "等着对方输入配对码";
                notifyState(status, code);
            } else if ("peer-joined".equals(t)) {
                status = "电脑/手机已连上，可以开始操作";
                notifyState(status, code);
            } else if ("peer-left".equals(t)) {
                status = "对方断开了，等重新连接";
                notifyState(status, code);
            } else if ("tap".equals(t)) {
                if (ControlService.ready()) {
                    ControlService.instance.tap((float) o.optDouble("x"), (float) o.optDouble("y"));
                }
            } else if ("swipe".equals(t)) {
                if (ControlService.ready()) {
                    ControlService.instance.swipe(
                            (float) o.optDouble("x1"), (float) o.optDouble("y1"),
                            (float) o.optDouble("x2"), (float) o.optDouble("y2"),
                            o.optInt("ms", 200));
                }
            } else if ("key".equals(t)) {
                if (ControlService.ready()) ControlService.instance.key(o.optString("name"));
            } else if ("clip".equals(t)) {
                if (ControlService.ready()) ControlService.instance.setClipboard(o.optString("text"));
            } else if ("quality".equals(t)) {
                fps = Math.max(2, Math.min(20, o.optInt("fps", fps)));
                quality = Math.max(25, Math.min(90, o.optInt("q", quality)));
            } else if ("ping".equals(t)) {
                ws.sendText("{\"t\":\"pong\",\"ts\":" + System.currentTimeMillis() + "}");
            }
        } catch (Exception e) {
            Log.w(TAG, "解析指令失败: " + text, e);
        }
    }

    @Override
    public void onBinary(byte[] data) {
    }

    @Override
    public void onClosed(String reason) {
        connected = false;
        code = "";
        status = "连接断开了（" + reason + "），正在重连…";
        notifyState(status, "");
        if (wantConnect) main.postDelayed(this::connect, 2000);
    }

    /* ---------------- 通知 ---------------- */

    private Notification buildNotification(String title, String codeText) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "屏幕共享", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }

        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);

        Intent stop = new Intent(this, ShareService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop,
                Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);

        String text = codeText == null || codeText.isEmpty()
                ? title
                : title + " · 配对码 " + codeText;

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        b.setContentTitle("屏幕共享进行中")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(pi)
                .addAction(new Notification.Action.Builder(
                        android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                        "停止共享", stopPi).build());
        return b.build();
    }

    private void notifyState(String title, String codeText) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.notify(NOTIF_ID, buildNotification(title, codeText));
        } catch (Exception ignored) {
        }
    }

    /* ---------------- 收尾 ---------------- */

    private void stopSharing() {
        wantConnect = false;
        code = "";
        status = "已停止";
        try {
            if (ws != null) ws.close();
        } catch (Exception ignored) {
        }
        ws = null;
        connected = false;
        try {
            if (display != null) display.release();
            if (reader != null) reader.close();
            if (projection != null) projection.stop();
        } catch (Exception ignored) {
        }
        display = null;
        reader = null;
        projection = null;
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        wantConnect = false;
        try {
            if (ws != null) ws.close();
        } catch (Exception ignored) {
        }
        try {
            if (display != null) display.release();
            if (reader != null) reader.close();
            if (projection != null) projection.stop();
        } catch (Exception ignored) {
        }
        if (frameBitmap != null) {
            frameBitmap.recycle();
            frameBitmap = null;
        }
        if (encoder != null) encoder.shutdownNow();
        if (capThread != null) capThread.quitSafely();
        instance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    public static void start(Context ctx, String url, int resultCode, Intent data) {
        Intent i = new Intent(ctx, ShareService.class)
                .setAction(ACTION_START)
                .putExtra(EXTRA_URL, url)
                .putExtra(EXTRA_RESULT, resultCode)
                .putExtra(EXTRA_DATA, data);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.startForegroundService(i);
        } else {
            ctx.startService(i);
        }
    }
}
