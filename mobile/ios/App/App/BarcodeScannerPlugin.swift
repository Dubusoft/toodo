import AVFoundation
import UIKit
import Capacitor

// ML Kit is not available through SwiftPM, so scanning uses AVFoundation's metadata output.
@objc(BarcodeScannerPlugin)
public class BarcodeScannerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BarcodeScannerPlugin"
    public let jsName = "BarcodeScanner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scan", returnType: CAPPluginReturnPromise)
    ]

    @objc func isSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": AVCaptureDevice.default(for: .video) != nil])
    }

    @objc override public func checkPermissions(_ call: CAPPluginCall) {
        call.resolve(["camera": Self.cameraPermissionState()])
    }

    @objc override public func requestPermissions(_ call: CAPPluginCall) {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined else {
            call.resolve(["camera": Self.cameraPermissionState()])
            return
        }
        AVCaptureDevice.requestAccess(for: .video) { _ in
            call.resolve(["camera": Self.cameraPermissionState()])
        }
    }

    @objc func scan(_ call: CAPPluginCall) {
        let formats = call.getArray("formats", String.self) ?? ["QR_CODE"]
        guard formats.contains("QR_CODE") else {
            call.reject("Only the QR_CODE format is supported")
            return
        }
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
            call.reject("Camera permission not granted")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.bridge?.viewController else {
                call.reject("No view controller to present the scanner")
                return
            }
            let scanner = BarcodeScannerViewController { result in
                switch result {
                case .scanned(let value):
                    call.resolve(["barcodes": [["rawValue": value]]])
                case .cancelled:
                    call.resolve(["barcodes": []])
                case .failed(let message):
                    call.reject(message)
                }
            }
            presenter.present(scanner, animated: true)
        }
    }

    private static func cameraPermissionState() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return "granted"
        case .notDetermined:
            return "prompt"
        default:
            return "denied"
        }
    }
}

final class BarcodeScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    enum Result {
        case scanned(String)
        case cancelled
        case failed(String)
    }

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.dubusoft.toodo.barcode-scanner")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var onFinish: ((Result) -> Void)?

    init(onFinish: @escaping (Result) -> Void) {
        self.onFinish = onFinish
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        guard configureSession() else {
            finish(.failed("Camera is not available"))
            return
        }

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        var config = UIButton.Configuration.filled()
        config.title = "Cancel"
        config.baseForegroundColor = .white
        config.baseBackgroundColor = UIColor.black.withAlphaComponent(0.55)
        config.cornerStyle = .capsule
        config.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 24, bottom: 10, trailing: 24)
        config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var attributes = attributes
            attributes.font = .preferredFont(forTextStyle: .headline)
            return attributes
        }
        let cancel = UIButton(configuration: config)
        cancel.accessibilityIdentifier = "barcode-scanner-cancel"
        cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        cancel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(cancel)
        NSLayoutConstraint.activate([
            cancel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            cancel.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -24),
            cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        sessionQueue.async { [session] in
            if !session.isRunning { session.startRunning() }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopSession()
    }

    private func configureSession() -> Bool {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            return false
        }
        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return false }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return false }
        output.metadataObjectTypes = [.qr]
        return true
    }

    private func stopSession() {
        sessionQueue.async { [session] in
            if session.isRunning { session.stopRunning() }
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput,
                        didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard let code = metadataObjects
            .compactMap({ $0 as? AVMetadataMachineReadableCodeObject })
            .first(where: { $0.type == .qr && $0.stringValue != nil }),
              let value = code.stringValue else {
            return
        }
        finish(.scanned(value))
    }

    @objc private func cancelTapped() {
        finish(.cancelled)
    }

    private func finish(_ result: Result) {
        guard let onFinish else { return }
        self.onFinish = nil
        stopSession()
        if presentingViewController != nil {
            dismiss(animated: true) { onFinish(result) }
        } else {
            // Configuration failed before presentation finished; dismiss once it has.
            DispatchQueue.main.async { [weak self] in
                if let self, self.presentingViewController != nil {
                    self.dismiss(animated: true) { onFinish(result) }
                } else {
                    onFinish(result)
                }
            }
        }
    }
}
