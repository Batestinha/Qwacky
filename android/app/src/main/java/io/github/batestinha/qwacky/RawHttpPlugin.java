package io.github.batestinha.qwacky;

import android.text.TextUtils;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Plain HTTPS client for the web layer: no CORS, and the request body is sent byte for byte
 * (Firefox Sync's Hawk signatures cover the exact body). Only the hosts Qwacky talks to are allowed.
 */
@CapacitorPlugin(name = "RawHttp")
public class RawHttpPlugin extends Plugin {
    private static final String[] ALLOWED_HOST_SUFFIXES = {"duckduckgo.com", "firefox.com", "mozilla.com"};

    private final ExecutorService executor = Executors.newFixedThreadPool(4);

    private static boolean allowedHost(String host) {
        String h = host.toLowerCase(Locale.ROOT);
        for (String suffix : ALLOWED_HOST_SUFFIXES) {
            if (h.equals(suffix) || h.endsWith("." + suffix)) return true;
        }
        return false;
    }

    private static String readAll(InputStream in) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        return out.toString(StandardCharsets.UTF_8.name());
    }

    @PluginMethod
    public void request(PluginCall call) {
        final String url = call.getString("url");
        final String method = call.getString("method", "GET").toUpperCase(Locale.ROOT);
        final JSObject headers = call.getObject("headers", new JSObject());
        final String body = call.getString("body");

        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL target = new URL(url);
                if (!"https".equals(target.getProtocol()) || !allowedHost(target.getHost())) {
                    call.reject("Blocked request to " + target.getHost());
                    return;
                }
                conn = (HttpURLConnection) target.openConnection();
                conn.setRequestMethod(method);
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(30000);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(true);
                Iterator<String> names = headers.keys();
                while (names.hasNext()) {
                    String name = names.next();
                    String value = headers.getString(name);
                    if (value != null) conn.setRequestProperty(name, value);
                }
                if (body != null && !"GET".equals(method) && !"HEAD".equals(method)) {
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(bytes);
                    }
                }

                int status = conn.getResponseCode();
                InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String text = "";
                if (stream != null) {
                    try (InputStream in = stream) {
                        text = readAll(in);
                    }
                }

                JSObject outHeaders = new JSObject();
                for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
                    if (entry.getKey() == null || entry.getValue() == null) continue;
                    outHeaders.put(entry.getKey().toLowerCase(Locale.ROOT), TextUtils.join("\n", entry.getValue()));
                }

                JSObject result = new JSObject();
                result.put("status", status);
                result.put("headers", outHeaders);
                result.put("body", text);
                call.resolve(result);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString(), e);
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }
}
