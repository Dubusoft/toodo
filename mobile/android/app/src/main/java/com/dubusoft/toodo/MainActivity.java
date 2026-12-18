package com.dubusoft.toodo;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins must be registered before the bridge starts in super.onCreate.
        registerPlugin(SecureStoragePlugin.class);
        registerPlugin(BarcodeScannerPlugin.class);
        registerPlugin(PushKeyPlugin.class);
        registerPlugin(FilesPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
