package io.github.batestinha.qwacky;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Small encrypted key-value store for the Firefox Sync session (session token and sync key).
 * Values are AES-256-GCM encrypted with a non-exportable key in the Android Keystore.
 */
@CapacitorPlugin(name = "SecretStore")
public class SecretStorePlugin extends Plugin {
    private static final String KEY_ALIAS = "qwacky_secret_store";
    private static final String PREFS = "qwacky_secret_store";
    private static final int IV_LENGTH = 12;

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SecretKey key() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            return ((KeyStore.SecretKeyEntry) keyStore.getEntry(KEY_ALIAS, null)).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void deviceModel(PluginCall call) {
        JSObject result = new JSObject();
        result.put("model", android.os.Build.MODEL);
        call.resolve(result);
    }

    @PluginMethod
    public void get(PluginCall call) {
        String name = call.getString("key");
        JSObject result = new JSObject();
        String stored = name == null ? null : prefs().getString(name, null);
        if (stored == null) {
            result.put("value", null);
            call.resolve(result);
            return;
        }
        try {
            byte[] blob = Base64.decode(stored, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, blob, 0, IV_LENGTH));
            byte[] plain = cipher.doFinal(blob, IV_LENGTH, blob.length - IV_LENGTH);
            result.put("value", new String(plain, StandardCharsets.UTF_8));
        } catch (Exception e) {
            // Key lost (e.g. restored onto another device): the value is unreadable, drop it.
            prefs().edit().remove(name).commit();
            result.put("value", null);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void set(PluginCall call) {
        String name = call.getString("key");
        String value = call.getString("value");
        if (name == null || value == null) {
            call.reject("key and value are required");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = cipher.getIV();
            byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] blob = ByteBuffer.allocate(iv.length + encrypted.length).put(iv).put(encrypted).array();
            prefs().edit().putString(name, Base64.encodeToString(blob, Base64.NO_WRAP)).commit();
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not store secret: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String name = call.getString("key");
        if (name != null) prefs().edit().remove(name).commit();
        call.resolve();
    }
}
