# Capacitor's own consumer rules keep its plugins (including the app's), and proguard-android-optimize.txt keeps the
# WebView's @JavascriptInterface bridges.

# @capgo/capacitor-updater looks these up by name to stamp each page load for its notifyAppReady guard. Its consumer
# rules keep WebViewFeature's members but not its name, and declare addDocumentStartJavaScript as returning void, so
# neither matches and R8 renames the class and removes the method.
-keep class androidx.webkit.WebViewFeature {
    public static final java.lang.String DOCUMENT_START_SCRIPT;
    public static boolean isFeatureSupported(java.lang.String);
}
-keep class androidx.webkit.WebViewCompat {
    public static *** addDocumentStartJavaScript(android.webkit.WebView, java.lang.String, java.util.Set);
}

# Keep file names and line numbers in stack traces; the mapping file deobfuscates the rest.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
