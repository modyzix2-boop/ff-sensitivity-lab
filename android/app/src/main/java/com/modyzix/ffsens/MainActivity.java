package com.modyzix.ffsens;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Display;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends Activity {
    static final String URL = "https://ff-sensitivity-lab.onrender.com/";
    WebView wv;

    class Bridge {
        @JavascriptInterface
        public String info() {
            try {
                JSONObject o = new JSONObject();
                o.put("manufacturer", Build.MANUFACTURER);
                o.put("brand", Build.BRAND);
                o.put("model", Build.MODEL);
                o.put("device", Build.DEVICE);
                o.put("product", Build.PRODUCT);
                o.put("hardware", Build.HARDWARE);
                o.put("board", Build.BOARD);
                if (Build.VERSION.SDK_INT >= 31) { o.put("soc_manufacturer", Build.SOC_MANUFACTURER); o.put("soc_model", Build.SOC_MODEL); }
                try { o.put("device_name", Settings.Global.getString(getContentResolver(), "device_name")); } catch (Exception e) {}
                o.put("android", Build.VERSION.RELEASE);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("abi", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "");
                o.put("cores", Runtime.getRuntime().availableProcessors());
                ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
                ((ActivityManager) getSystemService(Context.ACTIVITY_SERVICE)).getMemoryInfo(mi);
                o.put("ram_bytes", mi.totalMem);
                DisplayMetrics dm = new DisplayMetrics();
                Display d = getWindowManager().getDefaultDisplay();
                d.getRealMetrics(dm);
                o.put("width_px", dm.widthPixels);
                o.put("height_px", dm.heightPixels);
                o.put("density_dpi", dm.densityDpi);
                o.put("xdpi", dm.xdpi);
                o.put("ydpi", dm.ydpi);
                o.put("density", dm.density);
                o.put("refresh_hz", d.getRefreshRate());
                JSONArray modes = new JSONArray();
                for (Display.Mode m : d.getSupportedModes()) modes.put(m.getPhysicalWidth() + "x" + m.getPhysicalHeight() + "@" + Math.round(m.getRefreshRate()));
                o.put("modes", modes);
                float wdp = Math.min(dm.widthPixels, dm.heightPixels) / dm.density;
                o.put("smallest_width_dp", Math.round(wdp));
                return o.toString();
            } catch (Exception e) { return "{\"error\":\"" + e.getMessage() + "\"}"; }
        }
    }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        wv = new WebView(this);
        wv.setBackgroundColor(Color.parseColor("#0b0f17"));
        setContentView(wv);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        wv.addJavascriptInterface(new Bridge(), "FFNative");
        wv.setWebViewClient(new WebViewClient());
        wv.loadUrl(URL);
    }

    @Override
    public void onBackPressed() { if (wv.canGoBack()) wv.goBack(); else super.onBackPressed(); }
}
