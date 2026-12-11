package com.okdii.balaudeck

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class BalauActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Android 17+: LAN hosts need ACCESS_LOCAL_NETWORK (asked once here; the
    // app shows a banner with Allow / Settings if it's denied later).
    LocalNetwork.askOnLaunch(this)
    AppIcon.attach(this)
  }
}
