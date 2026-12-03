import Capacitor
import Foundation

// Gives the web app the public half of the device's envelope key, which it registers with the server so pushes can be
// sealed to this device. The secret stays in the shared keychain group for the notification service extension.
@objc(PushKeyPlugin)
public class PushKeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PushKeyPlugin"
    public let jsName = "ToodoPushKey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise)
    ]

    #if DEBUG
    private static let environment = "sandbox"
    #else
    private static let environment = "production"
    #endif

    @objc func get(_ call: CAPPluginCall) {
        do {
            let key = try PushKeyStore.loadOrCreate()
            call.resolve([
                "publicKey": PushEnvelope.base64urlEncode(key.publicKey.rawRepresentation),
                "environment": Self.environment
            ])
        } catch {
            call.reject("Could not read or create the push key: \(error)")
        }
    }
}
