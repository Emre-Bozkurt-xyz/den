plugins {
    id("com.android.application")
}

android {
    namespace = "com.emsplace.den"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.emsplace.den"
        // Android 10. Chrome's reduced user agent hides the owner's real
        // version, so start low; nothing here needs newer than 29.
        minSdk = 29
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        debug {
            // A debug build is its own app, so it installs next to a release one.
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
        }
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.webkit:webkit:1.18.0")
}
