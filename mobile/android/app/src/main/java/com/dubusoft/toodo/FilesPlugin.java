package com.dubusoft.toodo;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

/**
 * Opens a file the web app fetched, such as an attachment, in the app the person uses for its type, or offers to share
 * it when no installed app views that type. The web view downloads nothing by itself: it has no download listener,
 * and the app's files come over the relay rather than from a URL another app could load.
 */
@CapacitorPlugin(name = "ToodoFiles")
public class FilesPlugin extends Plugin {

    /** The directory under the app's cache the opened files are kept in, shared through the app's FileProvider. */
    private static final String DIR = "opened-files";

    /** Takes `{ name, type, data }` with `data` the file's bytes in base64, and resolves once the viewer was started. */
    @PluginMethod
    public void open(PluginCall call) {
        String name = call.getString("name");
        String type = call.getString("type");
        String data = call.getString("data");
        if (name == null || data == null) {
            call.reject("name and data are required");
            return;
        }
        if (type == null || type.isEmpty()) type = "application/octet-stream";
        File file;
        try {
            file = write(name, Base64.decode(data, Base64.DEFAULT));
        } catch (IOException | IllegalArgumentException e) {
            call.reject("Could not save the file", e);
            return;
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
        Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            getActivity().startActivity(view);
        } catch (ActivityNotFoundException e) {
            Intent send = new Intent(Intent.ACTION_SEND)
                .setType(type)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            send.setClipData(ClipData.newRawUri(file.getName(), uri));
            getActivity().startActivity(Intent.createChooser(send, file.getName()));
        }
        call.resolve();
    }

    /**
     * Writes the bytes under `name` in a fresh directory, after removing the files opened before: the person has left
     * their viewer to open this one.
     */
    private File write(String name, byte[] bytes) throws IOException {
        File dir = new File(getContext().getCacheDir(), DIR);
        clear(dir);
        if (!dir.mkdirs()) throw new IOException("Could not create " + dir);
        // The name comes from the server; only its last segment is used, so it stays inside the directory.
        String safe = name.replaceAll("[/\\\\]", "_");
        if (safe.isEmpty() || safe.equals(".") || safe.equals("..")) safe = "file";
        File file = new File(dir, safe);
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
        return file;
    }

    private static void clear(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) clear(child);
        file.delete();
    }
}
