package com.abitffyt.guildbots;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

public class MainActivity extends AppCompatActivity {

    private static final String PREFS_NAME = "abit_guild_prefs";
    private static final String KEY_PROMPTED_PERMS = "prompted_perms_v1";
    private static final String MOBILE_CHROME_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private WebView mainWebView;
    private Dialog oauthPopupDialog;
    private ValueCallback<Uri[]> filePathCallback;

    private final ActivityResultLauncher<Intent> fileChooserLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (filePathCallback == null) {
                    return;
                }
                Uri[] results = null;
                if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                    Intent data = result.getData();
                    if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    } else if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    }
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        mainWebView = new WebView(this);
        mainWebView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(mainWebView);

        configureWebView(mainWebView, false);
        mainWebView.addJavascriptInterface(new AbitAndroidBridge(), "AbitAndroidBridge");
        mainWebView.loadUrl(BuildConfig.APP_URL);

        requestInitialPermissionsOnce();
        startBackgroundKeepAliveService();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (oauthPopupDialog != null && oauthPopupDialog.isShowing()) {
                    oauthPopupDialog.dismiss();
                    oauthPopupDialog = null;
                    return;
                }
                if (mainWebView.canGoBack()) {
                    mainWebView.goBack();
                    return;
                }
                if (hasOverlayPermission()) {
                    launchWheelAndMinimize();
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView(WebView wv, boolean isPopup) {
        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setUserAgentString(MOBILE_CHROME_UA);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
                String host = uri.getHost() != null ? uri.getHost().toLowerCase() : "";
                if ("whatsapp".equals(scheme) || "tel".equals(scheme) || "mailto".equals(scheme)
                        || host.contains("wa.me") || host.contains("api.whatsapp.com")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                    }
                    return true;
                }
                return false;
            }
        });

        if (!isPopup) {
            wv.setWebChromeClient(new WebChromeClient() {
                @Override
                public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                    openGoogleOAuthPopup(resultMsg);
                    return true;
                }

                @Override
                public boolean onShowFileChooser(
                        WebView webView,
                        ValueCallback<Uri[]> filePathCallbackParam,
                        FileChooserParams fileChooserParams) {
                    if (filePathCallback != null) {
                        filePathCallback.onReceiveValue(null);
                    }
                    filePathCallback = filePathCallbackParam;
                    try {
                        Intent intent = fileChooserParams.createIntent();
                        fileChooserLauncher.launch(intent);
                        return true;
                    } catch (Exception e) {
                        filePathCallback = null;
                        return false;
                    }
                }
            });
        }
    }

    private void openGoogleOAuthPopup(Message resultMsg) {
        if (oauthPopupDialog != null && oauthPopupDialog.isShowing()) {
            oauthPopupDialog.dismiss();
        }
        Dialog dialog = new Dialog(this, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        WebView popupWebView = new WebView(this);
        configureWebView(popupWebView, true);
        popupWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onCloseWindow(WebView window) {
                if (oauthPopupDialog != null) {
                    oauthPopupDialog.dismiss();
                    oauthPopupDialog = null;
                }
                window.destroy();
            }
        });

        dialog.setContentView(popupWebView);
        dialog.setOnDismissListener(d -> {
            CookieManager.getInstance().flush();
            oauthPopupDialog = null;
        });
        dialog.show();
        oauthPopupDialog = dialog;

        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
        transport.setWebView(popupWebView);
        resultMsg.sendToTarget();
    }

    private void requestInitialPermissionsOnce() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                        this,
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        201
                );
            }
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (!prefs.getBoolean(KEY_PROMPTED_PERMS, false)) {
            prefs.edit().putBoolean(KEY_PROMPTED_PERMS, true).apply();

            if (!hasOverlayPermission()) {
                Toast.makeText(
                        this,
                        "Allow 'Display over other apps' for the ABIT BOTS floating wheel",
                        Toast.LENGTH_LONG
                ).show();
                openOverlayPermissionScreen();
            } else {
                requestIgnoreBatteryOptimizations();
            }
        }
    }

    private void requestIgnoreBatteryOptimizations() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception ignored) {
                }
            }
        }
    }

    private boolean hasOverlayPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            return Settings.canDrawOverlays(this);
        }
        return true;
    }

    private void openOverlayPermissionScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName())
                );
                startActivity(intent);
            } catch (Exception ignored) {
            }
        }
    }

    private void startBackgroundKeepAliveService() {
        Intent serviceIntent = new Intent(this, FloatingWheelService.class);
        serviceIntent.setAction(FloatingWheelService.ACTION_START_BG);
        ContextCompat.startForegroundService(this, serviceIntent);
    }

    private void launchWheelAndMinimize() {
        Intent serviceIntent = new Intent(this, FloatingWheelService.class);
        serviceIntent.setAction(FloatingWheelService.ACTION_SHOW_WHEEL);
        ContextCompat.startForegroundService(this, serviceIntent);
        moveTaskToBack(true);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (FloatingWheelService.isServiceActive) {
            Intent hideIntent = new Intent(this, FloatingWheelService.class);
            hideIntent.setAction(FloatingWheelService.ACTION_HIDE_WHEEL);
            startService(hideIntent);
        }
    }

    @Override
    protected void onDestroy() {
        CookieManager.getInstance().flush();
        if (oauthPopupDialog != null && oauthPopupDialog.isShowing()) {
            oauthPopupDialog.dismiss();
        }
        super.onDestroy();
    }

    public class AbitAndroidBridge {
        @JavascriptInterface
        public boolean isAndroidApp() {
            return true;
        }

        @JavascriptInterface
        public boolean hasOverlayPermission() {
            return MainActivity.this.hasOverlayPermission();
        }

        @JavascriptInterface
        public void requestOverlayPermission() {
            runOnUiThread(() -> {
                openOverlayPermissionScreen();
                requestIgnoreBatteryOptimizations();
            });
        }

        @JavascriptInterface
        public void minimizeToWheel() {
            runOnUiThread(() -> {
                if (!MainActivity.this.hasOverlayPermission()) {
                    openOverlayPermissionScreen();
                    return;
                }
                launchWheelAndMinimize();
            });
        }

        @JavascriptInterface
        public void hideWheelOverlay() {
            runOnUiThread(() -> {
                Intent hideIntent = new Intent(MainActivity.this, FloatingWheelService.class);
                hideIntent.setAction(FloatingWheelService.ACTION_HIDE_WHEEL);
                startService(hideIntent);
            });
        }
    }
}
