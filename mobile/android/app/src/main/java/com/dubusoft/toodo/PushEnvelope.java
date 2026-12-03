package com.dubusoft.toodo;

import com.google.crypto.tink.subtle.Base64;
import com.google.crypto.tink.subtle.Hkdf;
import com.google.crypto.tink.subtle.X25519;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Opens the "toodo-push/1" envelope a Toodo server seals a notification in (src/lib/push-gateway/envelope.ts):
 * envelope = ephemeralPublic (32) || ciphertext || tag (16); shared = X25519(deviceSecret, ephemeralPublic);
 * key (32) || iv (12) = HKDF-SHA256(shared, salt = ephemeralPublic || devicePublic, info = "toodo-push/1 envelope");
 * AES-256-GCM with no additional data. X25519 and HKDF come from Tink because the platform has no XDH before API 31.
 */
public final class PushEnvelope {

    private static final int KEY_BYTES = 32;
    private static final int TAG_BYTES = 16;
    private static final int AES_KEY_BYTES = 32;
    private static final int IV_BYTES = 12;
    private static final byte[] INFO = "toodo-push/1 envelope".getBytes(StandardCharsets.UTF_8);
    private static final int BASE64URL = Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP;

    private PushEnvelope() {}

    /** The plaintext of the envelope, or null when it was not sealed to this key, is cut short, or any byte changed. */
    public static byte[] open(byte[] deviceSecret, byte[] envelope) {
        if (deviceSecret == null || deviceSecret.length != KEY_BYTES) return null;
        if (envelope == null || envelope.length < KEY_BYTES + TAG_BYTES) return null;
        try {
            byte[] ephemeralPublic = Arrays.copyOfRange(envelope, 0, KEY_BYTES);
            byte[] shared = X25519.computeSharedSecret(deviceSecret, ephemeralPublic);
            // A low-order ephemeral key yields an all-zero secret that anyone could derive; the format refuses it.
            if (isAllZero(shared)) return null;
            byte[] devicePublic = X25519.publicFromPrivate(deviceSecret);
            byte[] salt = ByteBuffer.allocate(KEY_BYTES * 2).put(ephemeralPublic).put(devicePublic).array();
            byte[] keyAndIv = Hkdf.computeHkdf("HMACSHA256", shared, salt, INFO, AES_KEY_BYTES + IV_BYTES);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                Cipher.DECRYPT_MODE,
                new SecretKeySpec(keyAndIv, 0, AES_KEY_BYTES, "AES"),
                new GCMParameterSpec(TAG_BYTES * 8, keyAndIv, AES_KEY_BYTES, IV_BYTES)
            );
            return cipher.doFinal(envelope, KEY_BYTES, envelope.length - KEY_BYTES);
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            return null;
        }
    }

    /** Unpadded base64url, the encoding of push keys and envelopes on the wire. */
    public static String base64urlEncode(byte[] bytes) {
        return Base64.encodeToString(bytes, BASE64URL);
    }

    /** Decodes base64url with or without padding; null when the text is not base64url. */
    public static byte[] base64urlDecode(String text) {
        try {
            return Base64.decode(text, Base64.URL_SAFE);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static boolean isAllZero(byte[] bytes) {
        int acc = 0;
        for (byte b : bytes) acc |= b;
        return acc == 0;
    }
}
