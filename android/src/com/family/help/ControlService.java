package com.family.help;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;

/**
 * 无障碍服务：负责把控制端发来的点击/滑动变成真实触摸，以及返回/主页/任务键。
 * 只有用户在系统设置里手动开启该服务后才会工作。
 */
public class ControlService extends AccessibilityService {

    private static final String TAG = "FamilyHelp";
    public static volatile ControlService instance;

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        Log.i(TAG, "无障碍服务已连接");
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
    }

    @Override
    public void onInterrupt() {
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        instance = null;
        return super.onUnbind(intent);
    }

    public static boolean ready() {
        return instance != null;
    }

    /** 屏幕真实像素尺寸（含状态栏，不受录屏缩放影响） */
    public static int[] screenSize(Context ctx) {
        WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Rect b = wm.getMaximumWindowMetrics().getBounds();
            return new int[]{b.width(), b.height()};
        }
        DisplayMetrics dm = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(dm);
        return new int[]{dm.widthPixels, dm.heightPixels};
    }

    public void tap(float nx, float ny) {
        ControlService s = instance;
        if (s == null) return;
        int[] size = screenSize(this);
        float x = nx * size[0];
        float y = ny * size[1];
        Path p = new Path();
        p.moveTo(clampX(x, size[0]), clampY(y, size[1]));
        GestureDescription gd = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, 60))
                .build();
        s.dispatchGesture(gd, null, null);
    }

    public void swipe(float x1, float y1, float x2, float y2, int durationMs) {
        ControlService s = instance;
        if (s == null) return;
        int[] size = screenSize(this);
        Path p = new Path();
        p.moveTo(clampX(x1 * size[0], size[0]), clampY(y1 * size[1], size[1]));
        p.lineTo(clampX(x2 * size[0], size[0]), clampY(y2 * size[1], size[1]));
        int dur = Math.max(50, Math.min(2000, durationMs));
        GestureDescription gd = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, dur))
                .build();
        s.dispatchGesture(gd, null, null);
    }

    private static float clampX(float v, int w) {
        return Math.max(0f, Math.min(w - 1f, v));
    }

    private static float clampY(float v, int h) {
        return Math.max(0f, Math.min(h - 1f, v));
    }

    public void key(String name) {
        ControlService s = instance;
        if (s == null) return;
        int action;
        if ("back".equals(name)) {
            action = GLOBAL_ACTION_BACK;
        } else if ("home".equals(name)) {
            action = GLOBAL_ACTION_HOME;
        } else if ("recents".equals(name)) {
            action = GLOBAL_ACTION_RECENTS;
        } else if ("lock".equals(name)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                action = GLOBAL_ACTION_LOCK_SCREEN;
            } else {
                return;
            }
        } else if ("notifications".equals(name)) {
            action = GLOBAL_ACTION_NOTIFICATIONS;
        } else {
            return;
        }
        s.performGlobalAction(action);
    }

    public void setClipboard(final String text) {
        final Context ctx = getApplicationContext();
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("来自电脑", text));
            } catch (Exception e) {
                Log.w(TAG, "写剪贴板失败: " + e);
            }
        });
    }
}
