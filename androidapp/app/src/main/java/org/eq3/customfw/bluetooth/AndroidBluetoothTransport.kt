package org.eq3.customfw.bluetooth

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.util.Log
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class AndroidBluetoothTransport(
    context: Context,
    private val requestPermissions: (BluetoothCallback<Unit>) -> Unit,
) : BluetoothTransport {
    private val appContext = context.applicationContext
    private val bluetoothManager = appContext.getSystemService(BluetoothManager::class.java)
    private val adapter: BluetoothAdapter?
        get() = bluetoothManager?.adapter
    private val handler = Handler(Looper.getMainLooper())
    private val devices = ConcurrentHashMap<String, BluetoothDevice>()
    private val sessions = ConcurrentHashMap<String, GattSession>()
    private val deviceWaiters = ConcurrentHashMap<String, MutableList<(BluetoothDevice?) -> Unit>>()
    private val scanLock = Any()
    private var scanPlan: ScanPlan? = null
    private var scanCallback: ScanCallback? = null

    override fun startScan(
        request: ScanRequest,
        onDevice: (DiscoveredDevice) -> Unit,
        onStarted: BluetoothCallback<Unit>,
        onScanError: (String) -> Unit,
    ) {
        requestPermissions { permissionResult ->
            permissionResult.fold(
                onFailure = { onStarted(Result.failure(it)) },
                onSuccess = {
                    try {
                        startScanWithPermissions(request, onDevice, onScanError)
                        onStarted(Result.success(Unit))
                    } catch (error: Exception) {
                        onStarted(Result.failure(error))
                    }
                },
            )
        }
    }

    private fun startScanWithPermissions(
        request: ScanRequest,
        onDevice: (DiscoveredDevice) -> Unit,
        onScanError: (String) -> Unit,
    ) {
        request.serviceDataUuids.forEach(::parseUuid)
        val bluetoothAdapter = adapter ?: error("This device does not support Bluetooth.")
        check(bluetoothAdapter.isEnabled) { "Turn on Bluetooth to scan for thermostats." }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
            val locationManager = appContext.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            val locationEnabled = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                locationManager.isLocationEnabled
            } else {
                locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                    locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
            }
            check(locationEnabled) {
                "Turn on Location services to scan for Bluetooth devices on this Android version."
            }
        }
        val plan = ScanPlan(request, onDevice, onScanError)
        synchronized(scanLock) { scanPlan = plan }
        try {
            startScanner(plan)
        } catch (error: Exception) {
            synchronized(scanLock) {
                if (scanPlan === plan) scanPlan = null
                scanCallback = null
            }
            throw error
        }
    }

    private fun startScanner(plan: ScanPlan) {
        val scanner = adapter?.bluetoothLeScanner
            ?: error("Android could not start the Bluetooth scanner. Check that Bluetooth is on.")
        synchronized(scanLock) {
            scanCallback?.let { previous -> scanner.stopScan(previous) }
            val callback = object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult) {
                    receiveScanResult(plan.request, plan.onDevice, result)
                }

                override fun onBatchScanResults(results: MutableList<ScanResult>) {
                    results.forEach { receiveScanResult(plan.request, plan.onDevice, it) }
                }

                override fun onScanFailed(errorCode: Int) {
                    val reason = when (errorCode) {
                        ScanCallback.SCAN_FAILED_ALREADY_STARTED -> "The Bluetooth scan is already running."
                        ScanCallback.SCAN_FAILED_APPLICATION_REGISTRATION_FAILED ->
                            "Android could not register the Bluetooth scan. Restart the app and try again."
                        ScanCallback.SCAN_FAILED_FEATURE_UNSUPPORTED ->
                            "This device does not support the requested Bluetooth scan."
                        ScanCallback.SCAN_FAILED_INTERNAL_ERROR -> "Android's Bluetooth scanner reported an internal error."
                        ScanCallback.SCAN_FAILED_OUT_OF_HARDWARE_RESOURCES ->
                            "Android has no Bluetooth scan resources available. Close other Bluetooth apps and retry."
                        else -> "Android could not start the Bluetooth scan (error $errorCode)."
                    }
                    val isCurrentPlan = synchronized(scanLock) {
                        val current = scanPlan === plan
                        if (current) {
                            scanCallback = null
                            scanPlan = null
                        }
                        current
                    }
                    Log.e(TAG, "Bluetooth scan failed: $reason")
                    if (isCurrentPlan) plan.onScanError(reason)
                }
            }
            scanner.startScan(buildFilters(plan.request), scanSettings(), callback)
            scanCallback = callback
        }
    }

    private fun pauseScanner() {
        synchronized(scanLock) {
            val scanner = adapter?.bluetoothLeScanner
            scanCallback?.let { scanner?.stopScan(it) }
            scanCallback = null
        }
    }

    private fun resumeScanner() {
        if (sessions.values.any { !it.connectCompleted }) return
        val plan = synchronized(scanLock) { scanPlan } ?: return
        try {
            startScanner(plan)
        } catch (error: Exception) {
            synchronized(scanLock) {
                if (scanPlan === plan) scanPlan = null
                scanCallback = null
            }
            plan.onScanError(error.message ?: "Android could not resume Bluetooth scanning.")
        }
    }

    override fun stopScan(callback: BluetoothCallback<Unit>) {
        try {
            synchronized(scanLock) {
                val scanner = adapter?.bluetoothLeScanner
                scanCallback?.let { scanner?.stopScan(it) }
                scanCallback = null
                scanPlan = null
            }
            callback(Result.success(Unit))
        } catch (error: Exception) {
            callback(Result.failure(error))
        }
    }

    override fun connect(
        deviceId: String,
        onConnectionState: (ConnectionState) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) {
        requestPermissions { permissionResult ->
            permissionResult.fold(
                onFailure = { callback(Result.failure(it)) },
                onSuccess = {
                    if (sessions.containsKey(deviceId)) {
                        callback(Result.failure(IllegalStateException("A connection to this device is already in progress.")))
                        return@fold
                    }
                    val knownDevice = devices[deviceId]
                    if (knownDevice != null) {
                        connectDevice(deviceId, knownDevice, onConnectionState, callback)
                    } else {
                        waitForDevice(deviceId, onConnectionState, callback)
                    }
                },
            )
        }
    }

    private fun waitForDevice(
        deviceId: String,
        onConnectionState: (ConnectionState) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) {
        val timeout = Runnable {
            removeDeviceWaiter(deviceId, null)
            callback(Result.failure(IllegalStateException(
                "This thermostat has not been heard from yet. Keep the app open near it and try again.",
            )))
        }
        val waiter: (BluetoothDevice?) -> Unit = { device ->
            handler.removeCallbacks(timeout)
            if (device == null) {
                callback(Result.failure(IllegalStateException("The Bluetooth device is no longer available.")))
            } else {
                connectDevice(deviceId, device, onConnectionState, callback)
            }
        }
        synchronized(deviceWaiters) {
            devices[deviceId]?.let {
                waiter(it)
                return
            }
            deviceWaiters.getOrPut(deviceId) { mutableListOf() }.add(waiter)
        }
        handler.postDelayed(timeout, DEVICE_DISCOVERY_TIMEOUT_MS)
        val hasScanPlan = synchronized(scanLock) { scanPlan != null }
        if (!hasScanPlan) {
            startScan(
                ScanRequest(),
                onDevice = {},
                onStarted = { result ->
                    result.exceptionOrNull()?.let { error ->
                        removeDeviceWaiter(deviceId, waiter)
                        handler.removeCallbacks(timeout)
                        callback(Result.failure(error))
                    }
                },
                onScanError = { error ->
                    removeDeviceWaiter(deviceId, waiter)
                    handler.removeCallbacks(timeout)
                    callback(Result.failure(IllegalStateException(error)))
                },
            )
        }
    }

    private fun removeDeviceWaiter(deviceId: String, waiter: ((BluetoothDevice?) -> Unit)?) {
        synchronized(deviceWaiters) {
            if (waiter == null) {
                deviceWaiters.remove(deviceId)
            } else {
                deviceWaiters[deviceId]?.let { waiters ->
                    waiters.remove(waiter)
                    if (waiters.isEmpty()) deviceWaiters.remove(deviceId)
                }
            }
        }
    }

    private fun connectDevice(
        deviceId: String,
        device: BluetoothDevice,
        onConnectionState: (ConnectionState) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) {
        val session = GattSession(deviceId, onConnectionState, callback)
        if (sessions.putIfAbsent(deviceId, session) != null) {
            callback(Result.failure(IllegalStateException("A connection to this device is already in progress.")))
            return
        }
        try {
            pauseScanner()
        } catch (error: Exception) {
            sessions.remove(deviceId, session)
            callback(Result.failure(error))
            return
        }
        onConnectionState(ConnectionState.CONNECTING)
        try {
            val gatt = device.connectGatt(appContext, false, session.gattCallback, BluetoothDevice.TRANSPORT_LE)
            if (gatt == null) {
                sessions.remove(deviceId, session)
                onConnectionState(ConnectionState.DISCONNECTED)
                callback(Result.failure(IllegalStateException("Android could not create a Bluetooth connection.")))
                resumeScanner()
            } else {
                session.gatt = gatt
                session.connectTimeout = Runnable {
                    if (sessions[deviceId] === session && !session.connectCompleted) {
                        val error = IllegalStateException("The Bluetooth connection did not complete in time.")
                        val activeGatt = session.gatt
                        if (activeGatt != null) failConnect(session, activeGatt, error)
                        else {
                            sessions.remove(deviceId, session)
                            session.connectCompleted = true
                            session.onConnectionState(ConnectionState.DISCONNECTED)
                            session.connectCallback(Result.failure(error))
                            resumeScanner()
                        }
                    }
                }
                handler.postDelayed(session.connectTimeout!!, CONNECT_TIMEOUT_MS)
            }
        } catch (error: Exception) {
            sessions.remove(deviceId, session)
            onConnectionState(ConnectionState.DISCONNECTED)
            callback(Result.failure(error))
            resumeScanner()
        }
    }

    override fun disconnect(deviceId: String, callback: BluetoothCallback<Unit>) {
        val session = sessions[deviceId]
        if (session == null) {
            callback(Result.success(Unit))
            return
        }
        synchronized(session) {
            if (!session.connected) {
                finishDisconnected(session)
                callback(Result.success(Unit))
                return
            }
            if (session.disconnectCallback != null) {
                callback(Result.failure(IllegalStateException("A disconnect is already in progress.")))
                return
            }
            session.disconnectCallback = callback
            try {
                session.gatt?.disconnect()
                handler.postDelayed({
                    if (sessions[deviceId] === session) {
                        session.gatt?.close()
                        finishDisconnected(session)
                    }
                }, DISCONNECT_TIMEOUT_MS)
            } catch (error: Exception) {
                session.disconnectCallback = null
                callback(Result.failure(error))
            }
        }
    }

    override fun hasService(
        deviceId: String,
        serviceUuid: String,
        callback: BluetoothCallback<Boolean>,
    ) {
        try {
            val gatt = sessions[deviceId]?.gatt ?: error("This thermostat is not connected.")
            callback(Result.success(gatt.getService(parseUuid(serviceUuid)) != null))
        } catch (error: Exception) {
            callback(Result.failure(error))
        }
    }

    override fun read(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<ByteArray>,
    ) {
        enqueue(deviceId, PendingOperation(
            kind = OperationKind.READ,
            characteristic = characteristic,
            complete = { result ->
                result.fold(
                    onSuccess = { callback(Result.success(it ?: byteArrayOf())) },
                    onFailure = { callback(Result.failure(it)) },
                )
            },
        ))
    }

    override fun getCharacteristicCapabilities(
        deviceId: String,
        characteristic: GattCharacteristic,
        callback: BluetoothCallback<GattCharacteristicCapabilities>,
    ) {
        try {
            val gatt = sessions[deviceId]?.gatt
                ?: error("This thermostat is not connected.")
            val nativeCharacteristic = gatt.getService(parseUuid(characteristic.serviceUuid))
                ?.getCharacteristic(parseUuid(characteristic.characteristicUuid))
                ?: error("The connected device does not provide characteristic ${characteristic.characteristicUuid}.")
            val properties = nativeCharacteristic.properties
            callback(Result.success(GattCharacteristicCapabilities(
                read = properties and BluetoothGattCharacteristic.PROPERTY_READ != 0,
                write = properties and BluetoothGattCharacteristic.PROPERTY_WRITE != 0,
                writeWithoutResponse =
                    properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0,
                notify = properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0,
                indicate = properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0,
            )))
        } catch (error: Exception) {
            callback(Result.failure(error))
        }
    }

    override fun write(
        deviceId: String,
        characteristic: GattCharacteristic,
        value: ByteArray,
        mode: WriteMode,
        callback: BluetoothCallback<Unit>,
    ) {
        enqueue(deviceId, PendingOperation(
            kind = OperationKind.WRITE,
            characteristic = characteristic,
            value = value.copyOf(),
            writeMode = mode,
            complete = { result -> callback(result.map { Unit }) },
        ))
    }

    override fun setNotifications(
        deviceId: String,
        characteristic: GattCharacteristic,
        enabled: Boolean,
        onValue: (ByteArray) -> Unit,
        callback: BluetoothCallback<Unit>,
    ) {
        enqueue(deviceId, PendingOperation(
            kind = OperationKind.NOTIFICATIONS,
            characteristic = characteristic,
            enabled = enabled,
            complete = { result ->
                result.onSuccess {
                    val key = characteristic.key()
                    if (enabled) sessionFor(deviceId)?.notifications?.set(key, onValue)
                    else sessionFor(deviceId)?.notifications?.remove(key)
                }
                callback(result.map { Unit })
            },
        ))
    }

    private fun enqueue(deviceId: String, operation: PendingOperation) {
        val session = sessionFor(deviceId)
        if (session == null) {
            operation.complete(Result.failure(IllegalStateException("This thermostat is not connected.")))
            return
        }
        synchronized(session) {
            if (!session.connected) {
                operation.complete(Result.failure(IllegalStateException("This thermostat is not connected.")))
                return
            }
            session.operations.addLast(operation)
            startNextOperation(session)
        }
    }

    private fun startNextOperation(session: GattSession) {
        if (session.activeOperation != null || session.operations.isEmpty()) return
        val operation = session.operations.removeFirst()
        val gatt = session.gatt
        if (gatt == null) {
            operation.complete(Result.failure(IllegalStateException("The Bluetooth connection is no longer available.")))
            startNextOperation(session)
            return
        }
        val serviceUuid = parseUuid(operation.characteristic.serviceUuid)
        val characteristicUuid = parseUuid(operation.characteristic.characteristicUuid)
        val characteristic = gatt.getService(serviceUuid)?.getCharacteristic(characteristicUuid)
        if (characteristic == null) {
            operation.complete(Result.failure(IllegalArgumentException(
                "The connected device does not provide characteristic ${operation.characteristic.characteristicUuid}.",
            )))
            startNextOperation(session)
            return
        }
        session.activeOperation = operation
        val started = try {
            when (operation.kind) {
                OperationKind.READ -> gatt.readCharacteristic(characteristic)
                OperationKind.WRITE -> startWrite(gatt, characteristic, operation)
                OperationKind.NOTIFICATIONS -> startNotifications(gatt, characteristic, operation)
            }
        } catch (error: Exception) {
            completeOperation(session, Result.failure(error))
            return
        }
        if (!started) {
            completeOperation(session, Result.failure(IllegalStateException(
                "Android rejected the Bluetooth ${operation.kind.label} operation.",
            )))
            return
        }
        operation.timeout = Runnable {
            if (session.activeOperation === operation) {
                val error = IllegalStateException("The Bluetooth ${operation.kind.label} did not complete in time.")
                operation.complete(Result.failure(error))
                session.activeOperation = null
                failQueuedOperations(session, error)
                session.gatt?.disconnect()
            }
        }
        val timeoutMs = if (operation.kind == OperationKind.NOTIFICATIONS) {
            SUBSCRIBE_TIMEOUT_MS
        } else {
            GATT_OPERATION_TIMEOUT_MS
        }
        handler.postDelayed(operation.timeout!!, timeoutMs)
    }

    private fun startWrite(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        operation: PendingOperation,
    ): Boolean {
        val supportsNoResponse =
            characteristic.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0
        val writeType = if (operation.writeMode == WriteMode.WITHOUT_RESPONSE && supportsNoResponse) {
            BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
        } else {
            BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        }
        val value = operation.value ?: return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            gatt.writeCharacteristic(characteristic, value, writeType) == BluetoothGatt.GATT_SUCCESS
        } else {
            @Suppress("DEPRECATION")
            characteristic.writeType = writeType
            @Suppress("DEPRECATION")
            characteristic.value = value
            @Suppress("DEPRECATION")
            gatt.writeCharacteristic(characteristic)
        }
    }

    private fun startNotifications(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        operation: PendingOperation,
    ): Boolean {
        val enabled = operation.enabled
        val descriptor = characteristic.getDescriptor(CLIENT_CONFIGURATION_UUID) ?: return false
        val supportsNotifications =
            characteristic.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0
        val supportsIndications =
            characteristic.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0
        if (enabled && !supportsNotifications && !supportsIndications) return false
        if (!gatt.setCharacteristicNotification(characteristic, enabled)) return false
        val value = when {
            !enabled -> BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
            supportsNotifications -> BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            supportsIndications ->
                BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
            else -> return false
        }
        val started = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            gatt.writeDescriptor(descriptor, value) == BluetoothGatt.GATT_SUCCESS
        } else {
            @Suppress("DEPRECATION")
            descriptor.value = value
            @Suppress("DEPRECATION")
            gatt.writeDescriptor(descriptor)
        }
        if (!started && enabled) gatt.setCharacteristicNotification(characteristic, false)
        return started
    }

    private fun completeOperation(session: GattSession, result: Result<ByteArray?>) {
        val operation = session.activeOperation ?: return
        operation.timeout?.let(handler::removeCallbacks)
        session.activeOperation = null
        operation.complete(result)
        startNextOperation(session)
    }

    private fun failQueuedOperations(session: GattSession, error: Throwable) {
        val active = session.activeOperation
        active?.timeout?.let(handler::removeCallbacks)
        session.activeOperation = null
        active?.complete(Result.failure(error))
        while (session.operations.isNotEmpty()) {
            session.operations.removeFirst().complete(Result.failure(error))
        }
    }

    private fun receiveScanResult(
        request: ScanRequest,
        onDevice: (DiscoveredDevice) -> Unit,
        result: ScanResult,
    ) {
        try {
            val bluetoothDevice = result.device
            val record = result.scanRecord
            val serviceData = record?.serviceData.orEmpty().mapKeys { (uuid, _) ->
                uuid.uuid.toString().lowercase()
            }
            val name = record?.deviceName ?: bluetoothDevice.name
            val candidate = DiscoveredDevice("", name, result.rssi, serviceData)
            if (!matches(request, candidate)) return

            val id = deviceId(bluetoothDevice)
            devices[id] = bluetoothDevice
            val discovered = candidate.copy(id = id)
            val waiters = synchronized(deviceWaiters) { deviceWaiters.remove(id).orEmpty() }
            waiters.forEach { it(bluetoothDevice) }
            onDevice(discovered)
        } catch (error: SecurityException) {
            Log.e(TAG, "Bluetooth scan result could not be read.", error)
        }
    }

    private fun matches(request: ScanRequest, device: DiscoveredDevice): Boolean {
        if (request.nameFilters.isEmpty() && request.serviceDataUuids.isEmpty()) return true
        val nameMatches = request.nameFilters.any { filter ->
            val name = device.name ?: return@any false
            when {
                filter.exactName != null -> name == filter.exactName
                filter.namePrefix != null -> name.startsWith(filter.namePrefix)
                else -> false
            }
        }
        val serviceDataMatches = request.serviceDataUuids.any { uuid ->
            device.serviceData.containsKey(normalizeUuid(uuid))
        }
        return nameMatches || serviceDataMatches
    }

    private fun buildFilters(request: ScanRequest): List<ScanFilter> {
        if (request.nameFilters.any { it.namePrefix != null }) return emptyList()
        val filters = mutableListOf<ScanFilter>()
        request.nameFilters.mapNotNull { it.exactName }.forEach { name ->
            filters += ScanFilter.Builder().setDeviceName(name).build()
        }
        request.serviceDataUuids.forEach { uuid ->
            filters += ScanFilter.Builder()
                .setServiceData(ParcelUuid(parseUuid(uuid)), byteArrayOf(0), byteArrayOf(0))
                .build()
        }
        return filters
    }

    private fun scanSettings() = ScanSettings.Builder()
        .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
        .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
        .setReportDelay(0)
        .build()

    private fun deviceId(device: BluetoothDevice): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(device.address.toByteArray(Charsets.UTF_8))
        return digest.take(16).joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
    }

    private fun parseUuid(value: String): UUID =
        UUID.fromString(value.trim().lowercase())

    private fun normalizeUuid(value: String) = parseUuid(value).toString()

    private fun GattCharacteristic.key() =
        "${normalizeUuid(serviceUuid)}:${normalizeUuid(characteristicUuid)}"

    private fun sessionFor(deviceId: String) = sessions[deviceId]

    private fun finishDisconnected(session: GattSession) {
        if (sessions.remove(session.deviceId, session)) {
            session.connectTimeout?.let(handler::removeCallbacks)
            synchronized(session) {
                failQueuedOperations(
                    session,
                    IllegalStateException("The Bluetooth connection was closed."),
                )
                session.connected = false
                session.gatt?.close()
                session.gatt = null
            }
            session.onConnectionState(ConnectionState.DISCONNECTED)
            session.disconnectCallback?.let { it(Result.success(Unit)) }
            session.disconnectCallback = null
            if (!session.connectCompleted) {
                session.connectCompleted = true
                session.connectCallback(Result.failure(
                    IllegalStateException("The Bluetooth connection closed before it was ready."),
                ))
            }
            resumeScanner()
        }
    }

    private fun failConnect(session: GattSession, gatt: BluetoothGatt, error: Throwable) {
        session.gatt = gatt
        if (!session.connectCompleted) {
            session.connectCompleted = true
            session.connectCallback(Result.failure(error))
        }
        finishDisconnected(session)
    }

    private inner class GattSession(
        val deviceId: String,
        val onConnectionState: (ConnectionState) -> Unit,
        val connectCallback: BluetoothCallback<Unit>,
    ) {
        @Volatile var gatt: BluetoothGatt? = null
        @Volatile var connected = false
        var connectCompleted = false
        var connectTimeout: Runnable? = null
        var disconnectCallback: BluetoothCallback<Unit>? = null
        val operations = ArrayDeque<PendingOperation>()
        var activeOperation: PendingOperation? = null
        val notifications = ConcurrentHashMap<String, (ByteArray) -> Unit>()
        val gattCallback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    failConnect(
                        this@GattSession,
                        gatt,
                        IllegalStateException("Bluetooth connection failed (GATT status $status)."),
                    )
                    return
                }
                when (newState) {
                    BluetoothProfile.STATE_CONNECTED -> {
                        this@GattSession.gatt = gatt
                        if (!gatt.discoverServices()) {
                            failConnect(
                                this@GattSession,
                                gatt,
                                IllegalStateException("Android could not discover the thermostat's services."),
                            )
                        }
                    }
                    BluetoothProfile.STATE_DISCONNECTED -> finishDisconnected(this@GattSession)
                }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                if (sessions[deviceId] !== this@GattSession || connectCompleted) return
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    failConnect(
                        this@GattSession,
                        gatt,
                        IllegalStateException("Bluetooth service discovery failed (GATT status $status)."),
                    )
                    return
                }
                this@GattSession.gatt = gatt
                connected = true
                connectCompleted = true
                connectTimeout?.let(handler::removeCallbacks)
                onConnectionState(ConnectionState.CONNECTED)
                connectCallback(Result.success(Unit))
                resumeScanner()
            }

            @Deprecated("Deprecated in Android 13; use the overload with the value parameter.")
            override fun onCharacteristicRead(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int,
            ) {
                @Suppress("DEPRECATION")
                val value = characteristic.value?.copyOf() ?: byteArrayOf()
                onCharacteristicReadResult(gatt, characteristic, value, status)
            }

            override fun onCharacteristicRead(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray,
                status: Int,
            ) = onCharacteristicReadResult(gatt, characteristic, value, status)

            private fun onCharacteristicReadResult(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray,
                status: Int,
            ) {
                completeMatchingOperation(
                    this@GattSession,
                    OperationKind.READ,
                    characteristic,
                    status,
                    value,
                )
            }

            override fun onCharacteristicWrite(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int,
            ) = completeMatchingOperation(
                this@GattSession,
                OperationKind.WRITE,
                characteristic,
                status,
            )

            @Deprecated("Deprecated in Android 13; use the overload with the value parameter.")
            override fun onCharacteristicChanged(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
            ) {
                @Suppress("DEPRECATION")
                val value = characteristic.value?.copyOf() ?: byteArrayOf()
                onCharacteristicValue(gatt, characteristic, value)
            }

            override fun onCharacteristicChanged(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray,
            ) = onCharacteristicValue(gatt, characteristic, value)

            private fun onCharacteristicValue(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray,
            ) {
                notifications[characteristicKey(characteristic)]?.invoke(value.copyOf())
            }

            override fun onDescriptorWrite(
                gatt: BluetoothGatt,
                descriptor: BluetoothGattDescriptor,
                status: Int,
            ) = completeMatchingOperation(
                this@GattSession,
                OperationKind.NOTIFICATIONS,
                descriptor.characteristic,
                status,
            )
        }
    }

    private fun completeMatchingOperation(
        session: GattSession,
        kind: OperationKind,
        characteristic: BluetoothGattCharacteristic,
        status: Int,
        value: ByteArray? = null,
    ) {
        synchronized(session) {
            val operation = session.activeOperation ?: return
            if (operation.kind != kind ||
                normalizeUuid(operation.characteristic.serviceUuid) != characteristic.service.uuid.toString() ||
                normalizeUuid(operation.characteristic.characteristicUuid) != characteristic.uuid.toString()
            ) return
            val result = if (status == BluetoothGatt.GATT_SUCCESS) {
                Result.success(value)
            } else {
                Result.failure(IllegalStateException("Bluetooth ${kind.label} failed (GATT status $status)."))
            }
            completeOperation(session, result)
        }
    }

    private fun characteristicKey(characteristic: BluetoothGattCharacteristic) =
        "${characteristic.service.uuid}:${characteristic.uuid}"

    fun close() {
        stopScan { }
        sessions.values.toList().forEach { session ->
            try {
                session.gatt?.disconnect()
                session.gatt?.close()
            } catch (error: SecurityException) {
                Log.e(TAG, "Could not close Bluetooth connection: ${error.message}")
            }
        }
        sessions.clear()
        devices.clear()
    }

    private data class PendingOperation(
        val kind: OperationKind,
        val characteristic: GattCharacteristic,
        val value: ByteArray? = null,
        val writeMode: WriteMode = WriteMode.WITH_RESPONSE,
        val enabled: Boolean = false,
        val complete: (Result<ByteArray?>) -> Unit,
        var timeout: Runnable? = null,
    )

    private data class ScanPlan(
        val request: ScanRequest,
        val onDevice: (DiscoveredDevice) -> Unit,
        val onScanError: (String) -> Unit,
    )

    private enum class OperationKind(val label: String) {
        READ("read"),
        WRITE("write"),
        NOTIFICATIONS("notification setup"),
    }

    private companion object {
        const val DEVICE_DISCOVERY_TIMEOUT_MS = 30_000L
        const val CONNECT_TIMEOUT_MS = 25_000L
        const val GATT_OPERATION_TIMEOUT_MS = 15_000L
        const val SUBSCRIBE_TIMEOUT_MS = 300_000L
        const val DISCONNECT_TIMEOUT_MS = 5_000L
        const val TAG = "ThermostatBluetooth"
        val CLIENT_CONFIGURATION_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }
}
