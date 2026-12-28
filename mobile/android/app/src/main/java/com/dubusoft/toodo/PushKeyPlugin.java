package com.dubusoft.toodo;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.crypto.tink.subtle.X25519;

/**
 * Gives the web app the public half of the device's envelope key, which it registers with the server so pushes can
 * be sealed to this device. Unlike iOS there is no environment: the server refuses one for FCM registrations.
 */
@CapacitorPlugin(name = "ToodoPushKey")
public class PushKeyPlugin extends Plugin {

    /**
     * Resolves `{ publicKey, clears }`: unpadded base64url of the 32-byte X25519 public key, creating the key on first
     * call, and true for `clears`. The server sends the silent clear signal only to apps that say so, so older apps,
     * which would show it as a notification, never get it.
     */
    @PluginMethod
    public void get(PluginCall call) {
        try {
            byte[] secret = PushKeyStore.loadOrCreate(getContext());
            JSObject result = new JSObject();
            result.put("publicKey", PushEnvelope.base64urlEncode(X25519.publicFromPrivate(secret)));
            result.put("clears", true);
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Could not read or create the push key: " + e.getMessage(), e);
        }
    }
}
