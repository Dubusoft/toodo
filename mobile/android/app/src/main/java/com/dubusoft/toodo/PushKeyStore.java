package com.dubusoft.toodo;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.google.crypto.tink.subtle.X25519;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Keeps the device's X25519 envelope secret, encrypted as base64(iv || ciphertext) under an AES-GCM key in the
 * Android Keystore. The Keystore key never leaves the device, so a copy of the preferences file restored elsewhere
 * cannot be read; the backup rules keep the file out of backups anyway.
 */
public final class PushKeyStore {

    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "toodo-push-key";
    private static final String PREFS_NAME = "toodo_push_key";
    private static final String PREF_SECRET = "secret";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int IV_LENGTH = 12;
    private static final int TAG_BITS = 128;
    private static final int SECRET_BYTES = 32;

    private PushKeyStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    /** The stored secret, or null when there is none or it cannot be decrypted with this device's Keystore key. */
    public static synchronized byte[] load(Context context) {
        String stored = prefs(context).getString(PREF_SECRET, null);
        if (stored == null) return null;
        try {
            // The messaging service only reads: without the Keystore key no secret this device made can exist.
            SecretKey key = existingKey();
            if (key == null) return null;
            byte[] data = Base64.decode(stored, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, data, 0, IV_LENGTH));
            byte[] secret = cipher.doFinal(data, IV_LENGTH, data.length - IV_LENGTH);
            return secret.length == SECRET_BYTES ? secret : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** The stored secret, creating and storing a new one when there is none or the stored one cannot be read. */
    public static synchronized byte[] loadOrCreate(Context context) throws Exception {
        byte[] secret = load(context);
        if (secret != null) return secret;
        secret = X25519.generatePrivateKey();
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, createdKey());
        byte[] iv = cipher.getIV();
        byte[] sealed = cipher.doFinal(secret);
        byte[] out = ByteBuffer.allocate(iv.length + sealed.length).put(iv).put(sealed).array();
        // commit, not apply: the public key goes to the server right after, so the secret must be on disk first.
        if (!prefs(context).edit().putString(PREF_SECRET, Base64.encodeToString(out, Base64.NO_WRAP)).commit()) {
            throw new java.io.IOException("Could not save the push key");
        }
        return secret;
    }

    private static SecretKey existingKey() throws GeneralSecurityException, java.io.IOException {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null);
        if (!keyStore.containsAlias(KEY_ALIAS)) return null;
        return ((KeyStore.SecretKeyEntry) keyStore.getEntry(KEY_ALIAS, null)).getSecretKey();
    }

    /** Returns the Keystore key, creating a 256-bit AES-GCM key on first use. */
    private static SecretKey createdKey() throws GeneralSecurityException, java.io.IOException {
        SecretKey existing = existingKey();
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(
            new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return generator.generateKey();
    }
}
