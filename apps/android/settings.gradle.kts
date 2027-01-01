pluginManagement {
    includeBuild("build-logic")
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

enableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")

rootProject.name = "fdbase-android"

include(":app")

include(":core:model")
include(":core:common")
include(":core:tone")
include(":core:toneir")
include(":core:security")
include(":core:network")
include(":core:database")
include(":core:diagnostics")
include(":core:voicecapture")

include(":feature:onboarding")
include(":feature:hub")
include(":feature:chat")
include(":feature:approvals")
include(":feature:spaces")
include(":feature:settings")
include(":feature:voicecapture")
include(":feature:kb")
include(":feature:tables")
include(":feature:calendar")
include(":feature:ontology")
include(":feature:memory")

include(":baselineprofile")
include(":benchmark")
