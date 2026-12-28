import UserNotifications

// Replaces the placeholder alert of a Toodo push with the notification sealed in its "e" envelope. A push it cannot
// open keeps the placeholder, so every push still shows a notification.
//
// The sealed message also names, in "settled", the tags of decisions that are over. Their delivered notifications are
// removed here: iOS runs this extension for every alert push, even after a force quit, while a silent clear signal
// would be deferred and would never wake a force-quit app.
final class NotificationService: UNNotificationServiceExtension {
    private static let carriedKeys = ["taskId", "chat", "channelId", "threadId", "stickyNoteId", "tag"]

    // Guards the two properties below, which the request, the notification center's callbacks, and the expiry reach
    // from different threads.
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        lock.withLock {
            self.contentHandler = contentHandler
            bestAttempt = request.content
        }
        guard let (opened, settled) = Self.opened(request.content) else {
            deliver()
            return
        }
        lock.withLock { bestAttempt = opened }
        if settled.isEmpty {
            deliver()
        } else {
            removeDelivered(tagged: settled) { self.deliver() }
        }
    }

    override func serviceExtensionTimeWillExpire() {
        deliver()
    }

    // Hands over the best content so far, once. The handler runs under the lock, so a caller that finds it taken
    // returns only after the content was handed over.
    private func deliver() {
        lock.withLock {
            if let content = bestAttempt {
                contentHandler?(content)
                contentHandler = nil
            }
        }
    }

    // Removal is asynchronous and the system may suspend the extension once the content is handed over, so `done` waits
    // for a second query of the delivered notifications to return.
    private func removeDelivered(tagged tags: [String], then done: @escaping () -> Void) {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let over = delivered.filter { notification in
                guard let tag = notification.request.content.userInfo["tag"] as? String else { return false }
                return tags.contains(tag)
            }
            if over.isEmpty {
                done()
                return
            }
            center.removeDeliveredNotifications(withIdentifiers: over.map(\.request.identifier))
            center.getDeliveredNotifications { _ in done() }
        }
    }

    private static func opened(_ content: UNNotificationContent) -> (UNNotificationContent, settled: [String])? {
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
        return (opened, settled: message["settled"] as? [String] ?? [])
    }
}
