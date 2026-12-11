# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# SecretCrypto is invoked only over JNI (no Java/Kotlin caller), so R8 would
# otherwise strip or rename it. Keep the class and all its methods — including
# the @JvmStatic encrypt/decrypt resolved by signature from native code.
-keep class com.okdii.balaudeck.SecretCrypto { *; }
# Android 17 local-network helper, reached from Rust over JNI by name.
-keep class com.okdii.balaudeck.LocalNetwork { *; }

# Supporter app-icon switcher, reached from Rust over JNI by name.
-keep class com.okdii.balaudeck.AppIcon { *; }
