plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "org.eq3.customfw"
    compileSdk = 34

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "org.eq3.customfw"
        minSdk = 23
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
}

val webAppDirectory = rootProject.file("../webapp")
val buildReactAssets by tasks.registering(Exec::class) {
    workingDir = webAppDirectory
    inputs.dir(webAppDirectory.resolve("src"))
    inputs.dir(webAppDirectory.resolve("public"))
    inputs.dir(webAppDirectory.resolve("tools"))
    inputs.files(
        webAppDirectory.resolve("index.html"),
        webAppDirectory.resolve("package.json"),
        webAppDirectory.resolve("bun.lock"),
        webAppDirectory.resolve("vite.config.ts"),
        webAppDirectory.resolve("tsconfig.json"),
        webAppDirectory.resolve("tsconfig.app.json"),
        webAppDirectory.resolve("tsconfig.node.json"),
    ).withPathSensitivity(PathSensitivity.RELATIVE)
    outputs.dir(layout.projectDirectory.dir("src/main/assets"))
    if (System.getProperty("os.name").startsWith("Windows", ignoreCase = true)) {
        commandLine("cmd", "/c", "npm run build:android")
    } else {
        commandLine("npm", "run", "build:android")
    }
}

tasks.named("preBuild").configure {
    dependsOn(buildReactAssets)
}
