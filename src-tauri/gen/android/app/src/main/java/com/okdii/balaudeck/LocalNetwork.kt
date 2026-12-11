package com.okdii.balaudeck

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.lang.ref.WeakReference

/**
 * Android 17 (API 37) local network protection. With targetSdk 37, traffic to
 * LAN addresses (192.168.x / 10.x hosts, .local names, mDNS) needs the runtime
 * permission ACCESS_LOCAL_NETWORK (NEARBY_DEVICES group). Without it, a TCP
 * connect to a LAN SSH/DB/SFTP host just times out. Internet hosts are not
 * affected. The Rust side reaches this over JNI (see profiles.rs).
 */
object LocalNetwork {
  const val PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"
  private const val REQUEST_CODE = 4717
  private const val API_37 = 37

  @Volatile private var activity: WeakReference<Activity>? = null

  fun attach(a: Activity) {
    activity = WeakReference(a)
  }

  /** 0 = not applicable (Android 16 or older), 1 = granted, 2 = denied. */
  @JvmStatic
  fun status(): Int {
    if (Build.VERSION.SDK_INT < API_37) return 0
    val a = activity?.get() ?: return 0
    return if (a.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED) 1 else 2
  }

  /**
   * Show the system permission dialog. Returns 1 when it could be asked, 0 when
   * Android won't show it any more (denied twice): the caller then offers the
   * app's settings page instead.
   */
  @JvmStatic
  fun request(): Int {
    if (Build.VERSION.SDK_INT < API_37) return 1
    val a = activity?.get() ?: return 0
    val denied = a.getSharedPreferences("localnet", Activity.MODE_PRIVATE).getBoolean("asked", false) &&
      !a.shouldShowRequestPermissionRationale(PERMISSION)
    if (denied) return 0
    a.getSharedPreferences("localnet", Activity.MODE_PRIVATE).edit().putBoolean("asked", true).apply()
    a.runOnUiThread { a.requestPermissions(arrayOf(PERMISSION), REQUEST_CODE) }
    return 1
  }

  /** Open this app's page in system Settings (Permissions → Nearby devices). */
  @JvmStatic
  fun openSettings(): Int {
    val a = activity?.get() ?: return 0
    a.runOnUiThread {
      a.startActivity(
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", a.packageName, null))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
    }
    return 1
  }

  /** First launch on Android 17+: ask up front, since connecting to LAN hosts is core to the app. */
  fun askOnLaunch(a: Activity) {
    attach(a)
    if (status() == 2 && !a.getSharedPreferences("localnet", Activity.MODE_PRIVATE).getBoolean("asked", false)) {
      request()
    }
  }
}
