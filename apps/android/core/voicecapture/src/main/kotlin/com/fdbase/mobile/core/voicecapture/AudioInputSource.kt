package com.fdbase.mobile.core.voicecapture

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.AudioRouteKind

/**
 * Pure-native PCM audio source abstraction allowing deterministic JVM simulation alongside
 * production `AudioRecord` capture.
 */
interface AudioInputSource {
    val audioSessionId: Int
    val isCapturing: Boolean

    fun start(
        sampleRateHz: Int,
        preferredDevice: AudioInputDevice?,
        onPcmFrame: (ByteArray) -> Unit,
    ): Boolean

    fun rebind(preferredDevice: AudioInputDevice): Boolean
    fun stop()
}

/**
 * Platform routing abstraction allowing JVM unit tests to verify API 31+ `setCommunicationDevice`,
 * API 26–30 Bluetooth SCO fallback, and `AudioRecord.preferredDevice` routing & cleanup.
 */
internal interface AudioRoutingBridge {
    fun activatePreferredRoute(preferredDevice: AudioInputDevice?): AudioDeviceInfo?
    fun releaseRoute()
}

internal class AndroidAudioRoutingBridge(
    private val audioManager: AudioManager,
) : AudioRoutingBridge {
    @Volatile
    private var scoStarted: Boolean = false

    @Volatile
    private var commDeviceSet: Boolean = false

    @Suppress("DEPRECATION")
    override fun activatePreferredRoute(preferredDevice: AudioInputDevice?): AudioDeviceInfo? {
        if (preferredDevice == null) return null

        // 1. Activate system communication device / Bluetooth SCO route where applicable
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val commCandidates = runCatching { audioManager.availableCommunicationDevices }.getOrDefault(emptyList())
            val commMatch = findMatchingDevice(commCandidates, preferredDevice)
            if (commMatch != null) {
                val applied = runCatching { audioManager.setCommunicationDevice(commMatch) }.getOrDefault(false)
                if (applied) {
                    commDeviceSet = true
                    FdbLogger.i(TAG, "Applied API 31+ communication device: ${preferredDevice.kind} (id=${commMatch.id})")
                }
            }
        } else if (preferredDevice.kind == AudioRouteKind.BLUETOOTH_SCO) {
            runCatching {
                audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                audioManager.startBluetoothSco()
                audioManager.isBluetoothScoOn = true
                scoStarted = true
                FdbLogger.i(TAG, "Activated API 26-30 Bluetooth SCO route")
            }.onFailure { ex ->
                FdbLogger.w(TAG, "Failed to start Bluetooth SCO", ex)
            }
        }

        // 2. Resolve matching input AudioDeviceInfo for AudioRecord.setPreferredDevice()
        val inputs = runCatching {
            audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).toList()
        }.getOrDefault(emptyList())
        return findMatchingDevice(inputs, preferredDevice)
    }

    @Suppress("DEPRECATION")
    override fun releaseRoute() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (commDeviceSet) {
                commDeviceSet = false
                runCatching { audioManager.clearCommunicationDevice() }
            }
        }
        if (scoStarted) {
            scoStarted = false
            runCatching {
                audioManager.isBluetoothScoOn = false
                audioManager.stopBluetoothSco()
                audioManager.mode = AudioManager.MODE_NORMAL
            }
        }
    }

    private fun findMatchingDevice(
        candidates: List<AudioDeviceInfo>,
        preferred: AudioInputDevice,
    ): AudioDeviceInfo? {
        if (candidates.isEmpty()) return null
        if (preferred.id > 0) {
            candidates.firstOrNull { it.id == preferred.id }?.let { return it }
        }
        return candidates.firstOrNull { info ->
            AndroidAudioRouteMonitor.classifyDeviceType(info.type) == preferred.kind
        }
    }

    companion object {
        private const val TAG = "AudioRoutingBridge"
    }
}

/**
 * Production Android `AudioRecord` implementation using `VOICE_COMMUNICATION` source
 * for optimal hardware AEC/NS/AGC support and 16kHz mono PCM16 LE output.
 *
 * Consumes `preferredDevice` via API 31+ `AudioManager.setCommunicationDevice`,
 * API 26–30 Bluetooth SCO fallback, and `AudioRecord.setPreferredDevice()`, releasing and
 * restoring system routing cleanly in [stop].
 */
class AndroidAudioRecordInputSource internal constructor(
    audioManager: AudioManager? = null,
    private val customRoutingBridge: AudioRoutingBridge? = null,
) : AudioInputSource {

    constructor() : this(audioManager = null, customRoutingBridge = null)

    constructor(context: Context) : this(
        audioManager = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager,
        customRoutingBridge = null,
    )

    @Volatile
    private var boundAudioManager: AudioManager? = audioManager

    @Volatile
    private var activeRoutingBridge: AudioRoutingBridge? =
        customRoutingBridge ?: audioManager?.let { AndroidAudioRoutingBridge(it) }

    @Volatile
    private var recorder: AudioRecord? = null

    @Volatile
    private var capturing: Boolean = false

    private var readerThread: Thread? = null
    private var activeSampleRateHz: Int = DEFAULT_SAMPLE_RATE_HZ
    private var activeCallback: ((ByteArray) -> Unit)? = null

    override val audioSessionId: Int
        get() = recorder?.audioSessionId ?: 0

    override val isCapturing: Boolean
        get() = capturing

    internal fun bindAudioManagerIfUnset(manager: AudioManager?) {
        if (manager == null || customRoutingBridge != null || boundAudioManager != null) return
        boundAudioManager = manager
        activeRoutingBridge = AndroidAudioRoutingBridge(manager)
    }

    @SuppressLint("MissingPermission")
    override fun start(
        sampleRateHz: Int,
        preferredDevice: AudioInputDevice?,
        onPcmFrame: (ByteArray) -> Unit,
    ): Boolean {
        stop()
        activeSampleRateHz = sampleRateHz
        activeCallback = onPcmFrame

        val routing = activeRoutingBridge
        val matchedNativeDevice = routing?.activatePreferredRoute(preferredDevice)

        val minBuf = runCatching {
            AudioRecord.getMinBufferSize(
                sampleRateHz,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
        }.getOrElse { ex ->
            FdbLogger.w(TAG, "AudioRecord.getMinBufferSize threw", ex)
            -1
        }
        if (minBuf <= 0) {
            FdbLogger.w(TAG, "AudioRecord.getMinBufferSize failed: $minBuf")
            routing?.releaseRoute()
            return false
        }

        val bufferSize = maxOf(minBuf * 2, sampleRateHz / 5 * 2) // >= 200ms PCM16 mono
        val audioRecord = runCatching {
            AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRateHz)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(bufferSize)
                .build()
        }.getOrElse { ex ->
            FdbLogger.e(TAG, "Failed to initialize AudioRecord", ex)
            routing?.releaseRoute()
            return false
        }

        if (audioRecord.state != AudioRecord.STATE_INITIALIZED) {
            audioRecord.release()
            routing?.releaseRoute()
            return false
        }

        if (matchedNativeDevice != null) {
            val routed = runCatching { audioRecord.setPreferredDevice(matchedNativeDevice) }.getOrDefault(false)
            FdbLogger.i(TAG, "AudioRecord.setPreferredDevice(${preferredDevice?.kind}) -> $routed")
        }

        recorder = audioRecord
        return runCatching {
            audioRecord.startRecording()
            if (audioRecord.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                throw IllegalStateException("AudioRecord failed to enter RECORDSTATE_RECORDING")
            }
            capturing = true
            val readFrameBytes = (sampleRateHz / 50) * 2 // 20ms frame
            val thread = Thread(
                {
                    val buf = ByteArray(readFrameBytes)
                    while (capturing) {
                        val read = audioRecord.read(buf, 0, buf.size)
                        if (read > 0) {
                            onPcmFrame(buf.copyOf(read))
                        }
                    }
                },
                "fdbase-audio-capture",
            )
            readerThread = thread
            thread.start()
            true
        }.getOrElse { ex ->
            FdbLogger.e(TAG, "Failed to start AudioRecord", ex)
            stop()
            false
        }
    }

    override fun rebind(preferredDevice: AudioInputDevice): Boolean {
        val cb = activeCallback ?: return false
        return start(
            sampleRateHz = activeSampleRateHz,
            preferredDevice = preferredDevice,
            onPcmFrame = cb,
        )
    }

    override fun stop() {
        capturing = false
        val thread = readerThread
        readerThread = null
        val rec = recorder
        recorder = null
        runCatching { rec?.stop() }
        runCatching { thread?.join(300L) }
        runCatching { rec?.release() }
        runCatching { activeRoutingBridge?.releaseRoute() }
    }

    companion object {
        private const val TAG = "AndroidAudioRecord"
        const val DEFAULT_SAMPLE_RATE_HZ = 16_000
    }
}
