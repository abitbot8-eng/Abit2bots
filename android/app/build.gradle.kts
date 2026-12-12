plugins {
    id("com.android.application")
}

val appUrl = (System.getenv("ABIT_APP_URL")?.takeIf { it.isNotBlank() }
    ?: "https://ais-pre-idvvb2lgkdreokesrgbvbd-901102721053.asia-northeast1.run.app")

android {
    namespace = "com.abitffyt.guildbots"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.abitffyt.guildbots"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "2.0.0"
        buildConfigField("String", "APP_URL", "\"$appUrl\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core:1.15.0")
    implementation("androidx.activity:activity:1.9.3")
}
