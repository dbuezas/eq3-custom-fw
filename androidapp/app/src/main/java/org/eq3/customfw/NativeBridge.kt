package org.eq3.customfw

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONException
import org.json.JSONObject

/** One request from the web app: answer it once, with a JSON-able value or an error message. */
typealias Reply = (Result<Any?>) -> Unit

/**
 * THE ONE CHANNEL BETWEEN THE WEB APP AND ANDROID, in both directions (its JS half is
 * `webapp/src/device/nativeBridge.ts`).
 *
 * The web app posts `{id, method, params}`; the request is handed to [dispatch] ON THE MAIN THREAD,
 * and its reply goes back as `{type: "response", id, ok, result | error}`. Android-initiated news goes
 * back as `{type: "event", event, data}`. Both arrive in the page as one `thermostat-native-message`
 * window event.
 *
 * EVERYTHING NATIVE RUNS ON THE MAIN THREAD. `@JavascriptInterface` methods are called on a binder
 * thread, so this posts each request to the main looper before anything sees it; `Bluetooth` does
 * the same with its GATT callbacks. One thread means no locks, and nothing can interleave halfway
 * through a state change.
 */
class NativeBridge(
    private val webView: WebView,
    private val dispatch: (method: String, params: JSONObject, reply: Reply) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun postMessage(raw: String) {
        val request = try {
            JSONObject(raw)
        } catch (error: JSONException) {
            Log.e(TAG, "Ignoring a malformed request.", error)
            return
        }
        val id = request.optString("id")
        val method = request.optString("method")
        val params = request.optJSONObject("params") ?: JSONObject()
        main.post {
            var answered = false
            val reply: Reply = { result ->
                if (!answered) {
                    answered = true
                    send(
                        result.fold(
                            { JSONObject().put("type", "response").put("id", id).put("ok", true).put("result", it ?: JSONObject.NULL) },
                            {
                                JSONObject().put("type", "response").put("id", id).put("ok", false)
                                    .put("error", JSONObject().put("message", it.message ?: "Android could not do that."))
                            },
                        ),
                    )
                }
            }
            try {
                dispatch(method, params, reply)
            } catch (error: Exception) {
                reply(Result.failure(error))
            }
        }
    }

    private var closed = false

    fun emit(event: String, data: JSONObject) =
        send(JSONObject().put("type", "event").put("event", event).put("data", data))

    /** Nothing more goes to the page: the WebView is about to be destroyed. */
    fun close() {
        closed = true
    }

    private fun send(message: JSONObject) {
        val encoded = JSONObject.quote(message.toString())
        main.post {
            if (closed) return@post
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('thermostat-native-message',{detail:JSON.parse($encoded)}));",
                null,
            )
        }
    }

    private companion object {
        const val TAG = "ThermostatBridge"
    }
}
