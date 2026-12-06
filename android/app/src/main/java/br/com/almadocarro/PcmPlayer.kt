package br.com.almadocarro

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.util.Base64
import android.util.Log

/**
 * Toca a voz do Gemini (PCM 16 bits mono) no mesmo canal e com o mesmo "abaixar a música"
 * da voz normal do Bolt: o Spotify só baixa o volume, não para.
 */
object PcmPlayer {
    @Volatile private var track: AudioTrack? = null
    @Volatile private var gen = 0

    /** Bloqueia até terminar (chamar fora da thread principal). Devolve false se foi interrompido. */
    fun play(b64: String, rate: Int): Boolean {
        val my = ++gen
        stopTrack()
        val pcm = try { Base64.decode(b64, Base64.DEFAULT) } catch (e: Throwable) { return false }
        if (pcm.size < 2) return true
        Alma.beep.unmuteNow()
        Alma.beep.ensureMediaAudible()
        Alma.focus.acquire(FocusManager.SPEAK, (pcm.size / 2 * 1000L / rate) + 4000)
        val t = try {
            AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(voiceUsage()).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(pcm.size)
                .build()
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "PcmPlayer: AudioTrack falhou", e)
            Alma.focus.release(FocusManager.SPEAK)
            return false
        }
        track = t
        try {
            t.write(pcm, 0, pcm.size)
            t.play()
            val frames = pcm.size / 2
            val end = System.currentTimeMillis() + frames * 1000L / rate + 1500
            while (my == gen && System.currentTimeMillis() < end) {
                if (t.playbackHeadPosition >= frames) break
                Thread.sleep(40)
            }
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "PcmPlayer: tocar falhou", e)
        } finally {
            if (my == gen) {
                stopTrack()
                Alma.focus.release(FocusManager.SPEAK)
            }
        }
        return my == gen
    }

    fun stop() {
        gen++
        stopTrack()
        Alma.focus.release(FocusManager.SPEAK)
    }

    private fun stopTrack() {
        val t = track ?: return
        track = null
        try { t.stop() } catch (_: Throwable) { }
        try { t.release() } catch (_: Throwable) { }
    }
}
