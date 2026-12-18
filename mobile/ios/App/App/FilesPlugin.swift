import Foundation
import QuickLook
import Capacitor
import UniformTypeIdentifiers

/// Shows a file the web app fetched, such as an attachment, in Quick Look, whose share button saves or sends it. The
/// web view downloads nothing by itself, and the app's files come over the relay rather than from a URL to open.
@objc(FilesPlugin)
public class FilesPlugin: CAPPlugin, CAPBridgedPlugin, QLPreviewControllerDataSource {
    public let identifier = "FilesPlugin"
    public let jsName = "ToodoFiles"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise)
    ]

    /// The directory under the app's temporary directory the shown files are kept in.
    private static let directory = FileManager.default.temporaryDirectory.appendingPathComponent("opened-files", isDirectory: true)

    private var shown: URL?

    /// Takes `{ name, type, data }` with `data` the file's bytes in base64, and resolves once the preview is up.
    /// The type supplies an extension when the name has none, because Quick Look reads the format from the extension.
    @objc func open(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), let data = call.getString("data"),
              let bytes = Data(base64Encoded: data) else {
            call.reject("name and base64 data are required")
            return
        }
        let type = call.getString("type") ?? ""
        let url: URL
        do {
            url = try Self.write(bytes, named: name, type: type)
        } catch {
            call.reject("Could not save the file", nil, error)
            return
        }
        DispatchQueue.main.async {
            guard let presenter = self.bridge?.viewController else {
                call.reject("The app has no view to show the file in")
                return
            }
            self.shown = url
            let preview = QLPreviewController()
            preview.dataSource = self
            presenter.present(preview, animated: true)
            call.resolve()
        }
    }

    /// Writes the bytes under `name` in a fresh directory, adding a type-based extension when Quick Look needs one.
    private static func write(_ bytes: Data, named name: String, type: String) throws -> URL {
        let files = FileManager.default
        try? files.removeItem(at: directory)
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        // The name comes from the server; only its last segment is used, so it stays inside the directory.
        var safe = name.replacingOccurrences(of: "/", with: "_")
        if safe.isEmpty || safe == "." || safe == ".." { safe = "file" }
        let ext = (safe as NSString).pathExtension
        if (ext.isEmpty || UTType(filenameExtension: ext).map({ $0.isDynamic }) ?? true),
           let preferredExtension = UTType(mimeType: type)?.preferredFilenameExtension {
            safe += "." + preferredExtension
        }
        let url = directory.appendingPathComponent(safe)
        try bytes.write(to: url)
        return url
    }

    public func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        return shown == nil ? 0 : 1
    }

    public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        return (shown ?? Self.directory) as NSURL
    }
}
