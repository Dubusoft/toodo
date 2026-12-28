import UserNotifications

// Replaces the placeholder alert of a Toodo push with the notification sealed in its "e" envelope. A push it cannot
// open keeps the placeholder, so every push still shows a notification.
final class NotificationService: UNNotificationServiceExtension {
    private static let carriedKeys = ["taskId", "chat", "channelId", "threadId", "stickyNoteId", "tag"]

    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        bestAttempt = request.content
        deliver(Self.opened(request.content) ?? request.content)
    }

    override func serviceExtensionTimeWillExpire() {
        if let content = bestAttempt {
            deliver(content)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        contentHandler?(content)
        contentHandler = nil
    }

    private static func opened(_ content: UNNotificationContent) -> UNNotificationContent? {
        guard let sealed = content.userInfo["e"] as? String,
              let envelope = PushEnvelope.base64urlDecode(sealed),
              let key = PushKeyStore.load(),
              let plaintext = PushEnvelope.open(envelope: envelope, privateKey: key),
              let message = (try? JSONSerialization.jsonObject(with: plaintext)) as? [String: Any],
              let opened = content.mutableCopy() as? UNMutableNotificationContent
        else {
            return nil
        }
        // The same fallbacks as the web app's service worker (vite-pwa.ts).
        if let title = message["title"] as? String, !title.isEmpty {
            opened.title = title
        } else {
            opened.title = "Toodo"
        }
        opened.body = message["body"] as? String ?? "Open Toodo to see what changed."
        if let tag = message["tag"] as? String, !tag.isEmpty {
            opened.threadIdentifier = tag
        }
        var userInfo = opened.userInfo
        userInfo.removeValue(forKey: "e")
        for key in carriedKeys {
            if let value = message[key], !(value is NSNull) {
                userInfo[key] = value
            }
        }
        opened.userInfo = userInfo
        return opened
    }
}
