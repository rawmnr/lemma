pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        if (providers.gradleProperty("onyxSdk").orNull == "true") {
            exclusiveContent {
                forRepository { maven("https://repo.boox.com/repository/maven-public/") }
                filter { includeGroup("com.onyx.android.sdk") }
            }
        }
    }
}

rootProject.name = "lemma-hardware-lab"
include(":app")
