package org.eq3.customfw.bluetooth

import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

class BluetoothJavascriptBridge(
    private val webView: WebView,
    private val transport: BluetoothTransport,
) {
    @JavascriptInterface
    fun deviceIdForAddress(address: String): String =
        AndroidBluetoothDeviceId.fromAddress(address)

    @JavascriptInterface
    fun postMessage(raw: String) {
        val request = try {
            JSONObject(raw)
        } catch (error: JSONException) {
            Log.e(TAG, "Ignoring malformed Bluetooth bridge request.", error)
            return
        }
        val id = request.optString("id")
        if (id.isBlank()) {
            Log.e(TAG, "Ignoring Bluetooth bridge request without an id.")
            return
        }

        try {
            val params = requiredObject(request, "params")
            when (requiredString(request, "method")) {
                "startScan" -> startScan(id, params)
                "stopScan" -> transport.stopScan { complete(id, it) }
                "connect" -> connect(id, params)
                "disconnect" -> transport.disconnect(requiredString(params, "deviceId")) {
                    complete(id, it)
                }
                "hasService" -> transport.hasService(
                    deviceId = requiredString(params, "deviceId"),
                    serviceUuid = requiredString(params, "serviceUuid"),
                ) { complete(id, it) { hasService -> hasService } }
                "getCharacteristicCapabilities" -> getCharacteristicCapabilities(id, params)
                "read" -> read(id, params)
                "write" -> write(id, params)
                "setNotifications" -> setNotifications(id, params)
                else -> respondFailure(id, "Unknown native Bluetooth operation.")
            }
        } catch (error: JSONException) {
            respondFailure(id, error.message ?: "Invalid native Bluetooth request.")
        } catch (error: IllegalArgumentException) {
            respondFailure(id, error.message ?: "Invalid native Bluetooth request.")
        }
    }

    private fun startScan(id: String, params: JSONObject) {
        val filterArray = optionalArray(params, "nameFilters")
        val filters = (0 until filterArray.length()).map { index ->
            val filter = filterArray.getJSONObject(index)
            val exactName = optionalString(filter, "exactName")
            val namePrefix = optionalString(filter, "namePrefix")
            require((exactName == null) xor (namePrefix == null)) {
                "Each device name filter must contain exactly one name or prefix."
            }
            DeviceNameFilter(exactName, namePrefix)
        }
        val serviceDataUuids = stringArray(optionalArray(params, "serviceDataUuids"))

        transport.startScan(
            request = ScanRequest(filters, serviceDataUuids),
            onDevice = { device -> emit("deviceFound", device.toJson()) },
            onStarted = { complete(id, it) },
            onScanError = { message ->
                emit("scanError", JSONObject().put("message", message))
            },
        )
    }

    private fun connect(id: String, params: JSONObject) {
        val deviceId = requiredString(params, "deviceId")
        transport.connect(
            deviceId = deviceId,
            onConnectionState = { state ->
                emit(
                    "connectionState",
                    JSONObject().put("deviceId", deviceId).put("state", state.name.lowercase()),
                )
            },
            callback = { complete(id, it) },
        )
    }

    private fun read(id: String, params: JSONObject) {
        transport.read(
            deviceId = requiredString(params, "deviceId"),
            characteristic = requiredCharacteristic(params),
        ) { result ->
            complete(id, result) { bytes -> bytes.toJsonArray() }
        }
    }

    private fun getCharacteristicCapabilities(id: String, params: JSONObject) {
        transport.getCharacteristicCapabilities(
            deviceId = requiredString(params, "deviceId"),
            characteristic = requiredCharacteristic(params),
        ) { result ->
            complete(id, result) { capabilities ->
                JSONObject()
                    .put("read", capabilities.read)
                    .put("write", capabilities.write)
                    .put("writeWithoutResponse", capabilities.writeWithoutResponse)
                    .put("notify", capabilities.notify)
                    .put("indicate", capabilities.indicate)
            }
        }
    }

    private fun write(id: String, params: JSONObject) {
        val mode = try {
            WriteMode.valueOf(requiredString(params, "mode"))
        } catch (_: IllegalArgumentException) {
            throw IllegalArgumentException("Invalid Bluetooth write mode.")
        }
        transport.write(
            deviceId = requiredString(params, "deviceId"),
            characteristic = requiredCharacteristic(params),
            value = requiredByteArray(params, "value"),
            mode = mode,
        ) { complete(id, it) }
    }

    private fun setNotifications(id: String, params: JSONObject) {
        val deviceId = requiredString(params, "deviceId")
        val characteristic = requiredCharacteristic(params)
        transport.setNotifications(
            deviceId = deviceId,
            characteristic = characteristic,
            enabled = params.getBoolean("enabled"),
            onValue = { bytes ->
                emit(
                    "notification",
                    JSONObject()
                        .put("deviceId", deviceId)
                        .put("serviceUuid", characteristic.serviceUuid)
                        .put("characteristicUuid", characteristic.characteristicUuid)
                        .put("value", bytes.toJsonArray()),
                )
            },
            callback = { complete(id, it) },
        )
    }

    private fun requiredCharacteristic(params: JSONObject) = GattCharacteristic(
        serviceUuid = requiredString(params, "serviceUuid"),
        characteristicUuid = requiredString(params, "characteristicUuid"),
    )

    private fun requiredByteArray(params: JSONObject, key: String): ByteArray {
        val values = params.getJSONArray(key)
        return ByteArray(values.length()) { index ->
            val value = values.getInt(index)
            require(value in 0..255) { "Bluetooth data bytes must be between 0 and 255." }
            value.toByte()
        }
    }

    private fun optionalArray(params: JSONObject, key: String): JSONArray =
        when (val value = params.opt(key)) {
            null, JSONObject.NULL -> JSONArray()
            is JSONArray -> value
            else -> throw IllegalArgumentException("Bluetooth request field '$key' must be an array.")
        }

    private fun stringArray(values: JSONArray) =
        (0 until values.length()).map { index -> values.getString(index) }

    private fun requiredObject(parent: JSONObject, key: String) =
        parent.optJSONObject(key) ?: throw IllegalArgumentException(
            "Bluetooth request field '$key' must be an object.",
        )

    private fun requiredString(parent: JSONObject, key: String) =
        parent.optString(key).takeIf { it.isNotBlank() }
            ?: throw IllegalArgumentException("Bluetooth request field '$key' is required.")

    private fun optionalString(parent: JSONObject, key: String) =
        parent.optString(key).takeIf { it.isNotBlank() && it != "null" }

    private fun <T> complete(
        id: String,
        result: Result<T>,
        encode: (T) -> Any? = { null },
    ) {
        result.fold(
            onSuccess = { value ->
                val response = JSONObject().put("type", "response").put("id", id).put("ok", true)
                encode(value)?.let { response.put("result", it) }
                send(response)
            },
            onFailure = { error ->
                respondFailure(id, error.message ?: "Native Bluetooth operation failed.")
            },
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

    private fun emit(event: String, data: JSONObject) {
        send(JSONObject().put("type", "event").put("event", event).put("data", data))
    }

    private fun send(message: JSONObject) {
        val encoded = JSONObject.quote(message.toString())
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('thermostat-native-message'," +
                    "{detail:JSON.parse($encoded)}));",
                null,
            )
        }
    }

    private fun DiscoveredDevice.toJson(): JSONObject {
        val serviceDataJson = JSONObject()
        serviceData.forEach { (uuid, bytes) -> serviceDataJson.put(uuid, bytes.toJsonArray()) }
        return JSONObject()
            .put("id", id)
            .put("name", name ?: JSONObject.NULL)
            .put("rssi", rssi)
            .put("serviceData", serviceDataJson)
    }

    private fun ByteArray.toJsonArray() = JSONArray().also { values ->
        forEach { value -> values.put(value.toInt() and 0xff) }
    }

    private companion object {
        const val TAG = "ThermostatBluetooth"
    }
}
