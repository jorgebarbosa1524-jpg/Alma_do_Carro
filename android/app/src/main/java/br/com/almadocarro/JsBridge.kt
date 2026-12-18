package br.com.almadocarro

import android.os.Build
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.util.concurrent.Executors

/** Métodos chamados pelo painel (alma-android.js) como `AlmaAndroid.xxx(...)`. */
class JsBridge {
    private val io = Executors.newSingleThreadExecutor()

    /* ---------------- voz: fala ---------------- */

    @JavascriptInterface
    fun ttsVoices(): String = Alma.tts.voicesJson()

    @JavascriptInterface
    fun ttsSpeak(id: String, text: String, lang: String, voiceName: String, rate: Float, pitch: Float, volume: Float) {
        Alma.main.post { Alma.tts.speak(id, text, lang, voiceName, rate, pitch, volume) }
    }

    /** Abre um link em outro app (ex.: Waze com a rota). Liga a bolinha do Bolt por cima. */
    @JavascriptInterface
    fun openExternal(url: String): Boolean {
        val ctx = Alma.activity ?: Alma.app
        return try {
            val uri = android.net.Uri.parse(url)
            val waze = url.contains("waze.com") || url.startsWith("waze:")
            var intent = android.content.Intent(android.content.Intent.ACTION_VIEW, uri).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            if (waze) {
                // Waze instalado: abre direto nele; senão vai pela loja / navegador.
                val has = try { ctx.packageManager.getPackageInfo("com.waze", 0); true } catch (_: Throwable) { false }
                if (has) intent.setPackage("com.waze")
                else intent = android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse("market://details?id=com.waze")).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                Bubble.armed = has
            }
            Alma.main.post { try { ctx.startActivity(intent) } catch (e: Throwable) { android.util.Log.w(Alma.TAG, "Não abriu $url", e) } }
            true
        } catch (e: Throwable) {
            false
        }
    }

    /** Voz do Gemini: toca o áudio e avisa o JS quando terminar. */
    @JavascriptInterface
    fun playPcm(cb: String, b64: String, rate: Int) {
        Thread({
            val ok = try { PcmPlayer.play(b64, if (rate in 8000..48000) rate else 24000) } catch (_: Throwable) { false }
            resolve(cb, true, if (ok) "done" else "stopped")
        }, "alma-pcm").apply { isDaemon = true }.start()
    }

    @JavascriptInterface
    fun stopPcm() = PcmPlayer.stop()

    /* ---------- mini player ---------- */
    @JavascriptInterface fun mediaState(): String = try { Media.state() } catch (_: Throwable) { "{}" }
    @JavascriptInterface fun mediaCmd(cmd: String) { try { Media.command(cmd) } catch (_: Throwable) { } }
    @JavascriptInterface fun mediaApps(): String = try { Media.apps() } catch (_: Throwable) { "[]" }
    @JavascriptInterface fun mediaLaunch(pkg: String): Boolean = Media.launch(pkg)
    @JavascriptInterface fun mediaRequestAccess() = Media.requestAccess()
    @JavascriptInterface fun mediaPlaySearch(app: String, q: String): String = try { Media.playSearch(app, q) } catch (_: Throwable) { "erro" }
    @JavascriptInterface fun mediaVideo(q: String): Boolean = Media.video(q)

    /* ---------- jornada (12 min sem comunicação = fim) ---------- */
    @JavascriptInterface fun obdValid() = Journey.valid()
    @JavascriptInterface fun obdSinceValidMs(): Long = Journey.sinceValidMs()
    @JavascriptInterface fun journeyOpen(open: Boolean) = Journey.setOpen(open)
    @JavascriptInterface fun journeyEnded() = Journey.ended()
    /** O Bolt está na tela (celular ou multimídia)? */
    /** O painel terminou de salvar no encerramento central (edição EcoSport). */
    @JavascriptInterface fun shutdownReady() = Edition.shutdownReady()
    /** Nome da edição: "completa" ou "ecosport". */
    @JavascriptInterface fun edition(): String = Edition.NAME
    @JavascriptInterface fun appVisible(): Boolean = Alma.activityVisible || Alma.carVisible

    @JavascriptInterface fun aaEnabled(): Boolean = Edition.aaEnabled()
    @JavascriptInterface fun setAaEnabled(on: Boolean) = Edition.setAaEnabled(on)

    /** Qual APK é este: renegade, jeepauto, ecosport ou civic. */
    @JavascriptInterface fun flavor(): String = BuildConfig.FLAVOR
    @JavascriptInterface fun carKeyboard(): Boolean = Edition.carKeyboard()

    /** "Abrir o Bolt quando a central ligar" (só Jeep e EcoSport). */
    @JavascriptInterface fun autoOpen(): Boolean = Edition.autoOpen()
    @JavascriptInterface fun setAutoOpen(on: Boolean) = Edition.setAutoOpen(on)
    @JavascriptInterface fun canAutoOpen(): Boolean = Edition.canAutoOpen()
    /** Abre a tela da permissão "Exibir sobre outros apps" do Bolt. */
    @JavascriptInterface fun askOverlay() {
        Alma.main.post {
            try {
                (Alma.activity ?: Alma.app).startActivity(
                    android.content.Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, android.net.Uri.parse("package:" + Alma.app.packageName))
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            } catch (_: Throwable) { }
        }
    }

    /** Abre a tela de internet (Wi-Fi) do aparelho. */
    @JavascriptInterface fun openInternet() {
        Alma.main.post {
            val ctx = Alma.activity ?: Alma.app
            val i = if (android.os.Build.VERSION.SDK_INT >= 29) android.content.Intent(android.provider.Settings.Panel.ACTION_INTERNET_CONNECTIVITY)
                else android.content.Intent(android.provider.Settings.ACTION_WIFI_SETTINGS)
            try { ctx.startActivity(i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Throwable) {
                try { ctx.startActivity(android.content.Intent(android.provider.Settings.ACTION_WIFI_SETTINGS).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Throwable) { }
            }
        }
    }

    /** Há internet de verdade agora (rede validada)? */
    @JavascriptInterface fun hasInternet(): Boolean = try {
        val cm = Alma.app.getSystemService(android.net.ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        caps?.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    } catch (_: Throwable) { true }

    /** Botão "Encerrar" do painel. */
    @JavascriptInterface
    fun quitApp() = Alma.quit()

    @JavascriptInterface
    fun ttsCancel() {
        Alma.main.post { Alma.tts.cancel() }
    }

    /* ---------------- voz: escuta ---------------- */

    @JavascriptInterface
    fun sttStart(id: String, lang: String, partial: Boolean, wake: String, continuous: Boolean) {
        Alma.main.post { Alma.stt.start(id, lang, partial, wake, continuous) }
    }

    @JavascriptInterface
    fun sttStop(id: String) {
        Alma.main.post { Alma.stt.stop(id) }
    }

    @JavascriptInterface
    fun sttAbort(id: String) {
        Alma.main.post { Alma.stt.abort(id) }
    }

    @JavascriptInterface
    fun wakeHeard() = Alma.onWakeHeard()

    @JavascriptInterface
    fun voiceInfo(): String = JSONObject()
        .put("version", BuildConfig.VERSION_NAME)
        .put("escuta", Alma.stt.engineName)
        .put("fala", Alma.tts.describe())
        .toString()

    /* ---------------- avisos para a tela do carro ---------------- */

    @JavascriptInterface
    fun assistantMessage(text: String) {
        if (text.isBlank()) return
        Alma.main.post {
            if (Alma.carConnected && !Alma.carVisible) Edition.carNotify("Bolt", text, false)
        }
    }

    @JavascriptInterface
    fun alertRaised(level: String, title: String, message: String) {
        Alma.main.post {
            if (Alma.carConnected && !Alma.carVisible) {
                Edition.carNotify(title.ifBlank { "Alerta" }, message, level == "critical")
            }
        }
    }

    @JavascriptInterface
    fun webReady() {
        Alma.main.post { AlmaService.startIfAllowed(Alma.app) }
    }

    /* ---------------- OBD2 (contrato window.BoltNative do projeto) ---------------- */

    @JavascriptInterface
    fun capabilities(): String = JSONObject()
        .put("bluetoothClassic", true)
        .put("bluetoothLE", true)
        .put("wifi", true)
        .put("gps", true)
        .put("microphone", true)
        .put("platform", "android")
        .put("sdk", Build.VERSION.SDK_INT)
        .toString()

    @JavascriptInterface
    fun obdLast(mode: String): String = Alma.obd.last(mode)

    @JavascriptInterface
    fun obdList(cb: String, mode: String) = run(cb) { Alma.obd.list(mode).toString() }

    @JavascriptInterface
    fun obdConnect(cb: String, mode: String, address: String) = run(cb) { Alma.obd.connect(mode, address); null }

    @JavascriptInterface
    fun obdLastAny(): String = Alma.obd.lastAny()

    @JavascriptInterface
    fun obdForget() = Alma.obd.forget()

    /** Há cabo OBD2 USB ligado agora? (para conectar assim que plugar) */
    @JavascriptInterface
    fun obdUsbPresent(): Boolean = try { Alma.obd.usbPresent() } catch (_: Throwable) { false }

    @JavascriptInterface
    fun obdWrite(cb: String, text: String) = run(cb) { Alma.obd.write(text); null }

    @JavascriptInterface
    fun obdDisconnect(cb: String) = run(cb) { Alma.obd.disconnect(); null }

    private fun run(cb: String, block: () -> String?) {
        io.execute {
            try {
                val out = block()
                resolve(cb, true, out)
            } catch (e: Throwable) {
                resolve(cb, false, JSONObject.quote(e.message ?: e.javaClass.simpleName))
            }
        }
    }

    private fun resolve(cb: String, ok: Boolean, json: String?) {
        val payload = if (json == null) "null" else JSONObject.quote(json)
        Alma.js("window.__almaNative&&__almaNative.cb(${JSONObject.quote(cb)},$ok,$payload)")
    }
}
