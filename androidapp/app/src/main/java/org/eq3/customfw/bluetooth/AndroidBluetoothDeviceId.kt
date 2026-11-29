package org.eq3.customfw.bluetooth

import java.security.MessageDigest
import java.util.Locale

internal object AndroidBluetoothDeviceId {
    fun fromAddress(address: String): String {
        val trimmed = address.trim()
        require(trimmed.all { it.isHexDigit() || it == ':' || it == '-' }) {
            "The Bluetooth address is invalid."
        }

        val hex = trimmed
            .filterNot { it == ':' || it == '-' }
            .uppercase(Locale.ROOT)
        require(hex.length == 12 && hex.all { it.isHexDigit() }) {
            "The Bluetooth address must contain 12 hexadecimal digits."
        }

        val canonicalAddress = hex.chunked(2).joinToString(":")
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(canonicalAddress.toByteArray(Charsets.UTF_8))
        return digest.take(16).joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
    }

    private fun Char.isHexDigit() =
        this in '0'..'9' || uppercaseChar() in 'A'..'F'
}
