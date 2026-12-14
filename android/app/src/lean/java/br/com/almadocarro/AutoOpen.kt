package br.com.almadocarro

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log

/**
 * "Abrir o Bolt quando a central ligar" (edições Jeep e EcoSport; desligado por padrão, para não
 * abrir sozinho num celular).
 *  - Central que reinicia ao dar a partida: BOOT_COMPLETED / QUICKBOOT_POWERON.
 *  - Central que só "dorme" e acorda: tela acendendo (SCREEN_ON) com o Bolt ainda carregado.
 * No Android 10+ abrir um app sozinho exige a permissão "Exibir sobre outros apps".
 */
object AutoOpen {
    private const val PREF = "auto_open"
    private var screenRx: BroadcastReceiver? = null
    private var lastOpen = 0L

    fun enabled(ctx: Context) = ctx.getSharedPreferences("alma", 0).getBoolean(PREF, false)

    fun set(ctx: Context, on: Boolean) {
        ctx.getSharedPreferences("alma", 0).edit().putBoolean(PREF, on).apply()
        if (on) watchScreen(ctx.applicationContext)
    }

    fun canOpen(ctx: Context) = Settings.canDrawOverlays(ctx)

    fun open(ctx: Context, why: String) {
        val now = System.currentTimeMillis()
        if (now - lastOpen < 20_000 || Alma.activityVisible) return
        lastOpen = now
        Log.i(Alma.TAG, "Abrindo o Bolt sozinho ($why)")
        Alma.bringToFront(ctx.applicationContext)
    }

    /** Central que dorme: quando a tela acende, traz o Bolt para a frente. */
    fun watchScreen(app: Context) {
        if (screenRx != null || !enabled(app)) return
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (enabled(c)) Handler(Looper.getMainLooper()).postDelayed({ open(c, "tela ligou") }, 2500)
            }
        }
        try {
            app.registerReceiver(rx, IntentFilter(Intent.ACTION_SCREEN_ON))
            screenRx = rx
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "tela ligada", e)
        }
    }
}

/** Central ligou (reinício completo ou "boot rápido"). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (!AutoOpen.enabled(ctx)) return
        // espera a central terminar de ligar (launcher, Wi-Fi) antes de abrir
        Handler(Looper.getMainLooper()).postDelayed({ AutoOpen.open(ctx, intent.action ?: "boot") }, 6000)
    }
}
