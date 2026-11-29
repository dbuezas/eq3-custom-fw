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
import android.widget.Toast
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.eq3.customfw.bluetooth.AndroidBluetoothTransport
import org.eq3.customfw.bluetooth.BluetoothCallback
import org.eq3.customfw.bluetooth.BluetoothJavascriptBridge

class MainActivity : Activity() {
    private lateinit var bluetooth: AndroidBluetoothTransport
    private lateinit var webView: WebView
    private lateinit var fileBridge: AndroidFileJavascriptBridge
    private val permissionCallbacks = mutableListOf<BluetoothCallback<Unit>>()
    private var permissionRequestActive = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        bluetooth = AndroidBluetoothTransport(applicationContext, ::requestBluetoothPermissions)

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(APP_ASSET_HOST)
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            addJavascriptInterface(BluetoothJavascriptBridge(this, bluetooth), JS_BRIDGE_NAME)
            fileBridge = AndroidFileJavascriptBridge(this@MainActivity, this)
            addJavascriptInterface(fileBridge, JS_FILE_BRIDGE_NAME)
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                    if (BuildConfig.DEBUG && message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        Log.e(
                            WEBVIEW_TAG,
                            "${message.message()} (${message.sourceId()}:${message.lineNumber()})",
                        )
                    }
                    return true
                }
            }
            webViewClient = object : WebViewClientCompat() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ) = assetLoader.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    if (isAppAssetUrl(request.url)) return false
                    if (isAllowedExternalUrl(request.url)) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, request.url))
                        } catch (_: ActivityNotFoundException) {
                            Toast.makeText(
                                this@MainActivity,
                                "No app can open this link.",
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                    }
                    return true
                }
            }
        }

        setContentView(webView)
        webView.loadUrl(APP_ENTRY_URL)
    }

    override fun onDestroy() {
        if (::bluetooth.isInitialized) bluetooth.close()
        if (::webView.isInitialized) {
            webView.removeJavascriptInterface(JS_BRIDGE_NAME)
            webView.removeJavascriptInterface(JS_FILE_BRIDGE_NAME)
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.post {
                if (!isFinishing && !isDestroyed) {
                    webView.evaluateJavascript("window.dispatchEvent(new Event('focus'));", null)
                }
            }
        }
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (::fileBridge.isInitialized && fileBridge.onActivityResult(requestCode, resultCode, data)) {
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onStop() {
        if (::bluetooth.isInitialized) {
            bluetooth.stopScan { result ->
                result.exceptionOrNull()?.let { Log.w(WEBVIEW_TAG, "Could not stop Bluetooth scan.", it) }
            }
        }
        super.onStop()
    }

    @Suppress("DEPRECATION")
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != BLUETOOTH_PERMISSION_REQUEST) return

        permissionRequestActive = false
        val result = if (requiredBluetoothPermissions().all(::hasPermission)) {
            Result.success(Unit)
        } else {
            Result.failure(SecurityException(
                "Nearby-device permission is required to scan and connect. Allow it in Android app settings.",
            ))
        }
        val callbacks = permissionCallbacks.toList()
        permissionCallbacks.clear()
        callbacks.forEach { it(result) }
    }

    private fun requestBluetoothPermissions(callback: BluetoothCallback<Unit>) {
        runOnUiThread {
            if (isFinishing || isDestroyed) {
                callback(Result.failure(IllegalStateException("The Android activity is no longer available.")))
                return@runOnUiThread
            }
            val missing = requiredBluetoothPermissions().filterNot(::hasPermission)
            if (missing.isEmpty()) {
                callback(Result.success(Unit))
                return@runOnUiThread
            }
            permissionCallbacks += callback
            if (!permissionRequestActive) {
                permissionRequestActive = true
                @Suppress("DEPRECATION")
                requestPermissions(missing.toTypedArray(), BLUETOOTH_PERMISSION_REQUEST)
            }
        }
    }

    private fun requiredBluetoothPermissions(): List<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            listOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }

    private fun hasPermission(permission: String) =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun isAppAssetUrl(uri: Uri) =
        uri.scheme == "https" && uri.host == APP_ASSET_HOST

    private fun isAllowedExternalUrl(uri: Uri) =
        uri.scheme == "https" && uri.host == GITHUB_HOST && uri.path in GITHUB_PATHS

    private companion object {
        const val BLUETOOTH_PERMISSION_REQUEST = 42
        const val APP_ASSET_HOST = "appassets.androidplatform.net"
        const val APP_ENTRY_URL = "https://$APP_ASSET_HOST/index.html"
        const val GITHUB_HOST = "github.com"
        val GITHUB_PATHS = setOf(
            "/dbuezas/eq3-custom-fw",
            "/rwg0/eq3-custom-fw/tree/main/androidapp",
        )
        const val JS_BRIDGE_NAME = "ThermostatBluetooth"
        const val JS_FILE_BRIDGE_NAME = "ThermostatFiles"
        const val WEBVIEW_TAG = "ThermostatWebView"
    }
}
