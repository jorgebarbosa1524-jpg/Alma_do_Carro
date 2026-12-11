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
import android.app.PendingIntent
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import com.hoho.android.usbserial.driver.UsbSerialDriver
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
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
 * EDIÇÃO JEEP — ponte OBD2 por Bluetooth clássico (SPP/RFCOMM) e cabo USB (ELM327 USB).
 * Sem Bluetooth LE e sem Wi-Fi. No modo "spp", um cabo USB ligado aparece primeiro na lista.
 * Os dados recebidos vão para o painel como texto, exatamente como os outros transportes.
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
        private const val ONLY = "Esta edição usa adaptador OBD2 Bluetooth clássico ou cabo USB."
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

    fun list(mode: String): JSONArray {
        val items = ArrayList<Pair<String, String>>() // nome, endereço
        // Cabo OBD2 USB ligado: entra na lista (na 1ª vez o motorista confirma qual é; depois é automático).
        if (mode != "spp") throw IllegalStateException(ONLY)
        val usb = usbItems()
        val lastUsb = prefs.getString("last_$mode", null)?.takeIf { it.startsWith("usb:") }
        usb.firstOrNull { it.second == lastUsb }?.let { hit ->
            return JSONArray().put(JSONObject().put("name", hit.first).put("address", hit.second))
        }
        if (usb.isNotEmpty()) {
            val pick = askUser(usb) ?: throw IllegalStateException("Seleção cancelada.")
            val arr = JSONArray()
            pick.forEach { arr.put(JSONObject().put("name", it.first).put("address", it.second)) }
            return arr
        }
        when (mode) {
            "spp" -> {
                needBtPermissions()
                adapter!!.bondedDevices.orEmpty()
                    .filter { it.type != BluetoothDevice.DEVICE_TYPE_LE }
                    .forEach { items.add((it.name ?: it.address) to it.address) }
                // Nenhum OBD pareado (ex.: central multimídia cujo Bluetooth só pareia celular):
                // o próprio Bolt procura o adaptador por perto e pareia sozinho (PIN 1234).
                if (items.none { OBD_NAME.containsMatchIn(it.first) }) {
                    needScanPermission()
                    val bonded = items.map { it.second }.toSet()
                    discoverClassic(12000).filter { it.second !in bonded }.forEach {
                        items.add("${it.first} (novo, parear)" to it.second)
                    }
                }
                if (items.isEmpty()) throw IllegalStateException("Nenhum adaptador encontrado. Ligue o carro, tire e recoloque o OBD2 e desligue o Bluetooth do celular, para ele não ocupar o adaptador.")
            }
            else -> throw IllegalStateException(ONLY)
        }
        val last = prefs.getString("last_$mode", null)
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

    /* ---------------- USB (cabo ELM327 USB) ---------------- */

    private val usbManager: UsbManager? get() = ctx.getSystemService(UsbManager::class.java)

    private fun usbDrivers(): List<UsbSerialDriver> = try {
        val um = usbManager ?: return emptyList()
        UsbSerialProber.getDefaultProber().findAllDrivers(um)
    } catch (e: Throwable) {
        Log.w(Alma.TAG, "USB: falha ao listar", e); emptyList()
    }

    // Só os chips dos cabos ELM327 USB (CH340, FTDI, PL2303, CP210x): não mexe em GPS, modem
    // e outros aparelhos USB internos da central.
    private val USB_OBD_VIDS = setOf(0x1A86, 0x0403, 0x067B, 0x10C4)

    private fun usbItems(): List<Pair<String, String>> = usbDrivers().filter { it.device.vendorId in USB_OBD_VIDS }.map { d ->
        val dev = d.device
        val chip = d.javaClass.simpleName.removeSuffix("SerialDriver").removeSuffix("Driver")
        val prod = try { dev.productName?.trim() } catch (_: Throwable) { null }
        "Cabo USB${if (!prod.isNullOrBlank()) ": $prod" else ""} ($chip)" to "usb:${dev.vendorId}:${dev.productId}"
    }

    fun usbPresent(): Boolean = usbItems().isNotEmpty()

    @Volatile private var usbAsked = false

    private fun usbPermitted(address: String): Boolean {
        val (vid, pid) = address.removePrefix("usb:").split(":").map { it.toIntOrNull() ?: -1 }.let { it.getOrElse(0) { -1 } to it.getOrElse(1) { -1 } }
        val d = usbDrivers().firstOrNull { it.device.vendorId == vid && it.device.productId == pid } ?: return false
        return usbManager?.hasPermission(d.device) == true
    }

    /** Pede ao Android acesso ao cabo USB (uma janela "Permitir"). */
    private fun ensureUsbPermission(dev: UsbDevice) {
        val um = usbManager ?: throw IllegalStateException("Este aparelho não tem USB host.")
        if (um.hasPermission(dev)) return
        val action = "br.com.almadocarro.USB_PERMISSION"
        val done = CountDownLatch(1)
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) { if (i.action == action) done.countDown() }
        }
        ContextCompat.registerReceiver(ctx, rx, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val pi = PendingIntent.getBroadcast(ctx, 0, Intent(action).setPackage(ctx.packageName), flags)
            um.requestPermission(dev, pi)
            done.await(60, TimeUnit.SECONDS)
        } finally {
            try { ctx.unregisterReceiver(rx) } catch (_: Throwable) { }
        }
        if (!um.hasPermission(dev)) throw IllegalStateException("Acesso ao cabo USB não liberado. Toque em Permitir quando a central perguntar.")
    }

    private inner class UsbConn(address: String) : Conn {
        private val port: UsbSerialPort
        @Volatile private var open = true

        init {
            val (vid, pid) = address.removePrefix("usb:").split(":").map { it.toIntOrNull() ?: -1 }.let { it.getOrElse(0) { -1 } to it.getOrElse(1) { -1 } }
            val drv = usbDrivers().firstOrNull { it.device.vendorId == vid && it.device.productId == pid }
                ?: throw IllegalStateException("Cabo OBD2 USB não encontrado. Confira se ele está ligado na central e na tomada do carro.")
            ensureUsbPermission(drv.device)
            val conn = usbManager!!.openDevice(drv.device) ?: throw IllegalStateException("Não consegui abrir o cabo USB.")
            port = drv.ports.first()
            port.open(conn)
            // ELM327 USB costuma vir em 38400; alguns em 115200 ou 9600. Testa até ele responder.
            var ok = false
            for (baud in prefs.getInt("usb_baud", 38400).let { listOf(it, 38400, 115200, 9600, 57600).distinct() }) {
                try {
                    port.setParameters(baud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
                    try { port.setDTR(true); port.setRTS(true) } catch (_: Throwable) { }
                    drain()
                    port.write("\rATI\r".toByteArray(Charsets.ISO_8859_1), 1000)
                    val got = readFor(1800)
                    if (got.contains("ELM", true) || got.contains(">")) {
                        prefs.edit().putInt("usb_baud", baud).apply(); ok = true; break
                    }
                } catch (e: Throwable) {
                    Log.w(Alma.TAG, "USB: $baud falhou", e)
                }
            }
            if (!ok) {
                try { port.close() } catch (_: Throwable) { }
                throw IllegalStateException("O cabo USB não respondeu. Ligue a ignição do carro e confira se é um ELM327 USB.")
            }
            Thread({
                val buf = ByteArray(1024)
                try {
                    while (open) {
                        val n = port.read(buf, 500)
                        if (n > 0) data(String(buf, 0, n, Charsets.ISO_8859_1))
                    }
                } catch (_: Throwable) {
                }
                closed(this, "Cabo USB desconectado")
            }, "alma-obd-usb").apply { isDaemon = true }.start()
        }

        private fun drain() {
            val b = ByteArray(256)
            try { repeat(5) { if (port.read(b, 60) <= 0) return } } catch (_: Throwable) { }
        }

        private fun readFor(ms: Long): String {
            val sb = StringBuilder()
            val b = ByteArray(256)
            val end = System.currentTimeMillis() + ms
            while (System.currentTimeMillis() < end) {
                val n = try { port.read(b, 200) } catch (_: Throwable) { -1 }
                if (n < 0) break
                if (n > 0) { sb.append(String(b, 0, n, Charsets.ISO_8859_1)); if (sb.contains(">")) break }
            }
            return sb.toString()
        }

        override fun write(text: String) {
            port.write(text.toByteArray(Charsets.ISO_8859_1), 2000)
        }

        override fun close() {
            open = false
            try { port.close() } catch (_: Throwable) { }
        }
    }

    /* ------------------------------------------------------------------ conexão */

    fun connect(mode: String, rawAddress: String) {
        // "auto:" = tentativa automática (carro pode estar desligado): uma tentativa rápida só,
        // sem parear e sem ocupar o Bluetooth por muito tempo.
        val quick = rawAddress.startsWith("auto:")
        val address = rawAddress.removePrefix("auto:")
        disconnect()
        val c: Conn = when {
            address.startsWith("usb:") -> {
                // automático: só pede a permissão do USB uma vez por sessão (não fica abrindo janela)
                if (quick && usbAsked && !usbPermitted(address)) throw IllegalStateException("Acesso ao cabo USB não liberado.")
                usbAsked = true
                UsbConn(address)
            }
            mode == "spp" -> SppConn(address, quick)
            else -> throw IllegalStateException(ONLY)
        }
        conn = c
        prefs.edit().putString("last_$mode", address).putString("last_any", "$mode|$address").apply()
    }

    /** Último adaptador que conectou, em qualquer modo: "modo|endereço". */
    fun lastAny(): String {
        // adaptadores BLE/Wi-Fi salvos em versões antigas não existem nesta edição: ficam de fora
        val v = prefs.getString("last_any", "") ?: ""
        if (v.startsWith("spp|")) return v
        val spp = prefs.getString("last_spp", "") ?: ""
        return if (spp.isNotEmpty()) "spp|$spp" else ""
    }

    /** Esquece o adaptador salvo (botão "Esquecer"). */
    fun forget() {
        prefs.edit().remove("last_spp").remove("last_ble").remove("last_native").remove("last_any").apply()
    }

    /** Último adaptador que conectou neste modo (para reconectar sozinho ao abrir o app). */
    fun last(mode: String): String = prefs.getString("last_$mode", "") ?: ""

        fun write(text: String) {
        (conn ?: throw IllegalStateException("Adaptador não conectado.")).write(text)
    }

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

    /* ---------------- Bluetooth clássico ---------------- */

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
