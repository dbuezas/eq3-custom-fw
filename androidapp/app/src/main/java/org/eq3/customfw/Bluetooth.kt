package org.eq3.customfw

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

/**
 * ANDROID'S BLUETOOTH, AS THE WEB APP'S STAND-IN FOR WEB BLUETOOTH NEEDS IT
 * (`webapp/src/device/androidBluetooth.ts` is the other half, and says what each request is for).
 *
 * MAIN THREAD ONLY. Requests arrive there through [NativeBridge]; GATT callbacks, which Android
 * delivers on a binder thread, are posted there first. Nothing here is touched from two threads, so
 * nothing needs a lock.
 *
 * A DEVICE ID IS THE RADIO'S ADDRESS (`00:1A:22:…`), so a thermostat can be connected without first
 * being heard: `BluetoothAdapter.getRemoteDevice` builds the device from the address alone.
 *
 * THE SCAN IS RECONCILED, NEVER SWITCHED. The web app says what it wants heard ([scan]: the
 * thermostats it watches, and the names the open chooser accepts); Android's own conditions are the
 * app being in the foreground, Bluetooth being on, the permission, and no connection being set up
 * (a scan during connection setup is a known way to lose it). [reconcileScan] compares the two and
 * starts or stops the one scanner, and every change to any of them calls it. A change to WHAT is
 * wanted while the scan runs only changes the filter applied to its results, so it never restarts
 * the scanner — Android throttles an app that starts scans more than five times in 30 s.
 *
 * ONE GATT OPERATION IN FLIGHT PER DEVICE. Android drops a second one silently, and this hardware
 * cannot take them pipelined anyway. Each session queues its operations and starts the next only
 * when the previous one's callback has come back.
 *
 * Timeouts are the web app's (`link.ts`'s `bounded`); it disconnects on giving up, a connect
 * included. The one here, [STUCK_MS], only frees a session whose callback never arrives.
 */
@SuppressLint("MissingPermission") // scanning and connecting check [granted] first
class Bluetooth(
    private val context: Context,
    private val emit: (event: String, data: JSONObject) -> Unit,
    /** Asks the person for [PERMISSIONS]; answers at once when they are already granted. */
    private val requestPermission: ((Result<Unit>) -> Unit) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val adapter: BluetoothAdapter? =
        (context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter

    // ---- what is wanted -------------------------------------------------------------------------
    private var watched = emptySet<String>()
    private var chooser: List<NameFilter>? = null
    private var foreground = false

    // ---- what is ----------------------------------------------------------------------------------
    private var scanner: ScanCallback? = null
    private val sessions = mutableMapOf<String, Session>()

    private val adapterState = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (adapter?.isEnabled != true) scanner = null // the stack drops it without telling us
            reconcileScan()
        }
    }

    init {
        context.registerReceiver(adapterState, IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED))
    }

    fun handle(method: String, p: JSONObject, reply: Reply) {
        val id = p.optString("deviceId").uppercase(Locale.ROOT) // the one place an id is normalised
        when (method) {
            "scan" -> scan(p, reply)
            "connect" -> connect(id, reply)
            "disconnect" -> {
                sessions[id]?.let { drop(it, "The connection was closed.") }
                reply(Result.success(null))
            }
            "hasService" -> reply(Result.success(connected(id).gatt!!.getService(uuid(p, "serviceUuid")) != null))
            "characteristic" -> {
                val c = characteristic(connected(id), p)
                val noResponse = c.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0
                reply(Result.success(JSONObject().put("writeWithoutResponse", noResponse)))
            }
            "read", "write", "notify" -> enqueue(connected(id), method, p, reply)
            else -> reply(Result.failure(IllegalArgumentException("Unknown Bluetooth request '$method'.")))
        }
    }

    private fun granted() = PERMISSIONS.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    fun setForeground(value: Boolean) {
        foreground = value
        reconcileScan()
    }

    fun close() {
        sessions.values.toList().forEach { drop(it, "The app was closed.") }
        foreground = false
        reconcileScan()
        context.unregisterReceiver(adapterState)
    }

    // ================================================================================================
    // Scanning
    // ================================================================================================

    private data class NameFilter(val name: String?, val prefix: String?) {
        fun matches(n: String?) = n != null && (n == name || (prefix != null && n.startsWith(prefix)))
    }

    private fun scan(p: JSONObject, reply: Reply) {
        watched = p.optJSONArray("watch").strings().map { it.uppercase(Locale.ROOT) }.toSet()
        chooser = p.optJSONArray("chooser")?.let { a ->
            (0 until a.length()).map { i ->
                val f = a.getJSONObject(i)
                NameFilter(f.optString("name").ifEmpty { null }, f.optString("namePrefix").ifEmpty { null })
            }
        }
        if (!wantScan()) {
            reconcileScan()
            return reply(Result.success(null))
        }
        // Wanted but impossible is an error, as `watchAdvertisements` and the chooser are in Chrome:
        // the web app then says why, instead of reporting every thermostat out of range.
        requestPermission { result ->
            reconcileScan()
            reply(
                when {
                    result.isFailure -> result.map { null }
                    adapter?.isEnabled != true -> Result.failure(IllegalStateException("Bluetooth is off."))
                    else -> Result.success(null)
                },
            )
        }
    }

    private fun wantScan() = chooser != null || watched.isNotEmpty()

    private fun reconcileScan() {
        val a = adapter
        val should = wantScan() && foreground && granted() && a?.isEnabled == true &&
            sessions.values.none { it.state == State.CONNECTING }
        val running = scanner
        if (!should && running != null) {
            scanner = null
            runCatching { a?.bluetoothLeScanner?.stopScan(running) }
        } else if (should && running == null) {
            val leScanner = a?.bluetoothLeScanner ?: return
            val callback = object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult) = heard(result)
                override fun onBatchScanResults(results: MutableList<ScanResult>) = results.forEach(::heard)
                override fun onScanFailed(errorCode: Int) {
                    if (scanner === this) scanner = null
                    emit("scanError", JSONObject().put("message", "Android could not scan for thermostats (error $errorCode)."))
                }
            }
            scanner = callback
            val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
            runCatching { leScanner.startScan(null, settings, callback) }.onFailure {
                scanner = null
                emit("scanError", JSONObject().put("message", it.message ?: "Android could not scan for thermostats."))
            }
        }
    }

    /** One advert. Passed on only if the web app asked for this device, or the open chooser would list it. */
    private fun heard(result: ScanResult) {
        val id = result.device.address.uppercase(Locale.ROOT)
        val record = result.scanRecord
        val name = record?.deviceName
        if (id !in watched && chooser?.any { it.matches(name) } != true) return
        val serviceData = JSONObject()
        record?.serviceData?.forEach { (uuid, bytes) -> serviceData.put(uuid.uuid.toString(), bytes.json()) }
        emit(
            "deviceFound",
            JSONObject().put("id", id).put("name", name ?: JSONObject.NULL).put("rssi", result.rssi)
                .put("serviceData", serviceData),
        )
    }

    // ================================================================================================
    // Connections
    // ================================================================================================

    private enum class State { CONNECTING, CONNECTED }

    private sealed class Op(val reply: Reply, val c: BluetoothGattCharacteristic) {
        class Read(reply: Reply, c: BluetoothGattCharacteristic) : Op(reply, c)
        class Write(reply: Reply, c: BluetoothGattCharacteristic, val value: ByteArray, val noResponse: Boolean) : Op(reply, c)
        class Notify(reply: Reply, c: BluetoothGattCharacteristic) : Op(reply, c)
    }

    private inner class Session(val id: String) {
        var state = State.CONNECTING
        var gatt: BluetoothGatt? = null
        val connecting = mutableListOf<Reply>()
        val queue = ArrayDeque<Op>()
        var active: Op? = null
        val stuck = Runnable { drop(this, "Bluetooth stopped answering.") }

        /** Re-arms the stuck guard: it only fires if NOTHING has come back for [STUCK_MS]. */
        fun alive() {
            main.removeCallbacks(stuck)
            if (state == State.CONNECTING || active != null) main.postDelayed(stuck, STUCK_MS)
        }

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
                main.post {
                    if (sessions[id] !== this@Session) return@post
                    if (status != BluetoothGatt.GATT_SUCCESS || newState != BluetoothProfile.STATE_CONNECTED) {
                        drop(this@Session, "The thermostat disconnected (status $status).")
                    } else if (!g.discoverServices()) {
                        drop(this@Session, "Android could not read the thermostat's services.")
                    }
                }
            }

            override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
                main.post {
                    if (sessions[id] !== this@Session || state != State.CONNECTING) return@post
                    if (status != BluetoothGatt.GATT_SUCCESS) {
                        drop(this@Session, "Android could not read the thermostat's services (status $status).")
                        return@post
                    }
                    state = State.CONNECTED
                    alive()
                    connecting.forEach { it(Result.success(null)) }
                    connecting.clear()
                    emit("connectionState", JSONObject().put("deviceId", id).put("state", "connected"))
                    reconcileScan()
                }
            }

            @Deprecated("Android 13 adds the overload with the value.")
            override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
                @Suppress("DEPRECATION") val value = c.value?.copyOf() ?: byteArrayOf()
                main.post { finish(this@Session, status) { value.json() } }
            }

            override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray, status: Int) {
                val copy = value.copyOf()
                main.post { finish(this@Session, status) { copy.json() } }
            }

            override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) {
                main.post { finish(this@Session, status) { null } }
            }

            override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
                main.post { finish(this@Session, status) { null } }
            }

            @Deprecated("Android 13 adds the overload with the value.")
            override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
                @Suppress("DEPRECATION") val value = c.value?.copyOf() ?: byteArrayOf()
                main.post { notified(c, value) }
            }

            override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) {
                val copy = value.copyOf()
                main.post { notified(c, copy) }
            }

            private fun notified(c: BluetoothGattCharacteristic, value: ByteArray) {
                if (sessions[id] !== this@Session) return
                emit(
                    "notification",
                    JSONObject().put("deviceId", id).put("serviceUuid", c.service.uuid.toString())
                        .put("characteristicUuid", c.uuid.toString()).put("value", value.json()),
                )
            }
        }
    }

    private fun connect(id: String, reply: Reply) {
        val existing = sessions[id]
        when (existing?.state) {
            State.CONNECTED -> return reply(Result.success(null)) // Chrome resolves an open link too
            State.CONNECTING -> return run { existing.connecting += reply }
            null -> Unit
        }
        val a = adapter ?: return reply(Result.failure(IllegalStateException("This phone has no Bluetooth.")))
        if (!BluetoothAdapter.checkBluetoothAddress(id))
            return reply(Result.failure(IllegalArgumentException("'$id' is not a Bluetooth address.")))
        requestPermission { result ->
            if (result.isFailure) return@requestPermission reply(result.map { null })
            if (!a.isEnabled) return@requestPermission reply(Result.failure(IllegalStateException("Bluetooth is off.")))
            sessions[id]?.let { return@requestPermission connect(id, reply) } // asked twice while the dialog was up
            val session = Session(id)
            session.connecting += reply
            sessions[id] = session
            reconcileScan() // pauses the scan while the connection is set up
            session.alive()
            session.gatt = a.getRemoteDevice(id).connectGatt(context, false, session.callback, BluetoothDevice.TRANSPORT_LE)
            if (session.gatt == null) drop(session, "Android could not open a Bluetooth connection.")
        }
    }

    /**
     * The one way a session ends, whatever ended it: the web app, the thermostat, a failure or the
     * stuck guard. Everything waiting is answered, and `disconnected` is announced only for a link
     * that was announced as connected — Chrome fires `gattserverdisconnected` for nothing else.
     */
    private fun drop(session: Session, why: String) {
        if (sessions[session.id] !== session) return
        sessions.remove(session.id)
        main.removeCallbacks(session.stuck)
        session.gatt?.let { runCatching { it.disconnect() }; runCatching { it.close() } }
        val error = IllegalStateException(why)
        (listOfNotNull(session.active) + session.queue).forEach { it.reply(Result.failure(error)) }
        session.active = null
        session.queue.clear()
        session.connecting.forEach { it(Result.failure(error)) }
        session.connecting.clear()
        if (session.state == State.CONNECTED)
            emit("connectionState", JSONObject().put("deviceId", session.id).put("state", "disconnected"))
        reconcileScan()
    }

    // ================================================================================================
    // GATT operations
    // ================================================================================================

    /** The session for [id], which must be connected: its `gatt` is then set. */
    private fun connected(id: String): Session =
        sessions[id]?.takeIf { it.state == State.CONNECTED && it.gatt != null }
            ?: throw IllegalStateException("The thermostat is not connected.")

    private fun characteristic(session: Session, p: JSONObject): BluetoothGattCharacteristic =
        session.gatt!!.getService(uuid(p, "serviceUuid"))?.getCharacteristic(uuid(p, "characteristicUuid"))
            ?: throw IllegalArgumentException("The thermostat has no characteristic ${p.getString("characteristicUuid")}.")

    private fun enqueue(session: Session, method: String, p: JSONObject, reply: Reply) {
        val c = characteristic(session, p)
        session.queue += when (method) {
            "read" -> Op.Read(reply, c)
            "write" -> Op.Write(reply, c, p.getJSONArray("value").bytes(), p.optBoolean("withoutResponse"))
            else -> Op.Notify(reply, c)
        }
        next(session)
    }

    private fun next(session: Session) {
        if (session.active != null) return
        val g = session.gatt ?: return
        val op = session.queue.removeFirstOrNull() ?: return session.alive()
        session.active = op
        session.alive()
        val started = runCatching {
            when (op) {
                is Op.Read -> g.readCharacteristic(op.c)
                is Op.Write -> write(g, op)
                is Op.Notify -> subscribe(g, op.c)
            }
        }.getOrElse { false }
        if (!started) finish(session, GATT_REFUSED) { null }
    }

    /** The active operation came back with [status]; [value] is what it answers with. */
    private fun finish(session: Session, status: Int, value: () -> Any?) {
        if (sessions[session.id] !== session) return
        val op = session.active ?: return
        session.active = null
        op.reply(
            if (status == BluetoothGatt.GATT_SUCCESS) Result.success(value())
            else Result.failure(IllegalStateException("Bluetooth refused the operation (status $status).")),
        )
        next(session)
    }

    private fun write(g: BluetoothGatt, op: Op.Write): Boolean {
        val type = if (op.noResponse && op.c.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0)
            BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
        else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            g.writeCharacteristic(op.c, op.value, type) == BluetoothStatusCodes.SUCCESS
        } else {
            @Suppress("DEPRECATION")
            op.c.writeType = type
            @Suppress("DEPRECATION")
            op.c.value = op.value
            @Suppress("DEPRECATION")
            g.writeCharacteristic(op.c)
        }
    }

    /** Notifications on: the local switch, then the CCCD write whose callback completes the operation. */
    private fun subscribe(g: BluetoothGatt, c: BluetoothGattCharacteristic): Boolean {
        val cccd = c.getDescriptor(CCCD) ?: return false
        val value = when {
            c.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0 -> BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            c.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0 -> BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
            else -> return false
        }
        if (!g.setCharacteristicNotification(c, true)) return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            g.writeDescriptor(cccd, value) == BluetoothStatusCodes.SUCCESS
        } else {
            @Suppress("DEPRECATION")
            cccd.value = value
            @Suppress("DEPRECATION")
            g.writeDescriptor(cccd)
        }
    }

    // ================================================================================================

    private fun uuid(p: JSONObject, key: String): UUID = UUID.fromString(p.getString(key))

    private fun JSONArray?.strings() = if (this == null) emptyList() else (0 until length()).map { getString(it) }

    private fun JSONArray.bytes() = ByteArray(length()) { getInt(it).toByte() }

    private fun ByteArray.json() = JSONArray().also { a -> forEach { a.put(it.toInt() and 0xff) } }

    companion object {
        /** What scanning and connecting need: Nearby devices from Android 12, Location before it. */
        val PERMISSIONS: List<String> =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
            } else {
                listOf(Manifest.permission.ACCESS_FINE_LOCATION)
            }

        /** Frees a session whose callback never came; well past `link.ts`'s own 300 s subscribe bound. */
        private const val STUCK_MS = 330_000L
        /** Our own status for "Android would not start it"; not a real GATT status. */
        private const val GATT_REFUSED = -1
        private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }
}
