package org.eq3.customfw

import android.app.Activity
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import org.eq3.customfw.bluetooth.ScanRequest
import org.eq3.customfw.bluetooth.StubBluetoothTransport

class MainActivity : Activity() {
    private val bluetooth = StubBluetoothTransport()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val message = TextView(this).apply {
            text = getString(R.string.scaffold_message)
            textSize = 20f
            gravity = Gravity.CENTER
            setPadding(32, 32, 32, 32)
        }
        val testBluetooth = Button(this).apply {
            text = getString(R.string.test_bluetooth_stub)
            setOnClickListener {
                bluetooth.startScan(
                    request = ScanRequest(),
                    onDevice = {},
                    onStarted = { result ->
                        result.exceptionOrNull()?.let { error ->
                            runOnUiThread {
                                Toast.makeText(this@MainActivity, error.message, Toast.LENGTH_SHORT)
                                    .show()
                            }
                        }
                    },
                )
            }
        }

        setContentView(
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                addView(message, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                addView(testBluetooth)
            },
        )
    }
}
