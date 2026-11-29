package org.eq3.customfw

import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.eq3.customfw.bluetooth.BluetoothJavascriptBridge
import org.eq3.customfw.bluetooth.StubBluetoothTransport

class MainActivity : Activity() {
    private val bluetooth = StubBluetoothTransport()
    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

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
                ): Boolean = !isAppAssetUrl(request.url)
            }
        }

        setContentView(webView)
        webView.loadUrl(APP_ENTRY_URL)
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.removeJavascriptInterface(JS_BRIDGE_NAME)
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun isAppAssetUrl(uri: Uri) =
        uri.scheme == "https" && uri.host == APP_ASSET_HOST

    private companion object {
        const val APP_ASSET_HOST = "appassets.androidplatform.net"
        const val APP_ENTRY_URL = "https://$APP_ASSET_HOST/index.html"
        const val JS_BRIDGE_NAME = "ThermostatBluetooth"
        const val WEBVIEW_TAG = "ThermostatWebView"
    }
}
