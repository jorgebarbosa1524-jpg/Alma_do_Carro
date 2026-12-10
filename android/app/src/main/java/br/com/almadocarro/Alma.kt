package br.com.almadocarro

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.car.app.connection.CarConnection
import br.com.almadocarro.car.CarNotifier
import java.lang.ref.WeakReference

/**
 * Estado único do processo. O painel web (WebView) vive aqui, fora da Activity,
 * para continuar rodando quando o celular está em segundo plano ou a tela do carro mostra outro app.
 */
object Alma {
    const val TAG = "Alma"

    lateinit var app: Application
        private set
    val main = Handler(Looper.getMainLooper())

    val focus by lazy { FocusManager(app) }
    val beep by lazy { BeepMuter(app) }
    val tts by lazy { NativeTts(app) }
    val stt by lazy { NativeStt(app) }
    val obd by lazy { ObdBridge(app) }
    val web by lazy { WebHost(app) }

    /** A Activity registra como ligar/desligar "manter tela acesa". */
    var keepPhoneScreenOn: ((Boolean) -> Unit)? = null
    @Volatile var activityVisible = false
    @Volatile var carVisible = false
    @Volatile var carConnected = false
    private var activityRef: WeakReference<Activity>? = null

    var activity: Activity?
        get() = activityRef?.get()
        set(value) { activityRef = if (value == null) null else WeakReference(value) }

    fun init(application: Application) {
        app = application
        main.post { beep }
        // Versões 1.1.x podiam deixar o volume de mídia no mudo: devolve o som (é por ele que o Bolt fala).
        try {
            val am = application.getSystemService(android.media.AudioManager::class.java)
            if (am.isStreamMute(android.media.AudioManager.STREAM_MUSIC)) {
                am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC, android.media.AudioManager.ADJUST_UNMUTE, 0)
            }
        } catch (_: Throwable) {
        }
        try {
            CarConnection(application).type.observeForever { type ->
                // Android Auto desligado nas configurações: o Bolt ignora o carro "conectado"
                // (no celular do Jean aparecia a tela preta "aberto na multimídia" sem multimídia).
                carConnected = (type == CarConnection.CONNECTION_TYPE_PROJECTION ||
                    type == CarConnection.CONNECTION_TYPE_NATIVE) && web.aaEnabled()
            }
        } catch (e: Throwable) {
            Log.w(TAG, "CarConnection indisponível", e)
        }
    }

    /** Executa JavaScript no painel (sempre na thread principal). */
    fun js(code: String) {
        main.post { web.eval(code) }
    }

    /** Alguém disse "Bolt": dá prioridade de áudio e, se possível, traz o Bolt para a frente. */
    fun onWakeHeard(bringToFront: Boolean = true) {
        main.post {
            focus.acquire(FocusManager.LISTEN, 12_000)
            if (carConnected && !carVisible) {
                CarNotifier.notify(app, "Bolt", "Pode falar, estou ouvindo.", false)
            } else if (bringToFront && !Bubble.armed && !carConnected && !activityVisible && Settings.canDrawOverlays(app)) {
                bringToFront(app)
            }
        }
    }

    /**
     * Botão "Encerrar": para tudo de verdade (voz, microfone, GPS, OBD, bolinha, serviço)
     * e fecha o app. Na próxima vez que abrir, o Bolt começa do zero.
     */
    fun quit() {
        main.post {
            try { web.eval("try{__alma.nav&&__alma.nav.cancel({silent:true});__alma.nav&&__alma.nav.stopGps();__alma.voice.setConvo&&__alma.voice.setConvo(false);__alma.voice.stopListening();__alma.voice.cancelSpeech()}catch(e){}") } catch (_: Throwable) { }
            try { PcmPlayer.stop() } catch (_: Throwable) { }
            try { tts.cancel() } catch (_: Throwable) { }
            try { beep.unmuteNow(); beep.ensureMediaAudible() } catch (_: Throwable) { }
            // devolve o som para o rádio/Spotify (larga o foco de áudio na hora)
            try { focus.releaseNow(FocusManager.SPEAK); focus.releaseNow(FocusManager.LISTEN) } catch (_: Throwable) { }
            try { Bubble.armed = false; Bubble.hide() } catch (_: Throwable) { }
            Thread { try { obd.disconnect() } catch (_: Throwable) { } }.start()
            try { app.stopService(Intent(app, AlmaService::class.java)) } catch (_: Throwable) { }
            try { (activity)?.finishAndRemoveTask() } catch (_: Throwable) { }
            // encerra o processo (o painel web parava de rodar só assim: GPS e falas param na hora)
            main.postDelayed({ android.os.Process.killProcess(android.os.Process.myPid()) }, 900)
        }
    }

    fun bringToFront(ctx: Context) {
        try {
            ctx.startActivity(
                Intent(ctx, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
            )
        } catch (e: Throwable) {
            Log.w(TAG, "Não foi possível trazer para a frente", e)
        }
    }
}

class AlmaApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Alma.init(this)
        CarNotifier.createChannel(this)
        AlmaService.createChannel(this)
    }
}
