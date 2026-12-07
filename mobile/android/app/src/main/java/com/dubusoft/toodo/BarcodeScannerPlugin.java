package com.dubusoft.toodo;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;
import org.json.JSONException;

/**
 * Scans a QR code with Google Play services' code scanner, the contract of the iOS plugin of the same name:
 * `isSupported`, `checkPermissions`/`requestPermissions` (`camera`), and `scan({ formats: ["QR_CODE"] })` resolving
 * `{ barcodes: [{ rawValue }] }`, empty when the person cancels. Play services shows the camera itself, so the app
 * needs no camera permission.
 */
@CapacitorPlugin(name = "BarcodeScanner")
public class BarcodeScannerPlugin extends Plugin {

    private boolean playServicesAvailable() {
        return GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(getContext()) == ConnectionResult.SUCCESS;
    }

    private JSObject cameraState() {
        JSObject state = new JSObject();
        state.put("camera", "granted");
        return state;
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", playServicesAvailable());
        call.resolve(result);
    }

    @Override
    @PluginMethod
    public void checkPermissions(PluginCall call) {
        call.resolve(cameraState());
    }

    @Override
    @PluginMethod
    public void requestPermissions(PluginCall call) {
        call.resolve(cameraState());
    }

    @PluginMethod
    public void scan(PluginCall call) {
        try {
            JSArray formats = call.getArray("formats", new JSArray());
            for (int i = 0; i < formats.length(); i++) {
                if (!"QR_CODE".equals(formats.getString(i))) {
                    call.reject("Only the QR_CODE format is supported");
                    return;
                }
            }
        } catch (JSONException e) {
            call.reject("formats must be a list of format names", e);
            return;
        }
        GmsBarcodeScannerOptions options = new GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build();
        GmsBarcodeScanning.getClient(getActivity(), options)
            .startScan()
            .addOnSuccessListener(barcode -> {
                JSObject found = new JSObject();
                found.put("rawValue", barcode.getRawValue());
                JSObject result = new JSObject();
                result.put("barcodes", new JSArray().put(found));
                call.resolve(result);
            })
            .addOnCanceledListener(() -> {
                JSObject result = new JSObject();
                result.put("barcodes", new JSArray());
                call.resolve(result);
            })
            .addOnFailureListener(e -> call.reject(e.getMessage() == null ? "The scanner failed" : e.getMessage(), e));
    }
}
