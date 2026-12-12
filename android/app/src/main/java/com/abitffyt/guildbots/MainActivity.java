package com.abitffyt.guildbots;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Outline;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.Window;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

public class MainActivity extends AppCompatActivity {

    private static final String PREFS_NAME = "abit_guild_prefs";
    private static final String KEY_PROMPTED_PERMS = "prompted_perms_v1";
    private static final String KEY_SERVER_URL = "custom_server_url_v1";
    private static final String KEY_USER_SESSION_TOKEN = "persistent_user_session_v1";
    private static final String KEY_ACTIVE_BASE_URL = "active_base_url_v1";
    private static final String MOBILE_CHROME_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private WebView mainWebView;
    private LinearLayout errorOverlay;
    private TextView errorTitleText;
    private TextView errorMessageText;
    private TextView errorUrlText;
    private ProgressBar errorProgress;
    private TextView btnRetryConnection;
    private TextView btnSwitchServer;
    private TextView btnCustomUrl;

    private LinearLayout splashOverlay;
    private FrameLayout splashLogoCard;
    private ImageView splashLogoImage;
    private TextView splashTitleText;
    private TextView splashSubtitleText;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private boolean minSplashElapsed = false;
    private boolean pageFinishedLoaded = false;
    private boolean splashDismissed = false;
    private boolean mainFrameFailedThisLoad = false;
    private int mainFrameRetryCount = 0;
    private String currentTargetUrl = BuildConfig.APP_URL;
    private String pendingApkAuthScript = null;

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
        setContentView(R.layout.activity_main);

        mainWebView = findViewById(R.id.mainWebView);
        errorOverlay = findViewById(R.id.errorOverlay);
        errorTitleText = findViewById(R.id.errorTitleText);
        errorMessageText = findViewById(R.id.errorMessageText);
        errorUrlText = findViewById(R.id.errorUrlText);
        errorProgress = findViewById(R.id.errorProgress);
        btnRetryConnection = findViewById(R.id.btnRetryConnection);
        btnSwitchServer = findViewById(R.id.btnSwitchServer);
        btnCustomUrl = findViewById(R.id.btnCustomUrl);

        splashOverlay = findViewById(R.id.splashOverlay);
        splashLogoCard = findViewById(R.id.splashLogoCard);
        splashLogoImage = findViewById(R.id.splashLogoImage);
        splashTitleText = findViewById(R.id.splashTitleText);
        splashSubtitleText = findViewById(R.id.splashSubtitleText);

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String savedUrl = prefs.getString(KEY_SERVER_URL, "");
        if (savedUrl != null && (savedUrl.startsWith("https://") || savedUrl.startsWith("http://"))) {
            currentTargetUrl = savedUrl;
        } else {
            currentTargetUrl = BuildConfig.APP_URL;
        }

        setupErrorOverlayControls();
        startNative3DSplashAnimation();

        configureWebView(mainWebView, false);
        mainWebView.addJavascriptInterface(new AbitAndroidBridge(), "AbitAndroidBridge");
        handleIncomingAuthIntent(getIntent());
        loadTargetUrl(currentTargetUrl);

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
                if (errorOverlay != null && errorOverlay.getVisibility() != View.VISIBLE && mainWebView.canGoBack()) {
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

    private void setupErrorOverlayControls() {
        if (btnRetryConnection != null) {
            btnRetryConnection.setOnClickListener(v -> {
                if (errorProgress != null) {
                    errorProgress.setVisibility(View.VISIBLE);
                }
                if (errorTitleText != null) {
                    errorTitleText.setText("Connecting to Server...");
                }
                loadTargetUrl(currentTargetUrl);
            });
        }

        if (btnSwitchServer != null) {
            btnSwitchServer.setOnClickListener(v -> {
                String nextUrl = BuildConfig.DEV_URL.equals(currentTargetUrl)
                        ? BuildConfig.APP_URL
                        : BuildConfig.DEV_URL;
                saveSelectedServerUrl(nextUrl);
                if (errorProgress != null) {
                    errorProgress.setVisibility(View.VISIBLE);
                }
                if (errorTitleText != null) {
                    errorTitleText.setText("Switching Server...");
                }
                loadTargetUrl(nextUrl);
            });
        }

        if (btnCustomUrl != null) {
            btnCustomUrl.setOnClickListener(v -> showCustomServerDialog());
        }
    }

    private void saveSelectedServerUrl(String url) {
        currentTargetUrl = url;
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (BuildConfig.APP_URL.equals(url)) {
            prefs.edit().remove(KEY_SERVER_URL).apply();
        } else {
            prefs.edit().putString(KEY_SERVER_URL, url).apply();
        }
        saveBaseOriginFromUrl(url);
    }

    private void saveBaseOriginFromUrl(String url) {
        String baseOrigin = BuildConfig.APP_URL;
        try {
            Uri parsed = Uri.parse(url);
            if (parsed.getScheme() != null && parsed.getAuthority() != null) {
                baseOrigin = parsed.getScheme() + "://" + parsed.getAuthority();
            }
        } catch (Exception ignored) {
        }
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(KEY_ACTIVE_BASE_URL, baseOrigin)
                .apply();
    }

    private void loadTargetUrl(String url) {
        currentTargetUrl = url;
        saveBaseOriginFromUrl(url);
        mainFrameRetryCount = 0;
        mainFrameFailedThisLoad = false;
        updateServerLabels();
        if (mainWebView != null) {
            mainWebView.loadUrl(url);
        }
    }

    private void updateServerLabels() {
        if (errorUrlText != null) {
            errorUrlText.setText(currentTargetUrl);
        }
        if (btnSwitchServer != null) {
            if (BuildConfig.DEV_URL.equals(currentTargetUrl)) {
                btnSwitchServer.setText("Switch to Live Published Server");
            } else {
                btnSwitchServer.setText("Switch to Dev Server (Owner Test)");
            }
        }
    }

    private void showErrorOverlay(String title, String message) {
        mainFrameFailedThisLoad = true;
        if (mainWebView != null) {
            mainWebView.setVisibility(View.INVISIBLE);
        }
        if (errorProgress != null) {
            errorProgress.setVisibility(View.GONE);
        }
        if (errorTitleText != null) {
            errorTitleText.setText(title);
        }
        if (errorMessageText != null) {
            errorMessageText.setText(message);
        }
        updateServerLabels();
        if (errorOverlay != null) {
            errorOverlay.setVisibility(View.VISIBLE);
        }
        dismissSplashNow();
    }

    private void showCustomServerDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(currentTargetUrl);
        input.setSelection(input.getText().length());
        int pad = Math.round(18f * getResources().getDisplayMetrics().density);
        input.setPadding(pad, pad, pad, pad);

        new AlertDialog.Builder(this)
                .setTitle("Server URL")
                .setMessage("Enter your published AI Studio or server URL:")
                .setView(input)
                .setPositiveButton("Connect", (dialog, which) -> {
                    String entered = input.getText().toString().trim();
                    if (!entered.startsWith("https://") && !entered.startsWith("http://")) {
                        Toast.makeText(this, "URL must start with https:// or http://", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    saveSelectedServerUrl(entered);
                    if (errorProgress != null) {
                        errorProgress.setVisibility(View.VISIBLE);
                    }
                    loadTargetUrl(entered);
                })
                .setNeutralButton("Reset Default", (dialog, which) -> {
                    saveSelectedServerUrl(BuildConfig.APP_URL);
                    if (errorProgress != null) {
                        errorProgress.setVisibility(View.VISIBLE);
                    }
                    loadTargetUrl(BuildConfig.APP_URL);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void startNative3DSplashAnimation() {
        float density = getResources().getDisplayMetrics().density;

        if (splashLogoImage != null) {
            final int radiusPx = Math.round(24f * density);
            splashLogoImage.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline outline) {
                    outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), radiusPx);
                }
            });
            splashLogoImage.setClipToOutline(true);
        }

        if (splashLogoCard != null) {
            splashLogoCard.setCameraDistance(9000f * density);
            splashLogoCard.setRotationY(-48f);
            splashLogoCard.setRotationX(16f);
            splashLogoCard.setScaleX(0.72f);
            splashLogoCard.setScaleY(0.72f);
            splashLogoCard.setAlpha(0f);

            splashLogoCard.animate()
                    .rotationY(360f)
                    .rotationX(0f)
                    .scaleX(1.04f)
                    .scaleY(1.04f)
                    .alpha(1f)
                    .setDuration(1250L)
                    .setInterpolator(new OvershootInterpolator(1.05f))
                    .withEndAction(() -> {
                        if (splashLogoCard != null) {
                            splashLogoCard.animate()
                                    .scaleX(1f)
                                    .scaleY(1f)
                                    .setDuration(280L)
                                    .start();
                        }
                    })
                    .start();
        }

        if (splashTitleText != null) {
            splashTitleText.setAlpha(0f);
            splashTitleText.setTranslationY(24f * density);
            splashTitleText.animate()
                    .alpha(1f)
                    .translationY(0f)
                    .setStartDelay(220L)
                    .setDuration(700L)
                    .setInterpolator(new DecelerateInterpolator())
                    .start();
        }

        if (splashSubtitleText != null) {
            splashSubtitleText.setAlpha(0f);
            splashSubtitleText.setTranslationY(18f * density);
            splashSubtitleText.animate()
                    .alpha(1f)
                    .translationY(0f)
                    .setStartDelay(380L)
                    .setDuration(650L)
                    .setInterpolator(new DecelerateInterpolator())
                    .start();
        }

        mainHandler.postDelayed(() -> {
            minSplashElapsed = true;
            maybeDismissSplash();
        }, 2000L);

        mainHandler.postDelayed(this::dismissSplashNow, 4200L);
    }

    private void maybeDismissSplash() {
        if (minSplashElapsed && pageFinishedLoaded) {
            dismissSplashNow();
        }
    }

    private void dismissSplashNow() {
        if (splashDismissed || splashOverlay == null) {
            return;
        }
        splashDismissed = true;
        splashOverlay.animate()
                .alpha(0f)
                .setDuration(320L)
                .withEndAction(() -> {
                    if (splashOverlay != null) {
                        splashOverlay.setVisibility(View.GONE);
                    }
                })
                .start();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView(WebView wv, boolean isPopup) {
        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setUserAgentString(MOBILE_CHROME_UA);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (!isPopup) {
                    mainFrameFailedThisLoad = false;
                }
            }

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

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                CookieManager.getInstance().flush();
                if (!isPopup) {
                    if (mainFrameFailedThisLoad) {
                        dismissSplashNow();
                        return;
                    }
                    mainFrameRetryCount = 0;
                    if (errorProgress != null) {
                        errorProgress.setVisibility(View.GONE);
                    }
                    if (errorOverlay != null) {
                        errorOverlay.setVisibility(View.GONE);
                    }
                    if (mainWebView != null) {
                        mainWebView.setVisibility(View.VISIBLE);
                    }
                    pageFinishedLoaded = true;
                    maybeDismissSplash();
                    if (pendingApkAuthScript != null && mainWebView != null) {
                        String script = pendingApkAuthScript;
                        pendingApkAuthScript = null;
                        mainWebView.evaluateJavascript(script, null);
                    }
                }
            }

            @Override
            public void onReceivedHttpError(
                    WebView view,
                    WebResourceRequest request,
                    WebResourceResponse errorResponse) {
                super.onReceivedHttpError(view, request, errorResponse);
                if (!isPopup && request != null && request.isForMainFrame() && errorResponse != null) {
                    int statusCode = errorResponse.getStatusCode();
                    if (statusCode >= 400) {
                        if (statusCode == 404 && BuildConfig.APP_URL.equals(currentTargetUrl)) {
                            showErrorOverlay(
                                    "Live App Not Published Yet (HTTP 404)",
                                    "Publish/Deploy your app in AI Studio to activate the live URL, or tap 'Switch to Dev Server' below to sign in and test."
                            );
                        } else {
                            showErrorOverlay(
                                    "Server Returned HTTP " + statusCode,
                                    "The server could not serve this page right now. Tap Retry, switch servers, or set a custom URL."
                            );
                        }
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (!isPopup && request != null && request.isForMainFrame()) {
                    mainFrameFailedThisLoad = true;
                    if (mainFrameRetryCount < 1) {
                        mainFrameRetryCount++;
                        mainHandler.postDelayed(() -> {
                            if (mainWebView != null) {
                                mainWebView.loadUrl(currentTargetUrl);
                            }
                        }, 1200L);
                    } else {
                        String desc = (error != null && error.getDescription() != null)
                                ? error.getDescription().toString()
                                : "Network connection failed.";
                        showErrorOverlay(
                                "Connection Failed",
                                "Could not reach the server (" + desc + "). Check internet or try another server."
                        );
                    }
                }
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
                        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("*/*");
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                                "application/zip",
                                "application/x-zip-compressed",
                                "application/octet-stream",
                                "*/*"
                        });
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        Intent chooser = Intent.createChooser(intent, "Select Bot ZIP Package");
                        fileChooserLauncher.launch(chooser);
                        return true;
                    } catch (Exception e) {
                        filePathCallback = null;
                        return false;
                    }
                }
            });
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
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
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message childMsg) {
                WebView.WebViewTransport transport = (WebView.WebViewTransport) childMsg.obj;
                transport.setWebView(popupWebView);
                childMsg.sendToTarget();
                return true;
            }

            @Override
            public void onCloseWindow(WebView window) {
                CookieManager.getInstance().flush();
                if (oauthPopupDialog != null && oauthPopupDialog.isShowing()) {
                    oauthPopupDialog.dismiss();
                }
                oauthPopupDialog = null;
                window.destroy();
            }
        });

        dialog.setContentView(popupWebView);
        Window win = dialog.getWindow();
        if (win != null) {
            win.clearFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                    | WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM);
            win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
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
                        "Allow 'Display over other apps' for the ABIT BOSS floating wheel",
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
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingAuthIntent(intent);
    }

    private void handleIncomingAuthIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        Uri data = intent.getData();
        if (data == null) {
            return;
        }
        String scheme = data.getScheme() != null ? data.getScheme().toLowerCase() : "";
        String host = data.getHost() != null ? data.getHost().toLowerCase() : "";
        if (!"abitbots".equals(scheme) || !"auth-callback".equals(host)) {
            return;
        }

        String accessToken = data.getQueryParameter("access_token");
        String idToken = data.getQueryParameter("id_token");
        String target = data.getQueryParameter("target");
        String err = data.getQueryParameter("error");
        String sessionToken = data.getQueryParameter("session_token");

        if (sessionToken != null && !sessionToken.trim().isEmpty()) {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_USER_SESSION_TOKEN, sessionToken.trim())
                    .apply();
        }

        String args = JSONObject.quote(accessToken != null ? accessToken : "") + ","
                + JSONObject.quote(idToken != null ? idToken : "") + ","
                + JSONObject.quote(target != null ? target : "user") + ","
                + JSONObject.quote(err != null ? err : "") + ","
                + JSONObject.quote(sessionToken != null ? sessionToken : "");

        String script = "if (window.__abitApkGoogleAuth) { window.__abitApkGoogleAuth(" + args + "); } "
                + "else { window.__abitPendingApkAuth = [" + args + "]; }";

        intent.setData(null);
        if (pageFinishedLoaded && !mainFrameFailedThisLoad && mainWebView != null) {
            mainWebView.evaluateJavascript(script, null);
        } else {
            pendingApkAuthScript = script;
        }
    }

    private boolean isPackageAvailable(String packageName) {
        try {
            getPackageManager().getPackageInfo(packageName, 0);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void openChromeCustomTabGoogleAuth(String target) {
        String baseUrl = currentTargetUrl;
        try {
            Uri parsed = Uri.parse(currentTargetUrl);
            if (parsed.getScheme() != null && parsed.getAuthority() != null) {
                baseUrl = parsed.getScheme() + "://" + parsed.getAuthority();
            }
        } catch (Exception ignored) {
            baseUrl = BuildConfig.APP_URL;
        }

        String safeTarget = "admin".equals(target) ? "admin" : "user";
        String authUrl = baseUrl + "/?apk_google_auth=1&target=" + Uri.encode(safeTarget);

        try {
            Intent customTabsIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(authUrl));
            Bundle extras = new Bundle();
            extras.putBinder("android.support.customtabs.extra.SESSION", null);
            customTabsIntent.putExtras(extras);
            customTabsIntent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", Color.parseColor("#03050C"));
            customTabsIntent.putExtra("android.support.customtabs.extra.ENABLE_URLBAR_HIDING", true);
            if (isPackageAvailable("com.android.chrome")) {
                customTabsIntent.setPackage("com.android.chrome");
            } else if (isPackageAvailable("com.chrome.beta")) {
                customTabsIntent.setPackage("com.chrome.beta");
            }
            startActivity(customTabsIntent);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(authUrl)));
            } catch (Exception ignored) {
                Toast.makeText(this, "No browser found for Google account picker.", Toast.LENGTH_SHORT).show();
            }
        }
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
    protected void onPause() {
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacksAndMessages(null);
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

        @JavascriptInterface
        public void startGoogleSignIn(String target) {
            runOnUiThread(() -> openChromeCustomTabGoogleAuth(target));
        }

        @JavascriptInterface
        public void saveSessionToken(String token) {
            if (token == null || token.trim().isEmpty()) {
                return;
            }
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_USER_SESSION_TOKEN, token.trim())
                    .apply();
            saveBaseOriginFromUrl(currentTargetUrl);
        }

        @JavascriptInterface
        public String getSessionToken() {
            return getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .getString(KEY_USER_SESSION_TOKEN, "");
        }

        @JavascriptInterface
        public void clearSessionToken() {
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .remove(KEY_USER_SESSION_TOKEN)
                    .apply();
        }
    }
}
