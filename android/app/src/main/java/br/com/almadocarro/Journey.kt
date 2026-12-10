package br.com.almadocarro

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import android.util.Log

/**
 * Jornada de condução vista pelo lado nativo.
 *
 * O painel (JS) é quem grava a viagem e decide o fim da jornada (12 minutos sem comunicação
 * válida com o carro). Aqui ficam só:
 *  - o relógio confiável: a última comunicação válida é guardada em tempo monotônico
 *    (SystemClock.elapsedRealtime) junto com o número de boots, então mudar a hora do celular
 *    não altera o prazo e o valor sobrevive se o Android encerrar o processo;
 *  - um vigia de reserva: se o painel não encerrar a jornada (página congelada), o serviço
 *    pede o encerramento e, se nada acontecer, para o serviço mesmo assim. Os dados já estão
 *    salvos (gravação a cada 15 s) e a jornada é finalizada na próxima abertura do app;
 *  - o encerramento limpo: fim da jornada = para o serviço e tira a notificação, sem matar o processo.
 */
object Journey {
    const val GAP_MS = 12 * 60 * 1000L
    /** Folga para o painel encerrar sozinho antes do vigia agir. */
    private const val WATCHDOG_GRACE_MS = 90 * 1000L
    private const val PREFS = "alma_journey"

    private fun prefs() = Alma.app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun bootCount(): Int = try {
        Settings.Global.getInt(Alma.app.contentResolver, Settings.Global.BOOT_COUNT)
    } catch (_: Throwable) { -1 }

    @Volatile private var lastWrite = 0L

    /** Chegou resposta real do carro (o painel chama no máximo a cada poucos segundos). */
    fun valid() {
        val now = SystemClock.elapsedRealtime()
        // grava no disco no máximo a cada 5 s
        if (now - lastWrite < 5000) return
        lastWrite = now
        prefs().edit().putLong("valid_at", now).putInt("valid_boot", bootCount()).apply()
    }

    /** ms desde a última comunicação válida, ou -1 se não dá para medir (outro boot / nunca houve). */
    fun sinceValidMs(): Long {
        val p = prefs()
        val at = p.getLong("valid_at", -1L)
        if (at < 0) return -1
        val boot = p.getInt("valid_boot", -2)
        if (boot != bootCount() || boot == -1) return -1
        val d = SystemClock.elapsedRealtime() - at
        return if (d >= 0) d else -1
    }

    @Volatile var open = false
        private set

    fun setOpen(on: Boolean) {
        open = on
        prefs().edit().putBoolean("open", on).apply()
        if (on) {
            valid()
            AlmaService.startIfAllowed(Alma.app)
        }
    }

    /** O painel encerrou a jornada (viagem salva): para o serviço e tira a notificação. */
    fun ended() {
        open = false
        prefs().edit().putBoolean("open", false).apply()
        Log.i(Alma.TAG, "Jornada encerrada: parando o serviço em segundo plano")
        Alma.main.post {
            try { Bubble.armed = false; Bubble.hide() } catch (_: Throwable) { }
            try { Alma.focus.releaseNow(FocusManager.SPEAK); Alma.focus.releaseNow(FocusManager.LISTEN) } catch (_: Throwable) { }
            AlmaService.stop(Alma.app)
        }
    }

    /**
     * Vigia (chamado pelo serviço a cada 30 s). Devolve true se o serviço deve parar.
     * 1º: passou 12 min + folga com a jornada aberta → pede ao painel para encerrar.
     * 2º: pediu e mais 60 s se passaram → para o serviço (o painel finaliza ao abrir de novo).
     */
    @Volatile private var askedAt = 0L

    fun watchdog(): Boolean {
        if (!open) { askedAt = 0; return false }
        val since = sinceValidMs()
        if (since < 0 || since < GAP_MS + WATCHDOG_GRACE_MS) { askedAt = 0; return false }
        val now = SystemClock.elapsedRealtime()
        if (askedAt == 0L) {
            askedAt = now
            Log.w(Alma.TAG, "Vigia: 12 min sem comunicação e a jornada segue aberta; pedindo encerramento ao painel")
            Alma.js("window.__almaNative&&__almaNative.journeyTimeout&&__almaNative.journeyTimeout()")
            return false
        }
        if (now - askedAt < 60_000) return false
        Log.w(Alma.TAG, "Vigia: o painel não respondeu; parando o serviço (dados já salvos)")
        askedAt = 0
        open = false
        prefs().edit().putBoolean("open", false).apply()
        try { Alma.obd.disconnect() } catch (_: Throwable) { }
        return true
    }
}
