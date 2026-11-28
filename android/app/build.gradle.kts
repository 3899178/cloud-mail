plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val signingVariables = listOf(
    "CLOUD_MAIL_ANDROID_KEYSTORE", "CLOUD_MAIL_ANDROID_STORE_PASSWORD",
    "CLOUD_MAIL_ANDROID_KEY_ALIAS", "CLOUD_MAIL_ANDROID_KEY_PASSWORD",
).associateWith { providers.environmentVariable(it).orNull }
val signingConfigured = signingVariables.values.any { it != null }
if (signingConfigured) {
    require(signingVariables.values.all { !it.isNullOrBlank() }) { "Incomplete Android release signing configuration" }
}
val preview = providers.gradleProperty("cloudMailPreview").orNull == "true"
val productionOrigin = "https://mail.3899178.top"
val previewOrigin = "https://cloud-mail-web-preview.3899178.workers.dev"

android {
    namespace = "top.m3899178.cloudmail"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "top.m3899178.cloudmail"
        minSdk = 26
        targetSdk = 36
        versionCode = providers.gradleProperty("cloudMailVersionCode").orNull?.toInt() ?: 1
        versionName = providers.gradleProperty("cloudMailVersionName").orNull ?: "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { buildConfig = true }
    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            buildConfigField("String", "MAIL_ORIGIN", "\"${if (preview) previewOrigin else productionOrigin}\"")
        }
        release {
            buildConfigField("String", "MAIL_ORIGIN", "\"$productionOrigin\"")
        }
    }
    if (signingConfigured) {
        signingConfigs.create("ownedRelease") {
            storeFile = file(signingVariables.getValue("CLOUD_MAIL_ANDROID_KEYSTORE")!!)
            storePassword = signingVariables.getValue("CLOUD_MAIL_ANDROID_STORE_PASSWORD")
            keyAlias = signingVariables.getValue("CLOUD_MAIL_ANDROID_KEY_ALIAS")
            keyPassword = signingVariables.getValue("CLOUD_MAIL_ANDROID_KEY_PASSWORD")
        }
        buildTypes.getByName("release").signingConfig = signingConfigs.getByName("ownedRelease")
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.work:work-runtime:2.10.5")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
}
