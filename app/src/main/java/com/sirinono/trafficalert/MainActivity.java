package com.sirinono.trafficalert;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioManager;
import android.media.ToneGenerator;
import android.net.Uri;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Locale;

public class MainActivity extends Activity implements LocationListener {
    // Assets are served from this fake https origin so fetch() and web workers behave as on a normal site.
    private static final String APP_HOST = "app.sirinono.local";
    private static final String APP_URL = "https://" + APP_HOST + "/index.html";
    private static final int REQ_LOCATION = 1;
    private static final int REQ_VOICE = 2;

    private WebView web;
    private LocationManager locationManager;
    private TextToSpeech tts;
    private boolean ttsReady;
    private ToneGenerator tone;
    private boolean wantLocation;
    private boolean background;
    private boolean listening;
    static MainActivity current;
    private OfflineStore offline;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        offline = new OfflineStore(this, this::js);
        web = new WebView(this);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);

        web.addJavascriptInterface(new Bridge(), "SiriNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (OfflineStore.MAP_HOST.equals(uri.getHost()) && "GET".equals(request.getMethod())) return offline.serveMap(uri);
                if (!APP_HOST.equals(uri.getHost())) return null;
                String path = uri.getPath() == null || uri.getPath().equals("/") ? "/index.html" : uri.getPath();
                try {
                    InputStream in = path.startsWith("/data/") ? offline.openData(path.substring(6)) : getAssets().open("www" + path);
                    return new WebResourceResponse(mimeOf(path), "utf-8", in);
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (APP_HOST.equals(uri.getHost())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }
        });

        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        tts = new TextToSpeech(this, status -> {
            if (status != TextToSpeech.SUCCESS) return;
            int r = tts.setLanguage(new Locale("vi", "VN"));
            ttsReady = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
        });
        try {
            tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 100);
        } catch (RuntimeException e) {
            tone = null;
        }

        web.loadUrl(APP_URL);
    }

    private static String mimeOf(String path) {
        String ext = MimeTypeMap.getFileExtensionFromUrl(path);
        if ("js".equals(ext)) return "text/javascript";
        if ("css".equals(ext)) return "text/css";
        if ("html".equals(ext)) return "text/html";
        if ("json".equals(ext)) return "application/json";
        if ("svg".equals(ext)) return "image/svg+xml";
        String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return m == null ? "application/octet-stream" : m;
    }

    private void js(String code) {
        runOnUiThread(() -> web.evaluateJavascript(code, null));
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressLint("MissingPermission")
    private void startLocation() {
        if (!hasLocationPermission()) {
            requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION);
            return;
        }
        locationManager.removeUpdates(this);
        listening = true;
        syncService();
        boolean any = false;
        for (String p : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            if (locationManager.getAllProviders().contains(p)) {
                locationManager.requestLocationUpdates(p, 1000, 0, this);
                any = true;
            }
        }
        boolean gpsOn = locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER);
        js("window.onNativeGpsStatus && window.onNativeGpsStatus(" + (any && gpsOn ? "'on'" : "'off'") + ")");
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != REQ_LOCATION) return;
        if (hasLocationPermission()) startLocation();
        else js("window.onNativeGpsStatus && window.onNativeGpsStatus('denied')");
    }

    @Override
    public void onLocationChanged(Location l) {
        // Once GPS is delivering, ignore the coarser network fixes.
        if (!LocationManager.GPS_PROVIDER.equals(l.getProvider()) && l.getAccuracy() > 60) return;
        try {
            JSONObject o = new JSONObject();
            o.put("lat", l.getLatitude());
            o.put("lon", l.getLongitude());
            o.put("speed", l.hasSpeed() ? l.getSpeed() : -1);
            o.put("bearing", l.hasBearing() ? l.getBearing() : -1);
            o.put("acc", l.hasAccuracy() ? l.getAccuracy() : -1);
            o.put("time", l.getTime());
            js("window.onNativeLocation && window.onNativeLocation(" + o + ")");
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onProviderEnabled(String provider) {
        js("window.onNativeGpsStatus && window.onNativeGpsStatus('on')");
    }

    @Override
    public void onProviderDisabled(String provider) {
        if (LocationManager.GPS_PROVIDER.equals(provider))
            js("window.onNativeGpsStatus && window.onNativeGpsStatus('off')");
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {
    }

    private void stopListening() {
        listening = false;
        locationManager.removeUpdates(this);
        syncService();
    }

    /** The foreground service runs exactly while GPS is on and background alerts are enabled. */
    private void syncService() {
        Intent i = new Intent(this, TrackingService.class);
        if (listening && background && hasLocationPermission()) {
            try {
                startForegroundService(i);
            } catch (RuntimeException ignored) {
                // Not allowed to start from the background; alerts resume when the app is opened.
            }
        } else stopService(i);
    }

    void stopBackgroundTracking() {
        if (!hasWindowFocus()) stopListening();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (wantLocation && !listening && hasLocationPermission()) startLocation();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (background && listening) return;
        stopListening();
        if (tts != null) tts.stop();
    }

    @Override
    protected void onDestroy() {
        stopListening();
        current = null;
        if (tts != null) tts.shutdown();
        if (tone != null) tone.release();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.onNativeBack ? window.onNativeBack() : false", handled -> {
            if (!"true".equals(handled)) MainActivity.super.onBackPressed();
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_VOICE || resultCode != RESULT_OK || data == null) return;
        ArrayList<String> r = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        if (r == null || r.isEmpty()) return;
        js("window.onNativeVoice && window.onNativeVoice(" + JSONObject.quote(r.get(0)) + ")");
    }

    private class Bridge {
        @JavascriptInterface
        public void startLocation() {
            wantLocation = true;
            runOnUiThread(MainActivity.this::startLocation);
        }

        @JavascriptInterface
        public void stopLocation() {
            wantLocation = false;
            runOnUiThread(MainActivity.this::stopListening);
        }

        @JavascriptInterface
        public void setBackground(boolean on) {
            runOnUiThread(() -> {
                background = on;
                if (on && android.os.Build.VERSION.SDK_INT >= 33
                        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                        && hasLocationPermission())
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 3);
                syncService();
            });
        }

        @JavascriptInterface
        public boolean speak(String text) {
            if (!ttsReady) return false;
            tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "siri");
            return true;
        }

        @JavascriptInterface
        public void beep(int ms) {
            if (tone != null) tone.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, ms);
        }

        @JavascriptInterface
        public void vibrate(int ms) {
            Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null) v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
        }

        @JavascriptInterface
        public void voiceSearch() {
            runOnUiThread(() -> {
                Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "vi-VN");
                try {
                    startActivityForResult(i, REQ_VOICE);
                } catch (ActivityNotFoundException e) {
                    js("window.onNativeVoiceError && window.onNativeVoiceError()");
                }
            });
        }

        @JavascriptInterface
        public void openLocationSettings() {
            runOnUiThread(() -> startActivity(new Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)));
        }

        @JavascriptInterface
        public void offlineDownload(String tiles, boolean force) { offline.downloadTiles(tiles, force); }

        @JavascriptInterface
        public void offlineCancel() { offline.cancel(); }

        @JavascriptInterface
        public void offlineUsage() { offline.reportUsage(); }

        @JavascriptInterface
        public void offlineClear() { offline.clearTiles(); }

        @JavascriptInterface
        public boolean unmetered() { return offline.unmetered(); }

        @JavascriptInterface
        public void updateData() { offline.updateData(); }

        @JavascriptInterface
        public void setDark(boolean dark) {
            runOnUiThread(() -> {
                View d = getWindow().getDecorView();
                int f = d.getSystemUiVisibility();
                d.setSystemUiVisibility(dark ? f & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                        : f | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
                getWindow().setStatusBarColor(dark ? 0xFF10141C : 0xFFEEF3EA);
                getWindow().setNavigationBarColor(dark ? 0xFF10141C : 0xFFEEF3EA);
            });
        }
    }
}
