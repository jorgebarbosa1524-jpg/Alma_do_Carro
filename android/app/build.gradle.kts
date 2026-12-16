plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// O painel web (a pasta acima de android/) é copiado para dentro do APK a cada build.
// Assim o projeto web continua sendo o mesmo: nada dele é reescrito aqui.
val webRoot = rootProject.projectDir.parentFile
val webAssetsOut = layout.buildDirectory.dir("generated/webassets")

val copyWebApp by tasks.registering(Copy::class) {
    from(webRoot) {
        include("*.html", "*.js", "*.css", "*.svg", "*.png", "*.webp", "*.json", "*.webmanifest")
        exclude("bundle.mjs", "server.js", "tests-*.mjs", "package.json", "package-lock.json")
    }
    into(webAssetsOut.map { it.dir("www") })
}

android {
    namespace = "br.com.almadocarro"
    compileSdk = 35

    defaultConfig {
        applicationId = "br.com.almadocarro"
        minSdk = 26
        targetSdk = 35
        versionCode = 79
        versionName = "2.9.8"
    }

    signingConfigs {
        create("alma") {
            storeFile = file("alma.keystore")
            storePassword = "almadocarro"
            keyAlias = "alma"
            keyPassword = "almadocarro"
        }
    }

    // Uma versão do app por carro. Mesmo painel; muda só o perfil de fábrica (assets/native/profile.js).
    flavorDimensions += "carro"
    productFlavors {
        create("renegade") {
            dimension = "carro"
            resValue("string", "app_name", "Alma do Carro")
        }
        create("civic") {
            dimension = "carro"
            applicationIdSuffix = ".civic"
            resValue("string", "app_name", "Alma do Civic")
        }
        create("ecosport") {
            dimension = "carro"
            applicationIdSuffix = ".ecosport"
            resValue("string", "app_name", "Alma da EcoSport")
        }
        // Jeep no celular com Android Auto (instalar com Shizuku + UnknownAuto). A da central segue enxuta.
        create("jeepauto") {
            dimension = "carro"
            applicationIdSuffix = ".auto"
            resValue("string", "app_name", "Alma do Carro Auto")
        }
    }

    // Três edições:
    //  - Civic (Gabriel) = edição completa, src/full: Android Auto e OBD2 por Bluetooth clássico, BLE, Wi-Fi e USB.
    //  - Jeep (Jorge)    = edição enxuta, src/lean + src/renegade: sem Android Auto; Bluetooth clássico e cabo USB.
    //  - EcoSport (Jean) = edição enxuta, src/lean + src/ecosport: sem Android Auto; só Bluetooth clássico.
    sourceSets {
        for (ed in listOf("civic", "jeepauto")) {
            getByName(ed) {
                java.srcDir("src/full/java")
                res.srcDir("src/full/res")
                manifest.srcFile("src/full/AndroidManifest.xml")
            }
        }
        for (ed in listOf("renegade", "ecosport")) {
            getByName(ed) { java.srcDir("src/lean/java") }
        }
    }

    buildTypes {
        getByName("debug") {
            signingConfig = signingConfigs.getByName("alma")
        }
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("alma")
        }
    }

    sourceSets {
        getByName("main") {
            assets.srcDir(webAssetsOut)
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
}

tasks.named("preBuild") { dependsOn(copyWebApp) }

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.lifecycle:lifecycle-common:2.8.7")
    implementation("androidx.lifecycle:lifecycle-livedata:2.8.7")
    // Android Auto: só no Civic. Cabo USB: Civic e Jeep. A EcoSport não tem nenhum dos dois.
    add("civicImplementation", "androidx.car.app:app:1.7.0")
    add("civicImplementation", "androidx.car.app:app-projected:1.7.0")
    add("civicImplementation", "com.github.mik3y:usb-serial-for-android:3.8.1")
    add("renegadeImplementation", "com.github.mik3y:usb-serial-for-android:3.8.1")
    // Jeep com Android Auto (celular): igual ao Civic, com o perfil padrão (Jeep)
    add("jeepautoImplementation", "androidx.car.app:app:1.7.0")
    add("jeepautoImplementation", "androidx.car.app:app-projected:1.7.0")
    add("jeepautoImplementation", "com.github.mik3y:usb-serial-for-android:3.8.1")
}

// Edições enxutas: os transportes OBD2 por Bluetooth LE e Wi-Fi do painel web nem entram no APK
// (cada uma tem o seu obd-transports.js em src/<edição>/assets/www).
androidComponents {
    onVariants(selector().withFlavor("carro" to "renegade")) { v ->
        v.androidResources.ignoreAssetsPatterns.addAll(listOf("obd-ble.js", "obd-wifi.js"))
    }
    onVariants(selector().withFlavor("carro" to "ecosport")) { v ->
        v.androidResources.ignoreAssetsPatterns.addAll(listOf("obd-ble.js", "obd-wifi.js"))
    }
}
