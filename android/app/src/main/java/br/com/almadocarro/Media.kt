package br.com.almadocarro

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.SystemClock
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.util.Base64
import android.view.KeyEvent
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Só existe para o Android liberar ao Bolt a lista de players tocando (Spotify, rádio da central...).
 * O motorista ativa em "Acesso às notificações". O Bolt não lê nem guarda notificações.
 */
class MediaListener : NotificationListenerService()

/** Mini player do Bolt: o que está tocando e os controles (tocar/pausar, próxima, anterior). */
object Media {
    private val ctx get() = Alma.app
    private var lastArtKey = ""

    fun hasAccess(): Boolean {
        val flat = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners") ?: return false
        return flat.contains(ctx.packageName)
    }

    fun requestAccess() {
        try {
            ctx.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Throwable) {
            try { ctx.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Throwable) { }
        }
    }

    private fun controllers(): List<MediaController> {
        if (!hasAccess()) return emptyList()
        return try {
            val msm = ctx.getSystemService(MediaSessionManager::class.java)
            msm.getActiveSessions(ComponentName(ctx, MediaListener::class.java))
        } catch (_: Throwable) { emptyList() }
    }

    /** O player "atual": o que está tocando; senão o mais recente. */
    private fun current(): MediaController? {
        val list = controllers().filter { it.packageName != ctx.packageName }
        return list.firstOrNull { it.playbackState?.state == PlaybackState.STATE_PLAYING } ?: list.firstOrNull()
    }

    private fun label(pkg: String): String = try {
        val pm = ctx.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    } catch (_: Throwable) { pkg }

    fun state(): String {
        val o = JSONObject().put("access", hasAccess())
        val c = current() ?: return o.toString()
        val md = c.metadata
        val st = c.playbackState
        o.put("pkg", c.packageName).put("app", label(c.packageName))
            .put("title", md?.getString(MediaMetadata.METADATA_KEY_TITLE) ?: md?.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE) ?: "")
            .put("artist", md?.getString(MediaMetadata.METADATA_KEY_ARTIST) ?: md?.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE) ?: "")
            .put("playing", st?.state == PlaybackState.STATE_PLAYING)
        // capa do disco (só quando muda, para não pesar)
        val art: Bitmap? = md?.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART) ?: md?.getBitmap(MediaMetadata.METADATA_KEY_ART) ?: md?.getBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON)
        val key = "${c.packageName}|${o.optString("title")}|${art?.generationId}"
        if (art != null && key != lastArtKey) {
            try {
                val sc = Bitmap.createScaledBitmap(art, 160, (160f * art.height / art.width.coerceAtLeast(1)).toInt().coerceIn(1, 320), true)
                val bos = ByteArrayOutputStream()
                sc.compress(Bitmap.CompressFormat.JPEG, 80, bos)
                o.put("art", "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP))
                lastArtKey = key
            } catch (_: Throwable) { }
        }
        o.put("artKey", key)
        return o.toString()
    }

    /** Comando: toggle, play, pause, next, prev. Sem acesso às notificações, usa as teclas de mídia. */
    fun command(cmd: String) {
        val c = current()
        if (c != null) {
            val t = c.transportControls
            when (cmd) {
                "play" -> t.play()
                "pause" -> t.pause()
                "next" -> t.skipToNext()
                "prev" -> t.skipToPrevious()
                else -> if (c.playbackState?.state == PlaybackState.STATE_PLAYING) t.pause() else t.play()
            }
            return
        }
        val code = when (cmd) {
            "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE
            "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
            "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
            else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
        }
        val am = ctx.getSystemService(AudioManager::class.java)
        val now = SystemClock.uptimeMillis()
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0))
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0))
    }

    /** Apps de música e rádio instalados (Spotify, YouTube Music, Deezer, rádio da central...). */
    fun apps(): String {
        val pm = ctx.packageManager
        val main = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val known = listOf("com.spotify.music", "com.google.android.apps.youtube.music", "deezer.android.app", "com.amazon.mp3", "com.apple.android.music", "br.com.radios", "com.radio.brasil")
        val words = Regex("(?i)r[aá]dio|\\bfm\\b|music|m[uú]sica|spotify|deezer|player|tunein|audio")
        val arr = JSONArray()
        val seen = HashSet<String>()
        val list = try { pm.queryIntentActivities(main, 0) } catch (_: Throwable) { emptyList() }
        for (ri in list) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg == ctx.packageName || !seen.add(pkg)) continue
            val lbl = ri.loadLabel(pm).toString()
            if (pkg in known || words.containsMatchIn(lbl)) arr.put(JSONObject().put("pkg", pkg).put("label", lbl))
        }
        return arr.toString()
    }

    /** Toca direto o que foi pedido (artista, música, rádio) no app escolhido: "Bolt, toca Legião Urbana". */
    fun playSearch(app: String, query: String): String {
        val pkg = when (app) {
            "youtube_music" -> "com.google.android.apps.youtube.music"
            "deezer" -> "deezer.android.app"
            else -> "com.spotify.music"
        }
        val has = try { ctx.packageManager.getPackageInfo(pkg, 0); true } catch (_: Throwable) { false }
        if (!has) return "não instalado"
        return try {
            val i = Intent(android.provider.MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH)
                .setPackage(pkg)
                .putExtra(android.app.SearchManager.QUERY, query)
                .putExtra(android.provider.MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(i)
            "ok"
        } catch (_: Throwable) {
            try {
                val uri = if (pkg == "com.spotify.music") android.net.Uri.parse("spotify:search:" + android.net.Uri.encode(query)) else android.net.Uri.parse("https://music.youtube.com/search?q=" + android.net.Uri.encode(query))
                ctx.startActivity(Intent(Intent.ACTION_VIEW, uri).setPackage(pkg).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                "aberto"
            } catch (_: Throwable) { "erro" }
        }
    }

    /** Abre a busca de vídeo no YouTube (o Bolt só chama com o carro parado). */
    fun video(query: String): Boolean = try {
        val i = Intent(Intent.ACTION_SEARCH).setPackage("com.google.android.youtube").putExtra(android.app.SearchManager.QUERY, query).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(i); true
    } catch (_: Throwable) {
        try { ctx.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse("https://www.youtube.com/results?search_query=" + android.net.Uri.encode(query))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true } catch (_: Throwable) { false }
    }

    fun launch(pkg: String): Boolean = try {
        val i = ctx.packageManager.getLaunchIntentForPackage(pkg)
            ?: ctx.packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
                .firstOrNull { it.activityInfo?.packageName == pkg }
                ?.let { Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setClassName(pkg, it.activityInfo.name) }
            ?: return false
        // abre a partir da tela do Bolt (algumas centrais bloqueiam abrir apps "do fundo")
        val starter = Alma.activity ?: ctx
        Alma.main.post { try { starter.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)) } catch (_: Throwable) { } }
        true
    } catch (_: Throwable) { false }

    @Suppress("unused")
    private fun installed(pkg: String) = try { ctx.packageManager.getPackageInfo(pkg, 0); true } catch (_: PackageManager.NameNotFoundException) { false }
}
