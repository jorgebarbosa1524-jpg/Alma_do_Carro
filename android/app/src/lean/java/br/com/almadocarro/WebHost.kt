package br.com.almadocarro

import android.annotation.SuppressLint
import android.app.Application
import android.app.Presentation
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.net.Uri
import android.util.Log
import android.view.Surface
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream

/**
 * EDIÇÃO ENXUTA (Jeep e EcoSport) — dono do WebView do painel. Sem Android Auto e sem tela do carro.
 * O mesmo WebView (sem recarregar) fica em um de dois lugares:
 *  1. tela do celular — quando a Activity está visível;
 *  2. uma tela virtual invisível — no resto do tempo, para o painel, o OBD e a voz seguirem
 *     funcionando a todo vapor em segundo plano (o Android desacelera páginas "escondidas").
 */
@SuppressLint("SetJavaScriptEnabled")
class WebHost(private val app: Application) {

    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val START_URL = "https://$HOST/assets/www/index.html?nosw"
        private const val INJECT = "<script src=\"/assets/native/profile.js\"></script><script src=\"/assets/native/alma-android.js\"></script>"
    }

    private val ctx = android.content.MutableContextWrapper(app)
    val webView: WebView
    private val loader = WebViewAssetLoader.Builder()
        .setDomain(HOST)
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(app))
        .build()

    private var activityContainer: FrameLayout? = null
    private var hiddenTarget: DisplayTarget? = null
    @Volatile private var paused = false

    /** A Activity registra aqui como abrir o seletor de arquivos (fotos do veículo). */
    var fileChooser: ((ValueCallback<Array<Uri>>, WebChromeClient.FileChooserParams) -> Boolean)? = null

    init {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView = WebView(ctx)
        webView.setBackgroundColor(Color.rgb(7, 11, 17))
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setGeolocationEnabled(true)
            allowFileAccess = false
            allowContentAccess = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            textZoom = 100
        }
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        webView.addJavascriptInterface(JsBridge(), "AlmaAndroid")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val url = request.url
                if (url.host == HOST && (url.path == "/assets/www/index.html" || url.path == "/assets/www/")) {
                    return injectedIndex()
                }
                return loader.shouldInterceptRequest(url)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == HOST) return false
                try {
                    app.startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (_: ActivityNotFoundException) {
                }
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                callback.invoke(origin, true, false)
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                request.grant(request.resources)
            }

            override fun onShowFileChooser(
                view: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                val handled = fileChooser?.invoke(filePathCallback, fileChooserParams) ?: false
                if (!handled) filePathCallback.onReceiveValue(null)
                return true
            }

            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                Log.d("AlmaWeb", "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }
        }
        route()
        webView.loadUrl(START_URL)
    }

    private fun injectedIndex(): WebResourceResponse? {
        return try {
            val html = app.assets.open("www/index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
            val i = html.indexOf("<head>")
            val out = if (i >= 0) html.substring(0, i + 6) + "\n" + INJECT + html.substring(i + 6) else INJECT + html
            WebResourceResponse("text/html", "utf-8", ByteArrayInputStream(out.toByteArray(Charsets.UTF_8)))
        } catch (e: Exception) {
            Log.e(Alma.TAG, "index.html não encontrado nos assets", e)
            null
        }
    }

    fun eval(code: String) {
        try {
            webView.evaluateJavascript(code, null)
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "evaluateJavascript falhou", e)
        }
    }

    /* ------------------------------------------------------------------ destinos */

    fun attachActivity(container: FrameLayout?) {
        activityContainer = container
        route()
    }

    /**
     * Encerramento da sessão: o painel para por completo (JavaScript, timers, GPS da página).
     * A tela invisível é desfeita; nada fica rodando escondido até o Bolt ser aberto de novo.
     */
    fun pause() {
        paused = true
        try { webView.onPause() } catch (_: Throwable) { }
        try { webView.pauseTimers() } catch (_: Throwable) { }
        val h = hiddenTarget
        hiddenTarget = null
        if (h != null) {
            if (webView.parent === h.root) (webView.parent as? ViewGroup)?.removeView(webView)
            h.release()
        }
    }

    /** O Bolt foi aberto de novo: o painel volta a rodar de onde parou. */
    fun resume() {
        paused = false
        try { webView.onResume() } catch (_: Throwable) { }
        try { webView.resumeTimers() } catch (_: Throwable) { }
        route()
    }

    private fun route() {
        // encerrado: só volta quando a tela do Bolt abrir (não recria a tela invisível)
        if (paused && activityContainer == null) {
            (webView.parent as? ViewGroup)?.removeView(webView)
            return
        }
        if (paused) { paused = false; try { webView.onResume(); webView.resumeTimers() } catch (_: Throwable) { } }
        val target: ViewGroup? = activityContainer ?: try {
            ensureHidden().root
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "Tela virtual indisponível; o painel segue rodando sem ela", e)
            null
        }
        if (target == null) {
            (webView.parent as? ViewGroup)?.removeView(webView)
            return
        }
        Alma.keepPhoneScreenOn?.invoke(target === activityContainer)
        if (webView.parent !== target) {
            (webView.parent as? ViewGroup)?.removeView(webView)
            ctx.setBaseContext(target.context)
            target.addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            webView.onResume()
            webView.resumeTimers()
            webView.requestFocus()
        }
        val h = hiddenTarget
        if (h != null && target !== h.root) {
            hiddenTarget = null
            h.release()
        }
    }

    private fun ensureHidden(): DisplayTarget {
        hiddenTarget?.let { return it }
        val w = 1280
        val hgt = 720
        val reader = ImageReader.newInstance(w, hgt, PixelFormat.RGBA_8888, 2)
        reader.setOnImageAvailableListener({ r ->
            try { r.acquireLatestImage()?.close() } catch (_: Throwable) { }
        }, Alma.main)
        val t = DisplayTarget("hidden", reader.surface, w, hgt, 160, reader)
        hiddenTarget = t
        return t
    }

    /** A tela virtual invisível com o painel dentro. */
    private inner class DisplayTarget(
        name: String,
        surface: Surface,
        var width: Int,
        var height: Int,
        dpi: Int,
        private val reader: ImageReader?
    ) {
        private val display: VirtualDisplay
        private val presentation: Presentation
        val root: FrameLayout

        init {
            val dm = app.getSystemService(DisplayManager::class.java)
            display = dm.createVirtualDisplay("alma-$name", width, height, dpi.coerceAtLeast(80), surface, 0)
            presentation = Presentation(app, display.display)
            root = FrameLayout(presentation.context)
            root.setBackgroundColor(Color.rgb(7, 11, 17))
            presentation.setContentView(root)
            presentation.show()
        }

        fun release() {
            try { root.removeAllViews() } catch (_: Throwable) { }
            try { presentation.dismiss() } catch (_: Throwable) { }
            try { display.release() } catch (_: Throwable) { }
            try { reader?.close() } catch (_: Throwable) { }
        }
    }
}
