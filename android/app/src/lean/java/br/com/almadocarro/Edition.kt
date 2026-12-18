package br.com.almadocarro

import android.app.Application
import android.app.Service
import android.os.SystemClock
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Edição enxuta: Jeep Renegade (Jorge) e EcoSport/Saveiro (Jean).
 * O Civic continua com a edição completa (src/full).
 *
 * Diferenças para a edição completa:
 *  - sem Android Auto / tela do carro (nada a inicializar, nada a notificar na multimídia);
 *  - processador acordado (wake lock) só enquanto há sessão de monitoramento, nunca "por estar aberto";
 *  - UMA rotina central de encerramento, usada pelo botão ENCERRAR da notificação, pelo Encerrar do app
 *    e pelo fim automático da jornada (12 min sem comunicação válida). Ela:
 *      1. pede ao painel para finalizar e salvar a jornada (espera a confirmação, no máximo 6 s);
 *      2. solta o OBD2 e cancela as reconexões;
 *      3. para voz, microfone, GPS e áudio; devolve o foco de áudio;
 *      4. pausa o painel (timers do JavaScript parados: nada roda escondido);
 *      5. para o serviço em primeiro plano (some a notificação, sai o wake lock);
 *      6. fecha a tela e tira o Bolt dos recentes.
 *    Não mata o processo (sem killProcess/System.exit): o Android recolhe quando quiser, e na
 *    próxima abertura manual o Bolt retoma do zero, sem reconectar sozinho antes disso.
 */
object Edition {
    /** "renegade" ou "ecosport" (o JavaScript usa para saber que não há Android Auto). */
    val NAME: String get() = BuildConfig.FLAVOR

    /** Nesta edição o wake lock acompanha a sessão (dados do carro / jornada), não o serviço. */
    const val WAKE_WITH_SERVICE = false

    private val shutting = AtomicBoolean(false)
    @Volatile private var closed = false
    @Volatile private var readyCb: (() -> Unit)? = null

    fun initCar(application: Application) { AutoOpen.watchScreen(application) }
    fun autoOpen(): Boolean = AutoOpen.enabled(Alma.app)
    fun setAutoOpen(on: Boolean) = AutoOpen.set(Alma.app, on)
    fun canAutoOpen(): Boolean = AutoOpen.canOpen(Alma.app)
    fun createChannels(application: Application) {}
    fun carNotify(title: String, text: String, critical: Boolean) {}

    /** Não há Android Auto nesta edição. */
    fun aaEnabled(): Boolean = false
    fun carKeyboard(): Boolean = false
    fun setAaEnabled(on: Boolean) {}

    /** Encerrar pelo app (menu / comando de voz). */
    fun quit() = shutdown("manual")

    /** Botão ENCERRAR da notificação. */
    fun stopFromNotification(service: Service) = shutdown("manual")

    /** Fim automático: 12 minutos sem comunicação válida com o carro (a jornada já foi salva). */
    fun journeyEnded() = shutdown("auto")

    /** O vigia nativo desistiu de esperar o painel (página parada): encerra direto. */
    fun watchdogStop() {
        if (shutting.compareAndSet(false, true)) Alma.main.post { finish("vigia") }
    }

    /** Há comunicação real com o carro ou jornada aberta: segura o processador enquanto for preciso. */
    fun sessionActive() {
        if (!closed && !shutting.get()) AlmaService.holdWake(true)
    }

    /** O painel confirmou que salvou tudo (chamado pelo JS). */
    fun shutdownReady() {
        val cb = readyCb ?: return
        readyCb = null
        Alma.main.post(cb)
    }

    /** O motorista abriu o Bolt de novo: o painel volta a rodar. */
    fun appOpened() {
        if (closed) {
            closed = false
            Alma.web.resume()
            Log.i(Alma.TAG, "Bolt aberto de novo depois do encerramento")
        }
    }

    val isClosed: Boolean get() = closed

    fun shutdown(reason: String) {
        if (!shutting.compareAndSet(false, true)) {
            Log.i(Alma.TAG, "Encerramento ($reason) ignorado: já em andamento")
            return
        }
        Log.i(Alma.TAG, "Encerrando a sessão do Bolt ($reason)")
        Alma.main.post {
            val started = SystemClock.elapsedRealtime()
            var done = false
            val go = {
                if (!done) {
                    done = true
                    Log.i(Alma.TAG, "Painel respondeu em ${SystemClock.elapsedRealtime() - started} ms")
                    finish(reason)
                }
            }
            readyCb = go
            // 1. o painel finaliza a jornada, salva e responde (AlmaAndroid.shutdownReady)
            Alma.web.eval("window.__almaNative&&__almaNative.shutdown?__almaNative.shutdown(${q(reason)}):AlmaAndroid.shutdownReady()")
            // sem resposta em 6 s (página parada): segue; a gravação a cada 15 s já guardou a jornada
            Alma.main.postDelayed({ readyCb = null; go() }, 6000)
        }
    }

    private fun finish(reason: String) {
        try {
            Journey.markClosed()
            // 2. OBD2: fecha o socket RFCOMM fora da thread principal
            Thread({ try { Alma.obd.disconnect() } catch (_: Throwable) { } }, "alma-obd-close").start()
            // 3. voz, microfone, áudio
            try { PcmPlayer.stop() } catch (_: Throwable) { }
            try { Alma.tts.cancel() } catch (_: Throwable) { }
            try { Alma.beep.unmuteNow(); Alma.beep.ensureMediaAudible() } catch (_: Throwable) { }
            try { Alma.focus.releaseNow(FocusManager.SPEAK); Alma.focus.releaseNow(FocusManager.LISTEN) } catch (_: Throwable) { }
            try { Bubble.armed = false; Bubble.hide() } catch (_: Throwable) { }
            // 4. painel pausado (timers do JS parados)
            try { Alma.web.pause() } catch (_: Throwable) { }
            closed = true
            // 5. serviço em primeiro plano: sai a notificação e o wake lock
            AlmaService.stop(Alma.app)
            AlmaService.holdWake(false)
            // 6. tela fechada e fora dos recentes
            try { Alma.activity?.finishAndRemoveTask() } catch (_: Throwable) { }
            Log.i(Alma.TAG, "Sessão encerrada ($reason)")
        } finally {
            shutting.set(false)
        }
    }

    private fun q(s: String) = org.json.JSONObject.quote(s)
}
