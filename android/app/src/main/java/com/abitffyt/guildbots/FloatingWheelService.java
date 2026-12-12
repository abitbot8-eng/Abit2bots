package com.abitffyt.guildbots;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.animation.LinearInterpolator;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class FloatingWheelService extends Service {

    public static final String ACTION_START_BG = "com.abitffyt.guildbots.START_BG";
    public static final String ACTION_SHOW_WHEEL = "com.abitffyt.guildbots.SHOW_WHEEL";
    public static final String ACTION_HIDE_WHEEL = "com.abitffyt.guildbots.HIDE_WHEEL";
    public static final String ACTION_CUT_WHEEL = "com.abitffyt.guildbots.CUT_WHEEL";

    private static final String CHANNEL_ID = "abit_bots_bg";
    private static final int NOTIFICATION_ID = 1001;
    private static final String PREFS_NAME = "abit_guild_prefs";
    private static final String KEY_USER_SESSION_TOKEN = "persistent_user_session_v1";
    private static final String KEY_ACTIVE_BASE_URL = "active_base_url_v1";

    public static volatile boolean isServiceActive = false;

    private WindowManager windowManager;
    private View wheelView;
    private View floatingWindowView;
    private View cutTargetView;
    private WindowManager.LayoutParams wheelParams;
    private WindowManager.LayoutParams floatingParams;
    private WindowManager.LayoutParams cutParams;
    private ObjectAnimator spinAnimator;

    private TextView floatingTitleText;
    private TextView floatingToggleBtn;
    private LinearLayout floatingStopConfirmBar;
    private ScrollView floatingLogScroll;
    private TextView floatingLogText;
    private EditText floatingCmdInput;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService networkExecutor = Executors.newSingleThreadExecutor();
    private boolean pollingActive = false;
    private String currentBotStatus = "STOPPED";
    private String lastRenderedLogs = "";

    private int screenWidth = 1080;
    private int screenHeight = 1920;

    private final Runnable pollRunnable = new Runnable() {
        @Override
        public void run() {
            if (!pollingActive || floatingWindowView == null) {
                return;
            }
            fetchBotStatusFromServer();
            mainHandler.postDelayed(this, 2500L);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        isServiceActive = true;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        DisplayMetrics metrics = getResources().getDisplayMetrics();
        screenWidth = metrics.widthPixels;
        screenHeight = metrics.heightPixels;
        ensureForegroundNotification();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureForegroundNotification();
        String action = intent != null ? intent.getAction() : ACTION_START_BG;
        if (ACTION_SHOW_WHEEL.equals(action)) {
            removeWheelOrbOnly();
            showFloatingTerminalOverlay();
        } else if (ACTION_HIDE_WHEEL.equals(action)) {
            removeAllOverlays();
        } else if (ACTION_CUT_WHEEL.equals(action)) {
            removeAllOverlays();
            stopSelf();
        }
        return START_STICKY;
    }

    private void ensureForegroundNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm != null) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.notif_channel_name),
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_bot)
                .setContentTitle(getString(R.string.notif_title))
                .setContentText(getString(R.string.notif_text))
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pendingIntent)
                .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private boolean canDrawOverlays() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            return Settings.canDrawOverlays(this);
        }
        return true;
    }

    private int overlayType() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY;
        }
        return WindowManager.LayoutParams.TYPE_PHONE;
    }

    @SuppressLint("ClickableViewAccessibility")
    private void showFloatingTerminalOverlay() {
        if (!canDrawOverlays() || windowManager == null) {
            return;
        }
        if (floatingWindowView != null) {
            startStatusPolling();
            return;
        }

        LayoutInflater inflater = LayoutInflater.from(this);
        floatingWindowView = inflater.inflate(R.layout.overlay_floating_terminal, null);

        int cardWidth = Math.min(dpToPx(346), Math.round(screenWidth * 0.92f));
        floatingParams = new WindowManager.LayoutParams(
                cardWidth,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT
        );
        floatingParams.gravity = Gravity.TOP | Gravity.START;
        floatingParams.x = Math.max(0, (screenWidth - cardWidth) / 2);
        floatingParams.y = Math.max(dpToPx(48), screenHeight / 7);

        View headerBar = floatingWindowView.findViewById(R.id.floatingHeaderBar);
        floatingTitleText = floatingWindowView.findViewById(R.id.floatingTitleText);
        floatingToggleBtn = floatingWindowView.findViewById(R.id.floatingToggleBtn);
        floatingStopConfirmBar = floatingWindowView.findViewById(R.id.floatingStopConfirmBar);
        TextView stopCancelBtn = floatingWindowView.findViewById(R.id.floatingStopCancelBtn);
        TextView stopConfirmBtn = floatingWindowView.findViewById(R.id.floatingStopConfirmBtn);
        TextView minimizeBtn = floatingWindowView.findViewById(R.id.floatingMinimizeBtn);
        TextView closeBtn = floatingWindowView.findViewById(R.id.floatingCloseBtn);
        floatingLogScroll = floatingWindowView.findViewById(R.id.floatingLogScroll);
        floatingLogText = floatingWindowView.findViewById(R.id.floatingLogText);
        floatingCmdInput = floatingWindowView.findViewById(R.id.floatingCmdInput);
        TextView sendBtn = floatingWindowView.findViewById(R.id.floatingSendBtn);

        headerBar.setOnTouchListener(new View.OnTouchListener() {
            private int initialX;
            private int initialY;
            private float initialTouchX;
            private float initialTouchY;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                switch (event.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initialX = floatingParams.x;
                        initialY = floatingParams.y;
                        initialTouchX = event.getRawX();
                        initialTouchY = event.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        floatingParams.x = initialX + Math.round(event.getRawX() - initialTouchX);
                        floatingParams.y = initialY + Math.round(event.getRawY() - initialTouchY);
                        if (floatingWindowView != null && windowManager != null) {
                            windowManager.updateViewLayout(floatingWindowView, floatingParams);
                        }
                        return true;
                }
                return false;
            }
        });

        floatingToggleBtn.setOnClickListener(v -> {
            if ("RUNNING".equals(currentBotStatus) || "STARTING".equals(currentBotStatus)) {
                if (floatingStopConfirmBar != null) {
                    floatingStopConfirmBar.setVisibility(
                            floatingStopConfirmBar.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE
                    );
                }
            } else {
                startBotFromOverlay();
            }
        });

        stopCancelBtn.setOnClickListener(v -> {
            if (floatingStopConfirmBar != null) {
                floatingStopConfirmBar.setVisibility(View.GONE);
            }
        });

        stopConfirmBtn.setOnClickListener(v -> {
            if (floatingStopConfirmBar != null) {
                floatingStopConfirmBar.setVisibility(View.GONE);
            }
            stopBotFromOverlay();
        });

        minimizeBtn.setOnClickListener(v -> {
            setFloatingInputFocusable(false);
            removeFloatingTerminalOnly();
            showWheelOrbOverlay();
        });

        closeBtn.setOnClickListener(v -> removeAllOverlays());

        floatingCmdInput.setOnTouchListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_DOWN) {
                setFloatingInputFocusable(true);
            }
            return false;
        });

        floatingCmdInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_DONE) {
                sendCommandFromOverlay();
                return true;
            }
            return false;
        });

        sendBtn.setOnClickListener(v -> sendCommandFromOverlay());

        windowManager.addView(floatingWindowView, floatingParams);
        startStatusPolling();
    }

    private void setFloatingInputFocusable(boolean focusable) {
        if (floatingWindowView == null || floatingParams == null || windowManager == null) {
            return;
        }
        if (focusable) {
            floatingParams.flags &= ~WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            windowManager.updateViewLayout(floatingWindowView, floatingParams);
            if (floatingCmdInput != null) {
                floatingCmdInput.requestFocus();
                InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) {
                    imm.showSoftInput(floatingCmdInput, InputMethodManager.SHOW_IMPLICIT);
                }
            }
        } else {
            if (floatingCmdInput != null) {
                InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) {
                    imm.hideSoftInputFromWindow(floatingCmdInput.getWindowToken(), 0);
                }
                floatingCmdInput.clearFocus();
            }
            floatingParams.flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            windowManager.updateViewLayout(floatingWindowView, floatingParams);
        }
    }

    private void startStatusPolling() {
        pollingActive = true;
        mainHandler.removeCallbacks(pollRunnable);
        mainHandler.post(pollRunnable);
    }

    private void stopStatusPolling() {
        pollingActive = false;
        mainHandler.removeCallbacks(pollRunnable);
    }

    private String getSavedToken() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        return prefs.getString(KEY_USER_SESSION_TOKEN, "");
    }

    private String getBaseOrigin() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String saved = prefs.getString(KEY_ACTIVE_BASE_URL, BuildConfig.APP_URL);
        if (saved == null || saved.trim().isEmpty()) {
            return BuildConfig.APP_URL;
        }
        return saved.replaceAll("/+$", "");
    }

    private void fetchBotStatusFromServer() {
        final String token = getSavedToken();
        final String baseUrl = getBaseOrigin();
        if (token.isEmpty()) {
            mainHandler.post(() -> {
                if (floatingTitleText != null) {
                    floatingTitleText.setText("ABIT BOSS · Sign In Needed");
                }
            });
            return;
        }

        networkExecutor.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/bot/status").openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setRequestProperty("Authorization", "Bearer " + token);

                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    String body = readStream(conn.getInputStream());
                    JSONObject json = new JSONObject(body);
                    JSONObject state = json.optJSONObject("state");
                    String status = state != null ? state.optString("botStatus", "STOPPED") : "STOPPED";
                    JSONArray logsArr = json.optJSONArray("logs");

                    StringBuilder sb = new StringBuilder();
                    if (logsArr != null && logsArr.length() > 0) {
                        int startIdx = Math.max(0, logsArr.length() - 35);
                        for (int i = startIdx; i < logsArr.length(); i++) {
                            JSONObject entry = logsArr.optJSONObject(i);
                            if (entry == null) continue;
                            String msg = entry.optString("message", "");
                            String clean = msg.replaceAll("\\x1B\\[[0-9;?]*[A-Za-z]", "").trim();
                            if (!clean.isEmpty()) {
                                if (sb.length() > 0) sb.append('\n');
                                sb.append(clean);
                            }
                        }
                    }
                    final String rendered = sb.length() > 0
                            ? sb.toString()
                            : "Terminal Ready - Tap ON or START.";

                    mainHandler.post(() -> applyFloatingState(status, rendered));
                }
                conn.disconnect();
            } catch (Exception ignored) {
            }
        });
    }

    private void startBotFromOverlay() {
        final String token = getSavedToken();
        final String baseUrl = getBaseOrigin();
        if (token.isEmpty()) {
            reopenAppFromWheel();
            return;
        }

        networkExecutor.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/bot/start").openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write("{}".getBytes(StandardCharsets.UTF_8));
                }

                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    mainHandler.post(this::fetchBotStatusFromServer);
                } else {
                    String errBody = readStream(conn.getErrorStream());
                    JSONObject errJson = new JSONObject(errBody);
                    final String msg = errJson.optString("error", "Enter access key inside app");
                    mainHandler.post(() -> {
                        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                        if (msg.toLowerCase().contains("key")) {
                            reopenAppFromWheel();
                        }
                    });
                }
                conn.disconnect();
            } catch (Exception e) {
                mainHandler.post(() ->
                        Toast.makeText(this, "Could not start from overlay", Toast.LENGTH_SHORT).show()
                );
            }
        });
    }

    private void stopBotFromOverlay() {
        final String token = getSavedToken();
        final String baseUrl = getBaseOrigin();
        if (token.isEmpty()) {
            return;
        }

        networkExecutor.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/bot/stop").openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write("{}".getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
                conn.disconnect();
                mainHandler.post(this::fetchBotStatusFromServer);
            } catch (Exception ignored) {
            }
        });
    }

    private void sendCommandFromOverlay() {
        if (floatingCmdInput == null) {
            return;
        }
        final String cmd = floatingCmdInput.getText().toString().trim();
        setFloatingInputFocusable(false);
        if (cmd.isEmpty()) {
            return;
        }
        floatingCmdInput.setText("");

        final String token = getSavedToken();
        final String baseUrl = getBaseOrigin();
        if (token.isEmpty()) {
            reopenAppFromWheel();
            return;
        }

        networkExecutor.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/bot/console").openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
                JSONObject payload = new JSONObject();
                payload.put("command", cmd);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
                conn.disconnect();
                mainHandler.post(this::fetchBotStatusFromServer);
            } catch (Exception ignored) {
            }
        });
    }

    private void applyFloatingState(String status, String logsText) {
        currentBotStatus = status;
        boolean active = "RUNNING".equals(status) || "STARTING".equals(status);

        if (floatingTitleText != null) {
            String label = "RUNNING".equals(status) ? "Running" : "STARTING".equals(status) ? "Starting" : "Ready";
            floatingTitleText.setText("ABIT BOSS · " + label);
        }
        if (floatingToggleBtn != null) {
            floatingToggleBtn.setText(active ? "ON" : "OFF");
            floatingToggleBtn.setBackgroundResource(
                    active ? R.drawable.bg_floating_toggle_on : R.drawable.bg_floating_toggle_off
            );
            floatingToggleBtn.setTextColor(active ? Color.parseColor("#04120B") : Color.parseColor("#E2E8F0"));
        }
        if (floatingLogText != null && !logsText.equals(lastRenderedLogs)) {
            lastRenderedLogs = logsText;
            floatingLogText.setText(logsText);
            if (floatingLogScroll != null) {
                floatingLogScroll.post(() -> floatingLogScroll.fullScroll(View.FOCUS_DOWN));
            }
        }
    }

    private String readStream(InputStream is) {
        if (is == null) return "{}";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line);
            }
        } catch (Exception ignored) {
        }
        return sb.toString();
    }

    @SuppressLint("ClickableViewAccessibility")
    private void showWheelOrbOverlay() {
        if (!canDrawOverlays() || windowManager == null) {
            return;
        }
        if (wheelView != null) {
            return;
        }

        LayoutInflater inflater = LayoutInflater.from(this);
        wheelView = inflater.inflate(R.layout.overlay_spin_wheel, null);

        wheelParams = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        wheelParams.gravity = Gravity.TOP | Gravity.START;
        wheelParams.x = Math.max(0, screenWidth - dpToPx(88));
        wheelParams.y = Math.max(0, screenHeight / 3);

        ImageView spinnerImg = wheelView.findViewById(R.id.wheelSpinnerImage);
        spinAnimator = ObjectAnimator.ofFloat(spinnerImg, View.ROTATION, 0f, 360f);
        spinAnimator.setDuration(4500);
        spinAnimator.setRepeatCount(ValueAnimator.INFINITE);
        spinAnimator.setInterpolator(new LinearInterpolator());
        spinAnimator.start();

        TextView closeBtn = wheelView.findViewById(R.id.wheelCloseBtn);
        closeBtn.setOnClickListener(v -> removeAllOverlays());

        wheelView.setOnTouchListener(new View.OnTouchListener() {
            private int initialX;
            private int initialY;
            private float initialTouchX;
            private float initialTouchY;
            private boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                switch (event.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initialX = wheelParams.x;
                        initialY = wheelParams.y;
                        initialTouchX = event.getRawX();
                        initialTouchY = event.getRawY();
                        moved = false;
                        return true;

                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - initialTouchX;
                        float dy = event.getRawY() - initialTouchY;
                        int dragSlop = dpToPx(6);
                        if (Math.abs(dx) > dragSlop || Math.abs(dy) > dragSlop) {
                            moved = true;
                            showCutTarget();
                        }
                        wheelParams.x = initialX + (int) dx;
                        wheelParams.y = initialY + (int) dy;
                        if (wheelView != null && windowManager != null) {
                            windowManager.updateViewLayout(wheelView, wheelParams);
                        }
                        updateCutTargetHighlight(event.getRawX(), event.getRawY());
                        return true;

                    case MotionEvent.ACTION_UP:
                        boolean droppedOnCut = isInsideCutTarget(event.getRawX(), event.getRawY());
                        removeCutTarget();
                        if (droppedOnCut) {
                            removeAllOverlays();
                        } else if (!moved) {
                            removeWheelOrbOnly();
                            showFloatingTerminalOverlay();
                        }
                        return true;
                }
                return false;
            }
        });

        windowManager.addView(wheelView, wheelParams);
    }

    private void showCutTarget() {
        if (cutTargetView != null || windowManager == null || !canDrawOverlays()) {
            return;
        }
        LayoutInflater inflater = LayoutInflater.from(this);
        cutTargetView = inflater.inflate(R.layout.overlay_cut_target, null);
        cutParams = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT
        );
        cutParams.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        cutParams.y = dpToPx(42);
        windowManager.addView(cutTargetView, cutParams);
    }

    private boolean isInsideCutTarget(float rawX, float rawY) {
        if (cutTargetView == null) {
            return false;
        }
        float centerX = screenWidth / 2f;
        float centerY = screenHeight - dpToPx(74);
        float distSq = (rawX - centerX) * (rawX - centerX) + (rawY - centerY) * (rawY - centerY);
        float threshold = dpToPx(64);
        return distSq <= threshold * threshold;
    }

    private void updateCutTargetHighlight(float rawX, float rawY) {
        if (cutTargetView == null) {
            return;
        }
        float scale = isInsideCutTarget(rawX, rawY) ? 1.25f : 1.0f;
        cutTargetView.setScaleX(scale);
        cutTargetView.setScaleY(scale);
    }

    private void removeCutTarget() {
        if (cutTargetView != null && windowManager != null) {
            try {
                windowManager.removeView(cutTargetView);
            } catch (Exception ignored) {
            }
            cutTargetView = null;
        }
    }

    private void reopenAppFromWheel() {
        removeAllOverlays();
        Intent intent = new Intent(this, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        startActivity(intent);
    }

    private void removeWheelOrbOnly() {
        removeCutTarget();
        if (spinAnimator != null) {
            spinAnimator.cancel();
            spinAnimator = null;
        }
        if (wheelView != null && windowManager != null) {
            try {
                windowManager.removeView(wheelView);
            } catch (Exception ignored) {
            }
            wheelView = null;
        }
    }

    private void removeFloatingTerminalOnly() {
        stopStatusPolling();
        if (floatingWindowView != null && windowManager != null) {
            try {
                windowManager.removeView(floatingWindowView);
            } catch (Exception ignored) {
            }
            floatingWindowView = null;
        }
        floatingTitleText = null;
        floatingToggleBtn = null;
        floatingStopConfirmBar = null;
        floatingLogScroll = null;
        floatingLogText = null;
        floatingCmdInput = null;
    }

    private void removeAllOverlays() {
        removeFloatingTerminalOnly();
        removeWheelOrbOnly();
    }

    private int dpToPx(int dp) {
        return Math.round(dp * getResources().getDisplayMetrics().density);
    }

    @Override
    public void onDestroy() {
        isServiceActive = false;
        removeAllOverlays();
        networkExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
