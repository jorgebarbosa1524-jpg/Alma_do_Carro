package br.com.almadocarro

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * EDIÇÃO ECOSPORT — ponte OBD2 só por Bluetooth clássico (SPP/RFCOMM).
 * Sem BLE, sem Wi-Fi e sem cabo USB: o adaptador do Jean é ELM327 Bluetooth clássico.
 *
 * Uma conexão por vez: connect() sempre fecha a anterior antes de abrir outro socket
 * (todas as chamadas chegam pela mesma fila de execução da JsBridge, sem conexões simultâneas).
 * "Conectado" de verdade (respostas da ECU) quem decide é o painel, pelas leituras que chegam.
 */
@SuppressLint("MissingPermission")
class ObdBridge(private val ctx: Context) {

    private interface Conn {
        fun write(text: String)
        fun close()
    }

    companion object {
        private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
        private val OBD_NAME = Regex("obd|elm|v-?link|vgate|konnwei|icar|veepeak|obdlink|carista|kiwi|scan|torque|ios-vlink|android-vlink", RegexOption.IGNORE_CASE)
        private const val PREFS = "alma_obd"
        private const val ONLY_SPP = "Esta edição usa só adaptador OBD2 Bluetooth clássico."
    }

    @Volatile private var conn: Conn? = null
    private val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val adapter: BluetoothAdapter? get() = ctx.getSystemService(BluetoothManager::class.java)?.adapter

    private fun has(p: String) = ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED

    private fun needBtPermissions() {
        if (Build.VERSION.SDK_INT >= 31 && !has(Manifest.permission.BLUETOOTH_CONNECT)) {
            throw IllegalStateException("Permita o acesso a 'Dispositivos por perto' para o Alma do Carro nas configurações do Android.")
        }
        val a = adapter ?: throw IllegalStateException("Este aparelho não tem Bluetooth.")
        if (!a.isEnabled) throw IllegalStateException("Ligue o Bluetooth do celular.")
    }

    /** Procurar aparelhos por perto exige a permissão "Dispositivos por perto" (e localização no Android antigo). */
    private fun needScanPermission() {
        val missing = if (Build.VERSION.SDK_INT >= 31)
            listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT).filter { !has(it) }
        else listOf(Manifest.permission.ACCESS_FINE_LOCATION).filter { !has(it) }
        if (missing.isEmpty()) return
        Alma.activity?.let { act ->
            Alma.main.post { try { androidx.core.app.ActivityCompat.requestPermissions(act, missing.toTypedArray(), 77) } catch (_: Throwable) { } }
        }
        throw IllegalStateException("O Alma do Carro precisa da permissão 'Dispositivos por perto' para achar o OBD2. Toque em Permitir e conecte de novo.")
    }

    /* ------------------------------------------------------------------ lista */

    /** Adaptadores Bluetooth clássicos pareados (e, se nenhum parecer OBD, os encontrados por perto). */
    fun list(mode: String): JSONArray {
        if (mode != "spp") throw IllegalStateException(ONLY_SPP)
        val items = ArrayList<Pair<String, String>>() // nome, endereço
        needBtPermissions()
        adapter!!.bondedDevices.orEmpty()
            .filter { it.type != BluetoothDevice.DEVICE_TYPE_LE }
            .forEach { items.add((it.name ?: it.address) to it.address) }
        // Nenhum OBD pareado: o próprio Bolt procura o adaptador por perto e pareia sozinho (PIN 1234).
        if (items.none { OBD_NAME.containsMatchIn(it.first) }) {
            needScanPermission()
            val bonded = items.map { it.second }.toSet()
            discoverClassic(12000).filter { it.second !in bonded }.forEach {
                items.add("${it.first} (novo, parear)" to it.second)
            }
        }
        if (items.isEmpty()) throw IllegalStateException("Nenhum adaptador encontrado. Ligue o carro, tire e recoloque o OBD2 e desligue o Bluetooth do celular, para ele não ocupar o adaptador.")
        val last = prefs.getString("last_spp", null)
        val sorted = items.distinctBy { it.second }.sortedWith(
            compareBy<Pair<String, String>>({ if (it.second == last) 0 else if (OBD_NAME.containsMatchIn(it.first)) 1 else 2 })
        )
        val chosen = if (sorted.size > 1 && sorted.first().second != last && !OBD_NAME.containsMatchIn(sorted.first().first)) {
            askUser(sorted) ?: throw IllegalStateException("Seleção cancelada.")
        } else sorted
        val arr = JSONArray()
        chosen.forEach { arr.put(JSONObject().put("name", it.first).put("address", it.second)) }
        return arr
    }

    /** Vários aparelhos e nenhum com cara de OBD: pergunta qual é (se o celular estiver na tela). */
    private fun askUser(options: List<Pair<String, String>>): List<Pair<String, String>>? {
        val act = Alma.activity ?: return options
        val result = AtomicReference<List<Pair<String, String>>?>(null)
        val latch = CountDownLatch(1)
        Alma.main.post {
            try {
                AlertDialog.Builder(act)
                    .setTitle("Qual é o adaptador OBD2?")
                    .setItems(options.map { it.first }.toTypedArray()) { _, i -> result.set(listOf(options[i])); latch.countDown() }
                    .setOnCancelListener { latch.countDown() }
                    .show()
            } catch (_: Throwable) {
                result.set(options); latch.countDown()
            }
        }
        latch.await(60, TimeUnit.SECONDS)
        return result.get()
    }

    private fun discoverClassic(ms: Long): List<Pair<String, String>> {
        val a = adapter ?: return emptyList()
        val found = LinkedHashMap<String, String>()
        val done = CountDownLatch(1)
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                when (i.action) {
                    BluetoothDevice.ACTION_FOUND -> {
                        val d: BluetoothDevice? = if (Build.VERSION.SDK_INT >= 33)
                            i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
                        else @Suppress("DEPRECATION") i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
                        val name = i.getStringExtra(BluetoothDevice.EXTRA_NAME) ?: d?.name
                        if (d != null && !name.isNullOrBlank() && d.type != BluetoothDevice.DEVICE_TYPE_LE) {
                            synchronized(found) { found[d.address] = name }
                            // Achou um com cara de OBD: não precisa esperar o resto.
                            if (OBD_NAME.containsMatchIn(name)) done.countDown()
                        }
                    }
                    BluetoothAdapter.ACTION_DISCOVERY_FINISHED -> done.countDown()
                }
            }
        }
        val f = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_FOUND)
            addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED)
        }
        try {
            ContextCompat.registerReceiver(ctx, rx, f, ContextCompat.RECEIVER_EXPORTED)
            try { a.cancelDiscovery() } catch (_: Throwable) { }
            if (a.startDiscovery()) done.await(ms, TimeUnit.MILLISECONDS)
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "Busca Bluetooth clássico falhou", e)
        } finally {
            try { a.cancelDiscovery() } catch (_: Throwable) { }
            try { ctx.unregisterReceiver(rx) } catch (_: Throwable) { }
        }
        return synchronized(found) { found.map { (addr, name) -> name to addr } }
    }

    /** Pareia com o adaptador, já entregando o PIN (1234, depois 0000). */
    private fun ensureBonded(dev: BluetoothDevice) {
        if (dev.bondState == BluetoothDevice.BOND_BONDED) return
        val done = CountDownLatch(1)
        var pinIdx = 0
        val pins = listOf("1234", "0000")
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                val d: BluetoothDevice? = if (Build.VERSION.SDK_INT >= 33)
                    i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
                else @Suppress("DEPRECATION") i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
                if (d?.address != dev.address) return
                when (i.action) {
                    BluetoothDevice.ACTION_PAIRING_REQUEST -> {
                        try {
                            d.setPin(pins[pinIdx.coerceAtMost(pins.size - 1)].toByteArray())
                            pinIdx++
                        } catch (_: Throwable) { }
                    }
                    BluetoothDevice.ACTION_BOND_STATE_CHANGED -> {
                        val st = i.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, -1)
                        if (st == BluetoothDevice.BOND_BONDED || st == BluetoothDevice.BOND_NONE) done.countDown()
                    }
                }
            }
        }
        val f = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_PAIRING_REQUEST)
            addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
            priority = IntentFilter.SYSTEM_HIGH_PRIORITY - 1
        }
        try {
            ContextCompat.registerReceiver(ctx, rx, f, ContextCompat.RECEIVER_EXPORTED)
            if (dev.createBond()) done.await(40, TimeUnit.SECONDS)
        } catch (e: Throwable) {
            Log.w(Alma.TAG, "Pareamento falhou", e)
        } finally {
            try { ctx.unregisterReceiver(rx) } catch (_: Throwable) { }
        }
        // Mesmo sem pareamento, segue: muitos ELM327 aceitam conexão "insegura" sem parear.
    }

    /* ------------------------------------------------------------------ conexão */

    fun connect(mode: String, rawAddress: String) {
        if (mode != "spp") throw IllegalStateException(ONLY_SPP)
        // "auto:" = tentativa automática (carro pode estar desligado): rápida, sem parear.
        val quick = rawAddress.startsWith("auto:")
        val address = rawAddress.removePrefix("auto:")
        if (!BluetoothAdapter.checkBluetoothAddress(address)) throw IllegalStateException("Endereço Bluetooth inválido: $address")
        disconnect()
        val c = SppConn(address, quick)
        conn = c
        prefs.edit().putString("last_spp", address).putString("last_any", "spp|$address").apply()
    }

    /** Último adaptador que conectou: "spp|endereço" (antigos BLE/Wi-Fi/USB salvos são ignorados). */
    fun lastAny(): String {
        val v = prefs.getString("last_any", "") ?: ""
        if (v.startsWith("spp|")) return v
        val spp = prefs.getString("last_spp", "") ?: ""
        return if (spp.isNotEmpty()) "spp|$spp" else ""
    }

    /** Esquece o adaptador salvo (botão "Esquecer"). */
    fun forget() {
        prefs.edit().remove("last_spp").remove("last_ble").remove("last_native").remove("last_wifi").remove("last_any").apply()
    }

    fun last(mode: String): String = if (mode == "spp") prefs.getString("last_spp", "") ?: "" else ""

    /** Cabo USB não existe nesta edição. */
    fun usbPresent(): Boolean = false

    fun write(text: String) {
        (conn ?: throw IllegalStateException("Adaptador não conectado.")).write(text)
    }

    /** Fecha o socket RFCOMM (sempre seguro chamar de novo). */
    fun disconnect() {
        val c = conn
        conn = null
        try { c?.close() } catch (_: Throwable) { }
    }

    private fun data(text: String) {
        if (text.isNotEmpty()) Alma.js("window.__almaNative&&__almaNative.obdData(${JSONObject.quote(text)})")
    }

    private fun closed(c: Conn, reason: String) {
        if (conn !== c) return
        conn = null
        Alma.js("window.__almaNative&&__almaNative.obdClose(${JSONObject.quote(reason)})")
    }

    private fun startReader(c: Conn, input: InputStream, label: String) {
        Thread({
            val buf = ByteArray(1024)
            try {
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) data(String(buf, 0, n, Charsets.ISO_8859_1))
                }
            } catch (_: Throwable) {
            }
            closed(c, "$label desconectado")
        }, "alma-obd-reader").apply { isDaemon = true }.start()
    }

    /* ---------------- Bluetooth clássico (SPP/RFCOMM) ---------------- */

    private inner class SppConn(address: String, private val quick: Boolean = false) : Conn {
        private val socket: BluetoothSocket
        private val out: OutputStream

        init {
            needBtPermissions()
            val a = adapter!!
            val dev = a.getRemoteDevice(address)
            try { a.cancelDiscovery() } catch (_: Throwable) { }
            if (!quick) ensureBonded(dev)
            else if (dev.bondState != BluetoothDevice.BOND_BONDED) throw IllegalStateException("Adaptador não pareado.")
            socket = openSocket(dev)
            out = socket.outputStream
            startReader(this, socket.inputStream, "Bluetooth")
        }

        private fun openSocket(dev: BluetoothDevice): BluetoothSocket {
            val attempts = listOf<() -> BluetoothSocket>(
                { dev.createRfcommSocketToServiceRecord(SPP_UUID) },
                { dev.createInsecureRfcommSocketToServiceRecord(SPP_UUID) },
                { dev.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType).invoke(dev, 1) as BluetoothSocket },
            )
            var last: Throwable? = null
            // Duas rodadas; cada tentativa que falha é fechada (um socket esquecido aberto
            // bloqueia as próximas tentativas no mesmo adaptador).
            for (round in 0 until (if (quick) 1 else 2)) {
                for (make in (if (quick) attempts.take(2) else attempts)) {
                    var s: BluetoothSocket? = null
                    try {
                        s = make()
                        // Em algumas centrais o connect() fica preso para sempre: fecha após 12 s.
                        val sock = s
                        val dog = Thread {
                            try { Thread.sleep(if (quick) 7000 else 12000); try { sock.close() } catch (_: Throwable) { } } catch (_: InterruptedException) { }
                        }.apply { isDaemon = true; start() }
                        try { sock.connect() } finally { dog.interrupt() }
                        if (!sock.isConnected) throw IllegalStateException("tempo esgotado")
                        return sock
                    } catch (e: Throwable) {
                        last = e
                        try { s?.close() } catch (_: Throwable) { }
                        try { Thread.sleep(350) } catch (_: Throwable) { }
                    }
                }
                try { adapter?.cancelDiscovery() } catch (_: Throwable) { }
                try { Thread.sleep(800) } catch (_: Throwable) { }
            }
            throw IllegalStateException("Não conectou ao adaptador Bluetooth (${last?.message ?: "sem resposta"}). Confira se ele está ligado na tomada OBD e com a ignição ligada.")
        }

        override fun write(text: String) {
            out.write(text.toByteArray(Charsets.ISO_8859_1))
            out.flush()
        }

        override fun close() {
            try { socket.close() } catch (_: Throwable) { }
        }
    }

}
