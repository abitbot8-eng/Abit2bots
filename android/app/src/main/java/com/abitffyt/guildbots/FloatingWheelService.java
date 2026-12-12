package com.abitffyt.guildbots;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.IBinder;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.animation.LinearInterpolator;
import android.widget.ImageView;
import android.widget.TextView;

import androidx.core.app.NotificationCompat;

public class FloatingWheelService extends Service {

    public static final String ACTION_START_BG = "com.abitffyt.guildbots.START_BG";
    public static final String ACTION_SHOW_WHEEL = "com.abitffyt.guildbots.SHOW_WHEEL";
    public static final String ACTION_HIDE_WHEEL = "com.abitffyt.guildbots.HIDE_WHEEL";
    public static final String ACTION_CUT_WHEEL = "com.abitffyt.guildbots.CUT_WHEEL";

    private static final String CHANNEL_ID = "abit_bots_bg";
    private static final int NOTIFICATION_ID = 1001;

    public static volatile boolean isServiceActive = false;

    private WindowManager windowManager;
    private View wheelView;
    private View cutTargetView;
    private WindowManager.LayoutParams wheelParams;
    private WindowManager.LayoutParams cutParams;
    private ObjectAnimator spinAnimator;

    private int screenWidth = 1080;
    private int screenHeight = 1920;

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
            showWheelOverlay();
        } else if (ACTION_HIDE_WHEEL.equals(action)) {
            removeWheelOverlay();
        } else if (ACTION_CUT_WHEEL.equals(action)) {
            removeWheelOverlay();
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

    private void showWheelOverlay() {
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
        closeBtn.setOnClickListener(v -> {
            removeWheelOverlay();
            stopSelf();
        });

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
                            removeWheelOverlay();
                            stopSelf();
                        } else if (!moved) {
                            reopenAppFromWheel();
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
        removeWheelOverlay();
        Intent intent = new Intent(this, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        startActivity(intent);
    }

    private void removeWheelOverlay() {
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

    private int dpToPx(int dp) {
        return Math.round(dp * getResources().getDisplayMetrics().density);
    }

    @Override
    public void onDestroy() {
        isServiceActive = false;
        removeWheelOverlay();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
