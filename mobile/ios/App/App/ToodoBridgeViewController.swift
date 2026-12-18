import UIKit
import Capacitor

class ToodoBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(SecureStoragePlugin())
        bridge?.registerPluginInstance(BarcodeScannerPlugin())
        bridge?.registerPluginInstance(PushKeyPlugin())
        bridge?.registerPluginInstance(FilesPlugin())
    }
}
