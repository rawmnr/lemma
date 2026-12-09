pluginManagement {
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        if (providers.gradleProperty("onyxSdk").orNull == "true") {
            exclusiveContent {
                forRepository { maven("https://repo.boox.com/repository/maven-public/") }
                filter { includeGroup("com.onyx.android.sdk") }
            }
        }
        if (providers.gradleProperty("onyxSdk").orNull == "true") {
            exclusiveContent {
                forRepository { maven("https://repo.boox.com/repository/proxy-public/") }
                filter {
                    includeGroup("pub.devrel")
                    includeGroup("com.tencent")
                    includeGroup("com.jakewharton.hugo.fix")
                }
            }
        }
    }
}

rootProject.name = "lemma-hardware-lab"
include(":app")
include(":reader")
