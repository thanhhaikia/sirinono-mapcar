package com.sirinono.trafficalert;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Offline storage: map tiles, styles, fonts and sprites of the map host are kept on disk and served
 * from there when present, and the Vietnam road data pack (speed limits, cameras, signs) is updated
 * from DATA_BASE. Files shipped inside the APK are the last fallback for both.
 */
class OfflineStore {
    static final String MAP_HOST = "tiles.openfreemap.org";
    static final String DATA_BASE = "https://raw.githubusercontent.com/thanhhaikia/sirinono-mapcar/data/";
    static final String DATA_FILE = "vn-data.json";
    static final String DATA_VERSION_FILE = "vn-data.version.json";
    private static final Pattern TILE = Pattern.compile("^planet/[^/]+/(\\d+/\\d+/\\d+\\.pbf)$");

    interface Js { void call(String code); }

    private final Context ctx;
    private final Js js;
    private final File mapDir, dataDir;
    private ExecutorService pool;
    private volatile int generation;

    OfflineStore(Context ctx, Js js) {
        this.ctx = ctx.getApplicationContext();
        this.js = js;
        mapDir = new File(this.ctx.getFilesDir(), "ofm");
        dataDir = new File(this.ctx.getFilesDir(), "data");
    }

    // ---------- map host ----------
    /** Tiles are stored without the dataset version in their path, so a newer dataset reuses the slot. */
    private static String keyOf(String path) {
        String k = path.startsWith("/") ? path.substring(1) : path;
        Matcher m = TILE.matcher(k);
        if (m.matches()) return "planet/" + m.group(1);
        int slash = k.lastIndexOf('/');
        return k.indexOf('.', slash + 1) < 0 ? k + ".json" : k;
    }

    private static String mime(String key) {
        if (key.endsWith(".png")) return "image/png";
        if (key.endsWith(".json")) return "application/json";
        return "application/x-protobuf";
    }

    private static WebResourceResponse respond(String mime, InputStream in) {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        if (in == null) return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", h, new ByteArrayInputStream(new byte[0]));
        return new WebResourceResponse(mime, null, 200, "OK", h, in);
    }

    WebResourceResponse serveMap(Uri uri) {
        String key = keyOf(uri.getPath() == null ? "" : uri.getPath());
        File f = new File(mapDir, key);
        // Style and tile index change with every dataset, so ask the network first.
        boolean meta = key.startsWith("styles/") || key.equals("planet.json");
        try {
            if (meta) {
                try {
                    return respond(mime(key), new ByteArrayInputStream(download(uri.toString(), f, 6000)));
                } catch (IOException offline) { /* fall through to the stored copy */ }
            }
            if (f.isFile()) return respond(mime(key), new FileInputStream(f));
            try {
                return respond(mime(key), ctx.getAssets().open("ofm/" + key));
            } catch (IOException notBundled) { /* fall through */ }
            if (!meta) return respond(mime(key), new ByteArrayInputStream(download(uri.toString(), f, 15000)));
        } catch (IOException e) { /* offline and not stored */ }
        return respond(null, null);
    }

    private static byte[] download(String url, File to, int timeout) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(timeout);
        c.setReadTimeout(timeout + 9000);
        try {
            int code = c.getResponseCode();
            if (code != 200 && code != 204) throw new IOException("HTTP " + code);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (code == 200) try (InputStream in = c.getInputStream()) { copy(in, out); }
            byte[] data = out.toByteArray();
            if (to != null) write(to, data);
            return data;
        } finally {
            c.disconnect();
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[16384];
        for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
    }

    private static void write(File to, byte[] data) throws IOException {
        File dir = to.getParentFile();
        if (dir != null) dir.mkdirs();
        File tmp = new File(to.getPath() + "." + Thread.currentThread().getId() + ".tmp");
        try (FileOutputStream o = new FileOutputStream(tmp)) { o.write(data); }
        if (!tmp.renameTo(to)) { tmp.delete(); throw new IOException("rename failed"); }
    }

    // ---------- area download ----------
    /** tiles: "z/x/y" separated by commas. force re-downloads tiles already stored (dataset update). */
    synchronized void downloadTiles(String tiles, boolean force) {
        cancel();
        final int gen = generation;
        final String[] list = tiles.isEmpty() ? new String[0] : tiles.split(",");
        final AtomicInteger done = new AtomicInteger(), failed = new AtomicInteger();
        final AtomicLong bytes = new AtomicLong(), lastReport = new AtomicLong();
        pool = Executors.newFixedThreadPool(6);
        final ExecutorService p = pool;
        p.execute(() -> {
            String template;
            try {
                String json = new String(download("https://" + MAP_HOST + "/planet", new File(mapDir, "planet.json"), 10000), StandardCharsets.UTF_8);
                template = new JSONObject(json).getJSONArray("tiles").getString(0);
            } catch (Exception e) {
                progress(0, list.length, list.length, 0, "error");
                return;
            }
            for (String t : list) {
                p.execute(() -> {
                    if (gen != generation) return;
                    String[] zxy = t.split("/");
                    File f = new File(mapDir, "planet/" + t + ".pbf");
                    try {
                        if (force || !f.isFile())
                            bytes.addAndGet(download(template.replace("{z}", zxy[0]).replace("{x}", zxy[1]).replace("{y}", zxy[2]), f, 15000).length);
                    } catch (Exception e) {
                        failed.incrementAndGet();
                    }
                    int d = done.incrementAndGet();
                    long now = System.currentTimeMillis(), last = lastReport.get();
                    boolean end = d == list.length;
                    if (gen == generation && (end || now - last > 400 && lastReport.compareAndSet(last, now)))
                        progress(d, list.length, failed.get(), bytes.get(), end ? "done" : "running");
                });
            }
            if (list.length == 0) progress(0, 0, 0, 0, "done");
        });
    }

    synchronized void cancel() {
        generation++;
        if (pool != null) pool.shutdownNow();
        pool = null;
    }

    private void progress(int done, int total, int failed, long bytes, String state) {
        js.call("window.onOfflineProgress&&window.onOfflineProgress({done:" + done + ",total:" + total + ",failed:" + failed
                + ",bytes:" + bytes + ",state:'" + state + "'})");
    }

    private static long[] usage(File f) {
        long[] r = {0, 0};
        File[] kids = f.listFiles();
        if (kids == null) return r;
        for (File k : kids) {
            if (k.isDirectory()) { long[] s = usage(k); r[0] += s[0]; r[1] += s[1]; }
            else { r[0] += k.length(); r[1]++; }
        }
        return r;
    }

    void reportUsage() {
        new Thread(() -> {
            long[] u = usage(new File(mapDir, "planet"));
            js.call("window.onOfflineUsage&&window.onOfflineUsage({bytes:" + u[0] + ",tiles:" + u[1] + "})");
        }).start();
    }

    void clearTiles() {
        cancel();
        new Thread(() -> { delete(new File(mapDir, "planet")); reportUsage(); }).start();
    }

    private static void delete(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) delete(k);
        f.delete();
    }

    boolean unmetered() {
        ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
        return cm != null && cm.getActiveNetwork() != null && !cm.isActiveNetworkMetered();
    }

    // ---------- road data pack ----------
    /** The downloaded pack when there is one, otherwise the copy shipped in the APK. */
    InputStream openData(String name) throws IOException {
        File f = new File(dataDir, name);
        if (f.isFile() && new File(dataDir, DATA_VERSION_FILE).isFile()) return new FileInputStream(f);
        return ctx.getAssets().open("www/data/" + name);
    }

    private String localVersion() {
        try (InputStream in = openData(DATA_VERSION_FILE)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            copy(in, out);
            return new JSONObject(out.toString("UTF-8")).optString("version", "");
        } catch (Exception e) {
            return "";
        }
    }

    void updateData() {
        new Thread(() -> {
            String state = "current", version = localVersion();
            try {
                byte[] meta = download(DATA_BASE + DATA_VERSION_FILE, null, 5000);
                JSONObject m = new JSONObject(new String(meta, StandardCharsets.UTF_8));
                String remote = m.getString("version");
                // An APK newer than the downloaded pack wins: drop the stale download.
                String bundled = "";
                try (InputStream in = ctx.getAssets().open("www/data/" + DATA_VERSION_FILE)) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    copy(in, out);
                    bundled = new JSONObject(out.toString("UTF-8")).optString("version", "");
                }
                if (bundled.compareTo(version) > 0) { delete(dataDir); version = bundled; state = "updated"; }
                if (remote.compareTo(version) > 0) {
                    js.call("window.onDataUpdate&&window.onDataUpdate({state:'downloading'})");
                    byte[] data = download(DATA_BASE + DATA_FILE, null, 20000);
                    StringBuilder hex = new StringBuilder();
                    for (byte b : MessageDigest.getInstance("SHA-256").digest(data)) hex.append(String.format("%02x", b));
                    if (!hex.toString().equals(m.getString("sha256"))) throw new IOException("checksum mismatch");
                    // The version file marks the pack as complete, so it goes last.
                    new File(dataDir, DATA_VERSION_FILE).delete();
                    write(new File(dataDir, DATA_FILE), data);
                    write(new File(dataDir, DATA_VERSION_FILE), meta);
                    version = remote;
                    state = "updated";
                }
            } catch (Exception e) {
                state = "error";
            }
            js.call("window.onDataUpdate&&window.onDataUpdate({state:'" + state + "',version:" + JSONObject.quote(version) + "})");
        }).start();
    }
}
