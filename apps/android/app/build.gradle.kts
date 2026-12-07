plugins {
    id("com.android.application") version "8.9.2"
    id("org.jetbrains.kotlin.android") version "2.1.21"
}

val onyxSdk = providers.gradleProperty("onyxSdk").orNull == "true"
if (onyxSdk) layout.buildDirectory.set(layout.projectDirectory.dir("build/onyx"))

android.sourceSets.named("main") {
    java.srcDir(if (onyxSdk) "src/onyx/java" else "src/baseline/java")
}

android {
    namespace = "org.lemma.hardwarelab"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "org.lemma.hardwarelab"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        if (onyxSdk) applicationIdSuffix = ".onyx"
        manifestPlaceholders["appLabel"] = if (onyxSdk) "LEMMA ONYX" else "LEMMA BASELINE"
        manifestPlaceholders["launcherIcon"] = if (onyxSdk) "@mipmap/ic_launcher_onyx" else "@mipmap/ic_launcher_baseline"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    if (onyxSdk) {
        packaging.jniLibs.pickFirsts += "**/libc++_shared.so"
    }
}

kotlin { jvmToolchain(17) }
if (onyxSdk) {
    configurations.configureEach { exclude(group = "com.android.support") }
}

dependencies {
    if (onyxSdk) {
        implementation("com.onyx.android.sdk:onyxsdk-pen:1.5.4.4")
        implementation("com.onyx.android.sdk:onyxsdk-device:1.3.5.3")
        implementation("org.lsposed.hiddenapibypass:hiddenapibypass:4.3")
        implementation("androidx.vectordrawable:vectordrawable:1.2.0")
        implementation("androidx.vectordrawable:vectordrawable-animated:1.2.0")
    }
    implementation("androidx.webkit:webkit:1.16.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250107")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("junit:junit:4.13.2")
}
