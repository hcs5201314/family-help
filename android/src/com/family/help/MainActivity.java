package com.family.help;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 妈妈手机上的主界面：填服务器地址 -> 开无障碍 -> 点「开始共享屏幕」-> 把 6 位配对码念给孩子。
 */
public class MainActivity extends Activity {

    private static final int REQ_CAPTURE = 1001;
    private static final int REQ_NOTIF = 1002;

    private EditText urlInput;
    private TextView accStatus;
    private TextView codeView;
    private TextView stateView;
    private Button startBtn;
    private Button stopBtn;
    private Button accBtn;

    private final Handler ticker = new Handler(Looper.getMainLooper());
    private boolean pendingStart = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#0b1020"));
        getWindow().setNavigationBarColor(Color.parseColor("#0b1020"));
        setContentView(buildUi());
        ticker.post(loop);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refresh();
    }

    @Override
    protected void onDestroy() {
        ticker.removeCallbacks(loop);
        super.onDestroy();
    }

    private final Runnable loop = new Runnable() {
        @Override
        public void run() {
            refresh();
            ticker.postDelayed(this, 700);
        }
    };

    private int dp(float v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private View buildUi() {
        SharedPreferences sp = getSharedPreferences("conf", MODE_PRIVATE);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#0b1020"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(24), dp(20), dp(32));
        scroll.addView(root, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("小帮手");
        title.setTextColor(Color.WHITE);
        title.setTextSize(28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);

        TextView sub = new TextView(this);
        sub.setText("让家里人远程看到并操作这台手机");
        sub.setTextColor(Color.parseColor("#8fa0c0"));
        sub.setTextSize(14);
        sub.setPadding(0, dp(4), 0, dp(18));
        root.addView(sub);

        // 第 1 步
        root.addView(stepLabel("1  允许「无障碍」服务"));
        accStatus = new TextView(this);
        accStatus.setTextSize(14);
        accStatus.setPadding(0, dp(6), 0, dp(8));
        root.addView(accStatus);

        accBtn = new Button(this);
        accBtn.setText("去开启无障碍");
        accBtn.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            } catch (Exception e) {
                Toast.makeText(this, "打不开设置，请手动到 设置 > 无障碍", Toast.LENGTH_LONG).show();
            }
        });
        root.addView(accBtn);
        root.addView(tip("在无障碍列表里找到「小帮手」，打开开关。这个权限用来把对方的点击落到屏幕上，不开就只能看不能点。"));

        // 第 2 步
        root.addView(stepLabel("2  填服务器地址"));
        urlInput = new EditText(this);
        urlInput.setHint("ws://192.168.1.5:8787");
        urlInput.setText(sp.getString("url", ""));
        urlInput.setSingleLine(true);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setTextColor(Color.WHITE);
        urlInput.setHintTextColor(Color.parseColor("#5d6b86"));
        urlInput.setTextSize(15);
        urlInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        GradientDrawable box = new GradientDrawable();
        box.setColor(Color.parseColor("#161d2e"));
        box.setCornerRadius(dp(10));
        box.setStroke(dp(1), Color.parseColor("#2a3550"));
        urlInput.setBackground(box);
        root.addView(urlInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(tip("电脑上运行中继服务后，命令行会打印「手机填地址 ws://…」，把它填到上面。第一次填好以后就不用再改。"));

        // 第 3 步
        root.addView(stepLabel("3  开始共享，把配对码告诉对方"));
        startBtn = new Button(this);
        startBtn.setText("开始共享屏幕");
        startBtn.setTextSize(18);
        startBtn.setOnClickListener(v -> startFlow());
        root.addView(startBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(54)));

        stopBtn = new Button(this);
        stopBtn.setText("停止共享");
        stopBtn.setVisibility(View.GONE);
        stopBtn.setOnClickListener(v -> {
            Intent i = new Intent(this, ShareService.class).setAction(ShareService.ACTION_STOP);
            startService(i);
            Toast.makeText(this, "已停止共享", Toast.LENGTH_SHORT).show();
        });
        root.addView(stopBtn);

        codeView = new TextView(this);
        codeView.setTextSize(44);
        codeView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        codeView.setTextColor(Color.parseColor("#7cc4ff"));
        codeView.setGravity(Gravity.CENTER);
        codeView.setPadding(0, dp(18), 0, dp(4));
        root.addView(codeView);

        stateView = new TextView(this);
        stateView.setTextSize(13);
        stateView.setTextColor(Color.parseColor("#8fa0c0"));
        stateView.setGravity(Gravity.CENTER);
        stateView.setPadding(0, 0, 0, dp(18));
        root.addView(stateView);

        // 省电提示
        TextView battery = new TextView(this);
        battery.setText("建议：点下面把「小帮手」加入电池白名单，否则手机锁屏后可能被系统断网。");
        battery.setTextColor(Color.parseColor("#8fa0c0"));
        battery.setTextSize(13);
        root.addView(battery);
        Button batBtn = new Button(this);
        batBtn.setText("设置电池不限制");
        batBtn.setOnClickListener(v -> {
            try {
                Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                startActivity(i);
            } catch (Exception e) {
                try {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName())));
                } catch (Exception ignored) {
                }
            }
        });
        root.addView(batBtn);

        TextView footer = new TextView(this);
        footer.setText("\n提示：共享期间屏幕内容会显示在对方设备上，通知栏会一直显示「屏幕共享进行中」，点它可以随时停止。");
        footer.setTextSize(12);
        footer.setTextColor(Color.parseColor("#5d6b86"));
        root.addView(footer);

        return scroll;
    }

    private TextView stepLabel(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(Color.WHITE);
        t.setTextSize(17);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(16), 0, dp(6));
        return t;
    }

    private TextView tip(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(12);
        t.setTextColor(Color.parseColor("#5d6b86"));
        t.setPadding(0, dp(4), 0, dp(6));
        return t;
    }

    private void refresh() {
        boolean acc = isAccessibilityOn();
        if (acc) {
            accStatus.setText("✓ 无障碍已开启");
            accStatus.setTextColor(Color.parseColor("#5ad19b"));
            accBtn.setVisibility(View.GONE);
        } else {
            accStatus.setText("✗ 无障碍未开启（只能看画面，不能点）");
            accStatus.setTextColor(Color.parseColor("#ff8a80"));
            accBtn.setVisibility(View.VISIBLE);
        }

        ShareService s = ShareService.instance;
        if (s != null) {
            // 共享期间保持屏幕常亮，否则锁屏后对方只能看到黑屏
            getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            startBtn.setVisibility(View.GONE);
            stopBtn.setVisibility(View.VISIBLE);
            codeView.setText(s.code == null || s.code.isEmpty() ? "------" : s.code);
            String text = s.status + (s.connected ? "" : "");
            if (s.code != null && !s.code.isEmpty()) {
                text += "\n把这个 6 位配对码念给对方";
            }
            stateView.setText(text);
        } else {
            getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            startBtn.setVisibility(View.VISIBLE);
            stopBtn.setVisibility(View.GONE);
            codeView.setText("");
            stateView.setText("");
        }
    }

    private boolean isAccessibilityOn() {
        if (ControlService.ready()) return true;
        if (!ControlService.class.getName().isEmpty()) {
            try {
                String enabled = Settings.Secure.getString(getContentResolver(),
                        Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
                return enabled != null && enabled.contains(getPackageName() + "/" + ControlService.class.getName());
            } catch (Exception ignored) {
            }
        }
        return false;
    }

    /* ---------------- 启动流程 ---------------- */

    private void startFlow() {
        String url = urlInput.getText().toString().trim();
        if (url.isEmpty()) {
            Toast.makeText(this, "先填服务器地址，例如 ws://192.168.1.5:8787", Toast.LENGTH_LONG).show();
            return;
        }
        if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
            if (url.startsWith("http://")) url = "ws://" + url.substring(7);
            else if (url.startsWith("https://")) url = "wss://" + url.substring(8);
            else url = "ws://" + url;
            urlInput.setText(url);
        }
        getSharedPreferences("conf", MODE_PRIVATE).edit().putString("url", url).apply();

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            pendingStart = true;
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
            return;
        }
        askCapture();
    }

    private void askCapture() {
        MediaProjectionManager mgr = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        try {
            startActivityForResult(mgr.createScreenCaptureIntent(), REQ_CAPTURE);
        } catch (Exception e) {
            Toast.makeText(this, "无法请求录屏权限: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIF && pendingStart) {
            pendingStart = false;
            askCapture();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_CAPTURE) return;
        if (resultCode != RESULT_OK || data == null) {
            Toast.makeText(this, "你取消了录屏授权，无法共享", Toast.LENGTH_SHORT).show();
            return;
        }
        String url = urlInput.getText().toString().trim();
        ShareService.start(this, url, resultCode, data);
        Toast.makeText(this, "开始共享，请稍等几秒…", Toast.LENGTH_SHORT).show();
    }
}
