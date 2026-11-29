package org.eq3.customfw.bluetooth

data class DeviceNameFilter(
    val exactName: String? = null,
    val namePrefix: String? = null,
)

data class ScanRequest(
    val nameFilters: List<DeviceNameFilter> = emptyList(),
    val serviceDataUuids: List<String> = emptyList(),
)

data class DiscoveredDevice(
    val id: String,
    val name: String?,
    val rssi: Int,
    val serviceData: Map<String, ByteArray>,
)

data class GattCharacteristic(
    val serviceUuid: String,
    val characteristicUuid: String,
)

data class GattCharacteristicCapabilities(
    val read: Boolean,
    val write: Boolean,
    val writeWithoutResponse: Boolean,
    val notify: Boolean,
    val indicate: Boolean,
)

enum class WriteMode {
    WITH_RESPONSE,
    WITHOUT_RESPONSE,
}

enum class ConnectionState {
    CONNECTING,
    CONNECTED,
    DISCONNECTED,
}

typealias BluetoothCallback<T> = (Result<T>) -> Unit

interface BluetoothTransport {
    fun startScan(
        request: ScanRequest,
        onDevice: (DiscoveredDevice) -> Unit,
        onStarted: BluetoothCallback<Unit>,
        onScanError: (String) -> Unit,
    )

    fun stopScan(callback: BluetoothCallback<Unit>)

    fun connect(
        deviceId: String,
        onConnectionState: (ConnectionState) -> Unit,
        callback: BluetoothCallback<Unit>,
    )

    fun disconnect(deviceId: String, callback: BluetoothCallback<Unit>)

    fun hasService(
        deviceId: String,
        serviceUuid: String,
        callback: BluetoothCallback<Boolean>,
    )

    fun read(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<ByteArray>,
    )

    fun getCharacteristicCapabilities(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<GattCharacteristicCapabilities>,
    )

    fun write(
        deviceId: String,
        characteristic: GattCharacteristic,
        value: ByteArray,
        mode: WriteMode,
        callback: BluetoothCallback<Unit>,
    )

    fun setNotifications(
        deviceId: String,
        characteristic: GattCharacteristic,
        enabled: Boolean,
        onValue: (ByteArray) -> Unit,
        callback: BluetoothCallback<Unit>,
    )
}
