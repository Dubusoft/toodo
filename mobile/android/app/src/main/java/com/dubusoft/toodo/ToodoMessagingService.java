package com.dubusoft.toodo;

import android.Manifest;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;

/**
 * Posts the notification sealed in the "e" field of a Toodo data message. FCM shows nothing for a data-only message
 * by itself, and this service runs even when the app process was killed, so every push still shows a notification:
 * the opened one, or a generic one when the envelope cannot be opened (as iOS keeps its placeholder). The exception is
 * the clear signal, `{ "clear": true, "tag": ... }`, which takes the notification with that tag out of the tray and
 * shows nothing.
 */
public class ToodoMessagingService extends MessagingService {

    private static final String CHANNEL_ID = "toodo";
    private static final String CHANNEL_NAME = "Notifications";
    // Notifications are told apart by tag, so a later one with the same tag replaces the earlier one.
    private static final int NOTIFICATION_ID = 1;
    private static final String[] CARRIED_KEYS = { "taskId", "chat", "channelId", "threadId", "stickyNoteId", "tag" };

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        String sealed = remoteMessage.getData().get("e");
        if (sealed != null) {
            JSONObject message = opened(sealed);
            if (message != null && message.optBoolean("clear")) {
                // Returns before the plugin's listeners too: a clear is not a notification the web app received.
                clear(string(message, "tag"));
                return;
            }
            String messageId = remoteMessage.getMessageId();
            post(message, messageId == null ? UUID.randomUUID().toString() : messageId);
        }
        // Keeps the plugin's pushNotificationReceived listeners firing while the web app is alive.
        super.onMessageReceived(remoteMessage);
    }

    private JSONObject opened(String sealed) {
        byte[] envelope = PushEnvelope.base64urlDecode(sealed);
        byte[] secret = PushKeyStore.load(this);
        if (envelope == null || secret == null) return null;
        byte[] plaintext = PushEnvelope.open(secret, envelope);
        if (plaintext == null) return null;
        try {
            return new JSONObject(new String(plaintext, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return null;
        }
    }

    /** Cancelling needs no notification permission; a tag that is not in the tray is left alone. */
    private void clear(String tag) {
        if (tag != null) NotificationManagerCompat.from(this).cancel(tag, NOTIFICATION_ID);
    }

    private void post(JSONObject message, String messageId) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(this);
        if (!manager.areNotificationsEnabled()) return;
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return;
        }
        manager.createNotificationChannel(
            new NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_HIGH).setName(CHANNEL_NAME).build()
        );

        String title;
        String body;
        String tag = null;
        // The carried keys go on the notification too, so the web app finds a read chat's notifications in
        // getDeliveredNotifications() and takes them out of the tray.
        Bundle carried = new Bundle();
        Intent intent = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // The push plugin reports a tap only when the intent has this key.
        intent.putExtra("google.message_id", messageId);
        if (message != null) {
            // The same fallbacks as the iOS notification service and the web app's service worker.
            String sentTitle = string(message, "title");
            title = sentTitle == null || sentTitle.isEmpty() ? "Toodo" : sentTitle;
            String sentBody = string(message, "body");
            body = sentBody == null ? "Open Toodo to see what changed." : sentBody;
            tag = string(message, "tag");
            for (String key : CARRIED_KEYS) {
                String value = string(message, key);
                if (value == null) continue;
                intent.putExtra(key, value);
                carried.putString(key, value);
            }
        } else {
            title = "Toodo";
            body = "New notification";
        }
        // An untagged notification gets a tag of its own so it neither replaces nor is replaced by another.
        if (tag == null || tag.isEmpty()) tag = UUID.randomUUID().toString();

        // The request code differs per tag, or FLAG_UPDATE_CURRENT would rewrite the extras of earlier notifications.
        PendingIntent content = PendingIntent.getActivity(
            this,
            tag.hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
        NotificationCompat.Builder notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_toodo)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            // Channels carry the importance from API 26; the priority covers older versions.
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .addExtras(carried)
            .setContentIntent(content);
        manager.notify(tag, NOTIFICATION_ID, notification.build());
    }

    /** The field as a string, or null when it is absent or JSON null; numbers are carried as their text. */
    private static String string(JSONObject message, String key) {
        if (!message.has(key) || message.isNull(key)) return null;
        return message.optString(key, null);
    }
}
