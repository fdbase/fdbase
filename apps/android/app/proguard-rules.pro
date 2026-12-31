# R8 Full Mode rules for FDBase Android
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Preserve Navigation 3 FdbNavKey hierarchy, @Serializable Companions, and serializer() under R8 fullMode
-keep,includedescriptorclasses class com.fdbase.mobile.navigation.FdbNavKey { *; }
-keep,includedescriptorclasses class com.fdbase.mobile.navigation.FdbNavKey$* { *; }
-keepclassmembers class com.fdbase.mobile.navigation.FdbNavKey$*$Companion {
    *** serializer(...);
}
-keepclassmembers class * implements androidx.navigation3.runtime.NavKey {
    static *** Companion;
    *** serializer(...);
}
-keepclassmembers class * {
    @kotlinx.serialization.Serializable <fields>;
}
