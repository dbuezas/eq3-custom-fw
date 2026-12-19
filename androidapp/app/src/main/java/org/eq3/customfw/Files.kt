package org.eq3.customfw

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.io.IOException

/**
 * The web app's file download and file input, as Android's document picker
 * (`webapp/src/device/androidFiles.ts` is the other half). Main thread only; the file itself is read
 * or written on a worker thread, and the answer comes back to the main thread.
 */
class Files(private val activity: Activity) {
    private val main = Handler(Looper.getMainLooper())
    private var pending: Pair<Reply, String?>? = null // the reply, and the text to save (null: open)

    fun handle(method: String, p: JSONObject, reply: Reply) {
        if (pending != null) return reply(Result.failure(IllegalStateException("A file picker is already open.")))
        val intent = when (method) {
            // Any type: many providers label a .json backup as text or as plain bytes. The web app checks what it reads.
            "open" -> Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
            "save" -> Intent(Intent.ACTION_CREATE_DOCUMENT).setType(p.getString("type"))
                .putExtra(Intent.EXTRA_TITLE, p.getString("name"))
            else -> return reply(Result.failure(IllegalArgumentException("Unknown file request '$method'.")))
        }.addCategory(Intent.CATEGORY_OPENABLE)
        pending = reply to (if (method == "save") p.getString("text") else null)
        try {
            @Suppress("DEPRECATION")
            activity.startActivityForResult(intent, REQUEST)
        } catch (error: Exception) {
            pending = null
            reply(Result.failure(error))
        }
    }

    /** True when the result was ours. A cancelled picker answers null. */
    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != REQUEST) return false
        val (reply, text) = pending ?: return true
        pending = null
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) {
            reply(Result.success(null))
            return true
        }
        Thread {
            val result = runCatching { if (text == null) read(uri) else write(uri, text).let { true } }
            main.post { reply(result) }
        }.start()
        return true
    }

    /** Reads at most [MAX_BYTES]: a backup is a few kilobytes, so anything bigger is the wrong file. */
    private fun read(uri: Uri): String {
        val bytes = (activity.contentResolver.openInputStream(uri) ?: throw IOException("Android could not open the file."))
            .use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    out.write(buffer, 0, n)
                    if (out.size() > MAX_BYTES) throw IOException("The file is too large.")
                }
                out.toByteArray()
            }
        return bytes.toString(Charsets.UTF_8)
    }

    private fun write(uri: Uri, text: String) {
        (activity.contentResolver.openOutputStream(uri, "wt") ?: throw IOException("Android could not create the file."))
            .use { it.write(text.toByteArray(Charsets.UTF_8)) }
    }

    private companion object {
        const val REQUEST = 43
        const val MAX_BYTES = 5 * 1024 * 1024
    }
}
