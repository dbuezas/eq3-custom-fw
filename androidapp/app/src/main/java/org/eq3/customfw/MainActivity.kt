package org.eq3.customfw

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.widget.Toast
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat

/**
 * The whole app: a WebView showing the bundled web app, plus [NativeBridge] for what a WebView lacks
 * ([Bluetooth] and [Files]).
 *
 * The activity is never re-created for a rotation, a theme change or a resize (`configChanges` in
 * the manifest), because re-creating it would close every Bluetooth link — a firmware update in
 * progress included.
 */
class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var bluetooth: Bluetooth
    private lateinit var files: Files
    private val permissionWaiters = mutableListOf<(Result<Unit>) -> Unit>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val assets = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this)
        val bridge = NativeBridge(webView) { method, params, reply ->
            val (area, name) = method.split('.', limit = 2).let { it[0] to it.getOrElse(1) { "" } }
            when (area) {
                "bluetooth" -> bluetooth.handle(name, params, reply)
                "files" -> files.handle(name, params, reply)
                else -> reply(Result.failure(IllegalArgumentException("Unknown request '$method'.")))
            }
        }
        bluetooth = Bluetooth(applicationContext, bridge::emit, ::requestBluetoothPermissions)
        files = Files(this)

        webView.apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            addJavascriptInterface(bridge, BRIDGE_NAME)
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                    if (BuildConfig.DEBUG && message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        Log.e(TAG, "${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                    }
                    return true
                }
            }
            webViewClient = object : WebViewClientCompat() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    assets.shouldInterceptRequest(request.url)

                // Any other web link leaves for the system browser, so the bridge is never exposed to it.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (request.url.host == ASSET_HOST) return false
                    if (request.url.scheme == "https" || request.url.scheme == "http") openExternally(request.url)
                    return true
                }
            }
        }
        setContentView(webView)
        webView.loadUrl("https://$ASSET_HOST/index.html")
    }

    override fun onStart() {
        super.onStart()
        bluetooth.setForeground(true)
    }

    override fun onStop() {
        bluetooth.setForeground(false)
        super.onStop()
    }

    /** The web app re-arms its advert watches on `focus`, which a WebView never fires on its own. */
    override fun onResume() {
        super.onResume()
        webView.evaluateJavascript("window.dispatchEvent(new Event('focus'));", null)
    }

    override fun onDestroy() {
        bluetooth.close()
        webView.destroy()
        super.onDestroy()
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (!files.onActivityResult(requestCode, resultCode, data)) super.onActivityResult(requestCode, resultCode, data)
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "No app can open this link.", Toast.LENGTH_SHORT).show()
        }
    }

    // ---- the Bluetooth permission ---------------------------------------------------------------

    private fun requestBluetoothPermissions(done: (Result<Unit>) -> Unit) {
        val missing = bluetoothPermissions().filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) return done(Result.success(Unit))
        permissionWaiters += done
        if (permissionWaiters.size == 1) {
            @Suppress("DEPRECATION")
            requestPermissions(missing.toTypedArray(), PERMISSION_REQUEST)
        }
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode != PERMISSION_REQUEST) return
        val granted = bluetoothPermissions().all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
        val result = if (granted) Result.success(Unit)
        else Result.failure(SecurityException("The app needs the Nearby devices permission. Allow it in Android's app settings."))
        val waiters = permissionWaiters.toList()
        permissionWaiters.clear()
        waiters.forEach { it(result) }
    }

    private fun bluetoothPermissions() =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            listOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }

    private companion object {
        const val PERMISSION_REQUEST = 42
        const val ASSET_HOST = "appassets.androidplatform.net"
        const val BRIDGE_NAME = "ThermostatNative"
        const val TAG = "ThermostatWebView"
    }
}
