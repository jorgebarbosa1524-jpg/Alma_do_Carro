package br.com.almadocarro

import android.app.Application
import android.app.Service
import android.content.Intent
import android.util.Log
import androidx.car.app.connection.CarConnection
import androidx.core.app.ServiceCompat
import br.com.almadocarro.car.CarNotifier

/**
 * Edição completa (hoje só o Honda Civic do Gabriel).
 * Este arquivo só reúne, sem mudar nada, o comportamento que antes ficava espalhado em
 * Alma.kt, AlmaService.kt e Journey.kt: Android Auto, botão Encerrar e fim da jornada.
 * Jeep e EcoSport usam a edição enxuta (src/lean/Edition.kt).
 */
object Edition {
    const val NAME = "completa"

    /** Mantém o processador acordado enquanto o serviço roda (comportamento de sempre). */
    const val WAKE_WITH_SERVICE = true

    fun initCar(application: Application) {
        try {
            CarConnection(application).type.observeForever { type ->
                // Android Auto desligado nas configurações: o Bolt ignora o carro "conectado"
                // (no celular do Jean aparecia a tela preta "aberto na multimídia" sem multimídia).
                Alma.carConnected = (type == CarConnection.CONNECTION_TYPE_PROJECTION ||
                    type == CarConnection.CONNECTION_TYPE_NATIVE) && Alma.web.aaEnabled()
            }
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "CarConnection indisponível", e)
        }
    }

    fun createChannels(application: Application) {
        CarNotifier.createChannel(application)
    }

    fun carNotify(title: String, text: String, critical: Boolean) {
        CarNotifier.notify(Alma.app, title, text, critical)
    }

    /** Botão "Encerrar" do app: para tudo e fecha o app (igual às versões anteriores). */
    fun quit() {
        Alma.main.post {
            try { Alma.web.eval("try{__alma.nav&&__alma.nav.cancel({silent:true});__alma.nav&&__alma.nav.stopGps();__alma.voice.setConvo&&__alma.voice.setConvo(false);__alma.voice.stopListening();__alma.voice.cancelSpeech()}catch(e){}") } catch (_: Throwable) { }
            try { PcmPlayer.stop() } catch (_: Throwable) { }
            try { Alma.tts.cancel() } catch (_: Throwable) { }
            try { Alma.beep.unmuteNow(); Alma.beep.ensureMediaAudible() } catch (_: Throwable) { }
            // devolve o som para o rádio/Spotify (larga o foco de áudio na hora)
            try { Alma.focus.releaseNow(FocusManager.SPEAK); Alma.focus.releaseNow(FocusManager.LISTEN) } catch (_: Throwable) { }
            try { Bubble.armed = false; Bubble.hide() } catch (_: Throwable) { }
            Thread { try { Alma.obd.disconnect() } catch (_: Throwable) { } }.start()
            try { Alma.app.stopService(Intent(Alma.app, AlmaService::class.java)) } catch (_: Throwable) { }
            try { (Alma.activity)?.finishAndRemoveTask() } catch (_: Throwable) { }
            // encerra o processo (o painel web parava de rodar só assim: GPS e falas param na hora)
            Alma.main.postDelayed({ android.os.Process.killProcess(android.os.Process.myPid()) }, 900)
        }
    }

    /** Botão "Encerrar" da notificação (igual às versões anteriores). */
    fun stopFromNotification(service: Service) {
        quit()
        Alma.beep.unmuteNow()
        Alma.beep.ensureMediaAudible()
        Alma.obd.disconnect()
        Alma.web.eval("try{__alma.voice.stopListening()}catch(e){}")
        ServiceCompat.stopForeground(service, ServiceCompat.STOP_FOREGROUND_REMOVE)
        service.stopSelf()
    }

    /** O painel encerrou a jornada (viagem salva): para o serviço e tira a notificação. */
    fun journeyEnded() {
        Alma.main.post {
            try { Bubble.armed = false; Bubble.hide() } catch (_: Throwable) { }
            try { Alma.focus.releaseNow(FocusManager.SPEAK); Alma.focus.releaseNow(FocusManager.LISTEN) } catch (_: Throwable) { }
            AlmaService.stop(Alma.app)
        }
    }

    /** Vigia nativo: 12 min + folga sem resposta do painel → só para o serviço. */
    fun watchdogStop() {}

    /** Primeira resposta válida do carro / jornada aberta (sem efeito nesta edição). */
    fun sessionActive() {}

    /** O Bolt voltou para a tela (sem efeito nesta edição). */
    fun appOpened() {}

    /** Abrir sozinho com a central: só nas edições Jeep e EcoSport. */
    fun autoOpen(): Boolean = false
    fun setAutoOpen(on: Boolean) {}
    fun canAutoOpen(): Boolean = false

    fun aaEnabled(): Boolean = Alma.web.aaEnabled()

    /** Jeep Auto (2.9.9): abre o teclado do próprio Android Auto para digitar o destino do mapa. */
    @Volatile var carKeyboardOpener: (() -> Unit)? = null
    fun carKeyboard(): Boolean {
        if (BuildConfig.FLAVOR != "jeepauto") return false
        val open = carKeyboardOpener ?: return false
        Alma.main.post { try { open() } catch (_: Throwable) { } }
        return true
    }
    fun setAaEnabled(on: Boolean) {
        Alma.app.getSharedPreferences("alma", 0).edit().putBoolean("aa_enabled", on).apply()
        if (!on) Alma.main.post { Alma.web.releaseCar() }
    }

    /** Confirmação do painel no encerramento central (só existe na edição EcoSport). */
    fun shutdownReady() {}
}
