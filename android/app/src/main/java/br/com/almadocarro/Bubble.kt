package br.com.almadocarro

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.ImageView
import kotlin.math.abs

/**
 * Bolinha do Bolt por cima de outros apps (ex.: Waze).
 *  - toque: o Bolt ouve uma pergunta (sem tirar o Waze da tela)
 *  - segurar: abre o Bolt
 *  - arrastar: muda de lugar
 * Aparece quando o Bolt sai da tela depois de abrir o Waze; some quando o Bolt volta.
 */
object Bubble {
    /** Marcado quando o Bolt abre o Waze (ou outro app de navegação). */
    @Volatile var armed = false
    private var view: View? = null
    private var lp: WindowManager.LayoutParams? = null

    private fun canDraw(): Boolean = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(Alma.app)

    fun show() {
        Alma.main.post {
            if (view != null || !canDraw()) return@post
            try { add() } catch (e: Throwable) { Log.w(Alma.TAG, "Bolinha: falhou", e) }
        }
    }

    fun hide() {
        Alma.main.post {
            val v = view ?: return@post
            view = null
            try { (Alma.app.getSystemService(WindowManager::class.java)).removeView(v) } catch (_: Throwable) { }
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun add() {
        val ctx = Alma.app
        val wm = ctx.getSystemService(WindowManager::class.java)
        val dp = ctx.resources.displayMetrics.density
        val size = (68 * dp).toInt()
        val iv = ImageView(ctx).apply {
            setImageResource(R.mipmap.ic_launcher)
            scaleType = ImageView.ScaleType.CENTER_CROP
            val pad = (6 * dp).toInt()
            setPadding(pad, pad, pad, pad)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#E6081018"))
                setStroke((3 * dp).toInt(), Color.parseColor("#3EE2FF"))
            }
            elevation = 8 * dp
            contentDescription = "Bolt: toque para falar, segure para abrir"
        }
        val prefs = ctx.getSharedPreferences("alma", 0)
        val params = WindowManager.LayoutParams(
            size, size,
            if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = prefs.getInt("bubble_x", (16 * dp).toInt())
            y = prefs.getInt("bubble_y", (180 * dp).toInt())
        }

        var downX = 0f; var downY = 0f; var startX = 0; var startY = 0
        var moved = false; var longFired = false
        val longPress = Runnable { longFired = true; openBolt() }
        iv.setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = params.x; startY = params.y
                    moved = false; longFired = false
                    v.postDelayed(longPress, 650)
                    v.animate().scaleX(0.9f).scaleY(0.9f).setDuration(80).start()
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX; val dy = e.rawY - downY
                    if (!moved && (abs(dx) > 12 * dp || abs(dy) > 12 * dp)) { moved = true; v.removeCallbacks(longPress) }
                    if (moved) {
                        params.x = (startX + dx).toInt(); params.y = (startY + dy).toInt()
                        try { wm.updateViewLayout(v, params) } catch (_: Throwable) { }
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    v.removeCallbacks(longPress)
                    v.animate().scaleX(1f).scaleY(1f).setDuration(120).start()
                    if (moved) prefs.edit().putInt("bubble_x", params.x).putInt("bubble_y", params.y).apply()
                    else if (!longFired && e.actionMasked == MotionEvent.ACTION_UP) talk(v)
                }
            }
            true
        }
        wm.addView(iv, params)
        view = iv; lp = params
    }

    /** Toque: o Bolt ouve uma pergunta; a borda fica verde enquanto isso. */
    private fun talk(v: View) {
        Alma.onWakeHeard(bringToFront = false)
        Alma.web.eval("window.__almaNative&&__almaNative.command('talk')")
        val bg = v.background as? GradientDrawable ?: return
        val dp = v.resources.displayMetrics.density
        bg.setStroke((4 * dp).toInt(), Color.parseColor("#35D69A"))
        v.postDelayed({ bg.setStroke((3 * dp).toInt(), Color.parseColor("#3EE2FF")) }, 7000)
    }

    private fun openBolt() {
        try {
            Alma.app.startActivity(Intent(Alma.app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        } catch (e: Throwable) { Log.w(Alma.TAG, "Bolinha: não abriu o Bolt", e) }
    }
}
