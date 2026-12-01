# JNA looks up Java members through JNI. UniFFI structure fields, callbacks and
# library method names must match the generated native ABI.
-keep class com.sun.jna.** { *; }
-keep class zoo.crypto.ffi.** { *; }

# Shizuku constructs the installer in its own process. Keep the AIDL name used
# for the Binder descriptor check.
-keep class zoo.android.update.UpdateInstallerService { *; }
-keepnames interface zoo.android.update.IUpdateInstaller

# JNA includes desktop window-handle helpers that Android never calls.
-dontwarn java.awt.Component
-dontwarn java.awt.GraphicsEnvironment
-dontwarn java.awt.HeadlessException
-dontwarn java.awt.Window

# The packaged phone engine calls this bridge through WebView.
-keepclassmembers class zoo.android.phone.PhoneJavascriptBridge {
    @android.webkit.JavascriptInterface <methods>;
}
