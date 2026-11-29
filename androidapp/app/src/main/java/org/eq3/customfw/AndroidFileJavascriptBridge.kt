package org.eq3.customfw

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException

class AndroidFileJavascriptBridge(
    private val activity: Activity,
    private val webView: WebView,
) {
    private data class PendingRequest(
        val id: String,
        val method: String,
        val contents: String? = null,
    )

    private var pendingRequest: PendingRequest? = null

    @JavascriptInterface
    fun postMessage(raw: String) {
        val request = try {
            JSONObject(raw)
        } catch (error: JSONException) {
            Log.e(TAG, "Ignoring malformed file bridge request.", error)
            return
        }

        val id = request.optString("id")
        if (id.isBlank()) {
            Log.e(TAG, "Ignoring file bridge request without an id.")
            return
        }

        val method = request.optString("method")
        val params = request.optJSONObject("params")
        val contents = if (method == "saveExport") params?.opt("contents") as? String else null
        if (method !in setOf("openImport", "saveExport") ||
            (method == "saveExport" && (params == null || contents.isNullOrEmpty()))
        ) {
            respondFailure(id, "Invalid Android file request.")
            return
        }

        activity.runOnUiThread {
            if (pendingRequest != null) {
                respondFailure(id, "Another Android file request is already in progress.")
                return@runOnUiThread
            }

            pendingRequest = PendingRequest(id, method, contents)
            val intent = if (method == "openImport") importIntent() else exportIntent()
            try {
                @Suppress("DEPRECATION")
                activity.startActivityForResult(intent, FILE_REQUEST_CODE)
            } catch (error: ActivityNotFoundException) {
                pendingRequest = null
                respondFailure(id, "No Android file picker is available.")
            } catch (error: SecurityException) {
                pendingRequest = null
                respondFailure(id, error.message ?: "Android could not open the file picker.")
            } catch (error: IllegalStateException) {
                pendingRequest = null
                respondFailure(id, error.message ?: "Android could not open the file picker.")
            }
        }
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != FILE_REQUEST_CODE) return false
        val request = pendingRequest ?: return true
        pendingRequest = null

        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) {
            respondSuccess(request.id, null)
            return true
        }

        Thread({
            try {
                when (request.method) {
                    "openImport" -> respondSuccess(request.id, readFile(uri))
                    "saveExport" -> {
                        writeFile(uri, request.contents ?: throw IOException("Export data is missing."))
                        respondSuccess(request.id, true)
                    }
                    else -> respondFailure(request.id, "Unknown Android file operation.")
                }
            } catch (error: IOException) {
                respondFailure(request.id, error.message ?: "Android could not read or write the file.")
            } catch (error: SecurityException) {
                respondFailure(request.id, error.message ?: "Android could not access the selected file.")
            } catch (error: IllegalArgumentException) {
                respondFailure(request.id, error.message ?: "The selected file is invalid.")
            }
        }, "AndroidFileIO").start()
        return true
    }

    private fun importIntent() = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = JSON_MIME_TYPE
    }

    private fun exportIntent() = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = JSON_MIME_TYPE
        putExtra(Intent.EXTRA_TITLE, EXPORT_FILE_NAME)
    }

    private fun readFile(uri: Uri): String {
        val input = activity.contentResolver.openInputStream(uri)
            ?: throw IOException("Android could not open the selected file.")
        return input.use { stream ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(BUFFER_SIZE)
            var total = 0
            while (true) {
                val count = stream.read(buffer)
                if (count < 0) break
                total += count
                if (total > MAX_FILE_BYTES) throw IOException("The selected file is too large.")
                output.write(buffer, 0, count)
            }
            output.toString(Charsets.UTF_8.name())
        }
    }

    private fun writeFile(uri: Uri, contents: String) {
        val bytes = contents.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_FILE_BYTES) throw IOException("The export file is too large.")
        val output = activity.contentResolver.openOutputStream(uri, "wt")
            ?: throw IOException("Android could not create the selected file.")
        output.use { it.write(bytes) }
    }

    private fun respondSuccess(id: String, result: Any?) {
        send(
            JSONObject()
                .put("type", "response")
                .put("id", id)
                .put("ok", true)
                .put("result", result ?: JSONObject.NULL),
        )
    }

    private fun respondFailure(id: String, message: String) {
        send(
            JSONObject()
                .put("type", "response")
                .put("id", id)
                .put("ok", false)
                .put("error", JSONObject().put("message", message)),
        )
    }

    private fun send(message: JSONObject) {
        val encoded = JSONObject.quote(message.toString())
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('thermostat-file-message'," +
                    "{detail:JSON.parse($encoded)}));",
                null,
            )
        }
    }

    private companion object {
        const val TAG = "ThermostatFiles"
        const val FILE_REQUEST_CODE = 43
        const val JSON_MIME_TYPE = "application/json"
        const val EXPORT_FILE_NAME = "thermostats.json"
        const val MAX_FILE_BYTES = 5 * 1024 * 1024
        const val BUFFER_SIZE = 8 * 1024
    }
}
