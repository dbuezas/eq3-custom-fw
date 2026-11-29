package org.eq3.customfw

import android.app.Activity
import android.os.Bundle
import android.view.Gravity
import android.widget.TextView

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        setContentView(
            TextView(this).apply {
                text = getString(R.string.scaffold_message)
                textSize = 20f
                gravity = Gravity.CENTER
                setPadding(32, 32, 32, 32)
            },
        )
    }
}
