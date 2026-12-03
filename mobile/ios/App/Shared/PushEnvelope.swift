import CryptoKit
import Foundation
import Security

// The sealed envelope a Toodo server sends this device through the push gateway, in the fixed `toodo-push/1` format of
// src/lib/push-gateway/envelope.ts:
//
//   envelope = ephemeralPublic (32 bytes) || ciphertext || tag (16 bytes)
//   shared = X25519(deviceSecret, ephemeralPublic)
//   key (32) || iv (12) = HKDF-SHA256(ikm = shared, salt = ephemeralPublic || devicePublic,
//                                     info = "toodo-push/1 envelope", length = 44)
//   plaintext = AES-256-GCM-open(key, iv, ciphertext, tag), no additional data
//
// Compiled into the app, which creates the device key and hands its public half to the web app (PushKeyPlugin), and the
// notification service extension, which opens envelopes with it. The opener depends on CryptoKit only.
enum PushEnvelope {
    static let keyBytes = 32
    static let tagBytes = 16
    static let info = Data("toodo-push/1 envelope".utf8)

    /// The plaintext of `envelope`, or nil when it is cut short, was not sealed to `privateKey`, or any byte changed.
    static func open(envelope: Data, privateKey: Curve25519.KeyAgreement.PrivateKey) -> Data? {
        guard envelope.count >= keyBytes + tagBytes else { return nil }
        let bytes = Data(envelope)
        let ephemeralPublic = bytes.prefix(keyBytes)
        do {
            let ephemeral = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: ephemeralPublic)
            let shared = try privateKey.sharedSecretFromKeyAgreement(with: ephemeral)
            let ikm = shared.withUnsafeBytes { Data($0) }
            // A low-order ephemeral key gives an all-zero secret, as the sender refuses too.
            guard ikm.contains(where: { $0 != 0 }) else { return nil }
            let material = HKDF<SHA256>.deriveKey(
                inputKeyMaterial: SymmetricKey(data: ikm),
                salt: ephemeralPublic + privateKey.publicKey.rawRepresentation,
                info: info,
                outputByteCount: 44
            ).withUnsafeBytes { Data($0) }
            let sealed = bytes.dropFirst(keyBytes)
            let box = try AES.GCM.SealedBox(
                nonce: AES.GCM.Nonce(data: material.suffix(12)),
                ciphertext: sealed.dropLast(tagBytes),
                tag: sealed.suffix(tagBytes)
            )
            return try AES.GCM.open(box, using: SymmetricKey(data: material.prefix(32)))
        } catch {
            return nil
        }
    }

    /// Base64url without padding, as the web app and the push payload carry keys and envelopes.
    static func base64urlEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func base64urlDecode(_ text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}

/// The device's X25519 envelope key, kept in the keychain group the app shares with its notification service extension.
/// It is readable after the first unlock, since the extension opens pushes while the device is locked, and never
/// leaves this device or native code.
enum PushKeyStore {
    static let service = "com.dubusoft.toodo.push"
    static let account = "envelope-key"

    struct KeychainError: Error, CustomStringConvertible {
        let status: OSStatus
        var description: String { "keychain status \(status)" }
    }

    /// The shared group, "TEAMID.com.dubusoft.toodo.shared", from the target's Info.plist.
    private static var accessGroup: String? {
        Bundle.main.object(forInfoDictionaryKey: "ToodoKeychainGroup") as? String
    }

    private static func query() -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let group = accessGroup {
            query[kSecAttrAccessGroup as String] = group
        }
        return query
    }

    static func load() -> Curve25519.KeyAgreement.PrivateKey? {
        var lookup = query()
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(lookup as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: data)
    }

    /// The stored key, created on first use. Only the app calls this; the extension only loads.
    static func loadOrCreate() throws -> Curve25519.KeyAgreement.PrivateKey {
        if let key = load() {
            return key
        }
        let key = Curve25519.KeyAgreement.PrivateKey()
        var item = query()
        item[kSecValueData as String] = key.rawRepresentation
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecDuplicateItem, let stored = load() {
            return stored
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return key
    }
}
