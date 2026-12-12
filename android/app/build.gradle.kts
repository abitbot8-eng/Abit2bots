plugins {
    id("com.android.application")
}

val appUrl = (System.getenv("ABIT_APP_URL")?.takeIf { it.isNotBlank() }
    ?: "https://abit-bots.ai.studio")

val devUrl = (System.getenv("ABIT_DEV_URL")?.takeIf { it.isNotBlank() }
    ?: "https://ais-dev-dpdjifq7bo2yxegecxnxp4-319115758666.asia-southeast1.run.app")

android {
    namespace = "com.abitffyt.guildbots"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.abitffyt.guildbots"
        minSdk = 24
        targetSdk = 35
        versionCode = 5
        versionName = "2.4.0"
        buildConfigField("String", "APP_URL", "\"$appUrl\"")
        buildConfigField("String", "DEV_URL", "\"$devUrl\"")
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
    implementation(platform("org.jetbrains.kotlin:kotlin-bom:1.8.22"))
    constraints {
        implementation("org.jetbrains.kotlin:kotlin-stdlib-jdk7:1.8.22") {
            because("kotlin-stdlib-jdk7 is merged into kotlin-stdlib 1.8+")
        }
        implementation("org.jetbrains.kotlin:kotlin-stdlib-jdk8:1.8.22") {
            because("kotlin-stdlib-jdk8 is merged into kotlin-stdlib 1.8+")
        }
    }
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.core:core:1.15.0")
    implementation("androidx.activity:activity:1.9.3")
}
