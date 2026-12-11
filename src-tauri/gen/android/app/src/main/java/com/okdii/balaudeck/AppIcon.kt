package com.okdii.balaudeck

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import java.lang.ref.WeakReference

/**
 * Supporter app icons. Each icon is an <activity-alias> of BalauActivity in the
 * manifest; exactly one is enabled. Index order must match ICON_IDS in
 * src-tauri/src/appicon.rs. Reached from Rust over JNI (see profiles.rs).
 */
object AppIcon {
  private const val PKG = "com.okdii.balaudeck"
  private val ALIASES = arrayOf("MainActivity", "IconGold", "IconMidnight", "IconLight", "IconMono")

  @Volatile private var ctx: WeakReference<Context>? = null

  fun attach(a: Activity) {
    ctx = WeakReference(a.applicationContext)
  }

  private fun component(c: Context, i: Int) = ComponentName(c.packageName, "$PKG.${ALIASES[i]}")

  private fun isEnabled(c: Context, i: Int): Boolean =
    when (c.packageManager.getComponentEnabledSetting(component(c, i))) {
      PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
      PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> i == 0 // manifest default
      else -> false
    }

  /** Index of the enabled launcher alias (0 = default icon). */
  @JvmStatic
  fun current(): Int {
    val c = ctx?.get() ?: return 0
    for (i in ALIASES.indices.reversed()) if (i != 0 && isEnabled(c, i)) return i
    return 0
  }

  /** Switch the launcher icon. Returns 1 on success, 0 if unknown/unavailable. */
  @JvmStatic
  fun set(index: Int): Int {
    if (index !in ALIASES.indices) return 0
    val c = ctx?.get() ?: return 0
    val pm = c.packageManager
    // Enable the new one first so there is never a moment with no launcher entry.
    pm.setComponentEnabledSetting(
      component(c, index), PackageManager.COMPONENT_ENABLED_STATE_ENABLED, PackageManager.DONT_KILL_APP
    )
    for (i in ALIASES.indices) if (i != index && isEnabled(c, i)) {
      pm.setComponentEnabledSetting(
        component(c, i), PackageManager.COMPONENT_ENABLED_STATE_DISABLED, PackageManager.DONT_KILL_APP
      )
    }
    return 1
  }
}
