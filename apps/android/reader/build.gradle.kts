import java.util.Properties

plugins {

    id("com.android.application") version "8.9.2"

    id("org.jetbrains.kotlin.android") version "2.1.21"

}

val onyxSdk = providers.gradleProperty("onyxSdk").orNull == "true"

if (onyxSdk) layout.buildDirectory.set(layout.projectDirectory.dir("build/onyx"))

// Debug-only hardware-validation prefill. Values are read from the gitignored
// `prefill.local` next to settings.gradle.kts (root .gitignore `*.local`) and
// baked into DEBUG builds only — release compiles them as empty strings, and
// CI never has the file, so no credential can leak into artifacts or the repo.
val prefillProps = Properties()
rootProject.file("prefill.local").takeIf { it.exists() }?.inputStream()?.use { prefillProps.load(it) }

fun prefillConfigField(name: String): String {
    val v = prefillProps.getProperty(name, "")
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    return "\"$v\""
}

android.sourceSets.named("main") {

    // Reuse the Hardware Lab ink engine verbatim (model, capture lifecycle,
    // persistence, codec, overlay view, ONYX adapter). Only the lab's own
    // entry points are excluded; the reader supplies its own shell. The
    // baseline/ONYX switch mirrors :app so the same adapter sources compile.
    java.srcDir("../app/src/main/java")
    java.srcDir(if (onyxSdk) "../app/src/onyx/java" else "../app/src/baseline/java")
    java.exclude("org/lemma/hardwarelab/MainActivity.kt")
    java.exclude("org/lemma/hardwarelab/LabApplication.kt")
    if (onyxSdk) {

        // Reader-side ONYX process init (hidden-API exemptions before TouchHelper).
        java.srcDir("src/onyx/java")
    }
}

android {

    namespace = "org.lemma.app"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {

        applicationId = "org.lemma.app"

        if (onyxSdk) applicationIdSuffix = ".onyx"

        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        manifestPlaceholders["appLabel"] = if (onyxSdk) "LEMMA READER ONYX" else "LEMMA READER"
        manifestPlaceholders["appClass"] =
            if (onyxSdk) "org.lemma.app.OnyxReaderApplication" else "android.app.Application"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        debug {
            buildConfigField("String", "LEMMA_PREFILL_SERVER_URL", prefillConfigField("serverUrl"))
            buildConfigField("String", "LEMMA_PREFILL_EMAIL", prefillConfigField("email"))
            buildConfigField("String", "LEMMA_PREFILL_PASSWORD", prefillConfigField("password"))
        }
        release {
            // Prefill is debug-only by construction: release never embeds it.
            buildConfigField("String", "LEMMA_PREFILL_SERVER_URL", "\"\"")
            buildConfigField("String", "LEMMA_PREFILL_EMAIL", "\"\"")
            buildConfigField("String", "LEMMA_PREFILL_PASSWORD", "\"\"")
        }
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

dependencies {

    if (onyxSdk) {

        implementation("com.onyx.android.sdk:onyxsdk-pen:1.5.4.4")
        implementation("com.onyx.android.sdk:onyxsdk-device:1.3.5.3")
        implementation("org.lsposed.hiddenapibypass:hiddenapibypass:4.3")
        implementation("androidx.vectordrawable:vectordrawable:1.2.0")
        implementation("androidx.vectordrawable:vectordrawable-animated:1.2.0")
        configurations.configureEach { exclude(group = "com.android.support") }
    }
    implementation("androidx.webkit:webkit:1.16.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250107")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("junit:junit:4.13.2")
}
