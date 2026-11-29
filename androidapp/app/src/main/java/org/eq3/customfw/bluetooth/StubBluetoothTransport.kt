package org.eq3.customfw.bluetooth

class StubBluetoothTransport : BluetoothTransport {
    private fun <T> notImplemented(callback: BluetoothCallback<T>) {
        callback(Result.failure(UnsupportedOperationException(MESSAGE)))
    }

    override fun startScan(
        request: ScanRequest,
        onDevice: (DiscoveredDevice) -> Unit,
        onStarted: BluetoothCallback<Unit>,
        onScanError: (String) -> Unit,
    ) = notImplemented(onStarted)

    override fun stopScan(callback: BluetoothCallback<Unit>) = notImplemented(callback)

    override fun connect(
        deviceId: String,
        onConnectionState: (ConnectionState) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) = notImplemented(callback)

    override fun disconnect(deviceId: String, callback: BluetoothCallback<Unit>) =
        notImplemented(callback)

    override fun hasService(
        deviceId: String,
        serviceUuid: String,
        callback: BluetoothCallback<Boolean>,
    ) = notImplemented(callback)

    override fun read(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<ByteArray>,
    ) = notImplemented(callback)

    override fun getCharacteristicCapabilities(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<GattCharacteristicCapabilities>,
    ) = notImplemented(callback)

    override fun write(
        deviceId: String,
        characteristic: GattCharacteristic,
        value: ByteArray,
        mode: WriteMode,
        callback: BluetoothCallback<Unit>,
    ) = notImplemented(callback)

    override fun setNotifications(
        deviceId: String,
        characteristic: GattCharacteristic,
        enabled: Boolean,
        onValue: (ByteArray) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) = notImplemented(callback)

    companion object {
        const val MESSAGE = "Native Bluetooth is not implemented yet."
    }
}
