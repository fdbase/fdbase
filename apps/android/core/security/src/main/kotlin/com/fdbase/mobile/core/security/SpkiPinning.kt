package com.fdbase.mobile.core.security

import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager

/**
 * Metadata extracted from an X.509 server certificate for L2 TOFU confirmation UI.
 */
data class CertificateInspection(
    val subjectDn: String,
    val issuerDn: String,
    val spkiSha256: String,
    val validFromEpochMs: Long,
    val validUntilEpochMs: Long,
)

/**
 * Thrown when a server presents a certificate untrusted by the OS trust store and no SPKI pin
 * has been approved yet for that server (TOFU prompt candidate).
 */
class UntrustedCertificateException(
    val host: String,
    val subjectDn: String,
    val spkiSha256: String,
    val validUntil: Long,
    cause: Throwable? = null,
) : CertificateException(
    "Server certificate for $host is not trusted by system trust store ($spkiSha256)",
    cause,
)

/**
 * Thrown when a server with existing user-approved SPKI pins presents a certificate chain
 * whose public keys do not match any approved pin. Hard-blocks to prevent MITM attacks.
 */
class SpkiPinMismatchException(
    val host: String,
    val subjectDn: String,
    val expectedPins: Set<String>,
    val actualSpkiSha256: String,
    val validUntil: Long,
    cause: Throwable? = null,
) : CertificateException(
    "SPKI pin mismatch for $host: actual=$actualSpkiSha256",
    cause,
)

/**
 * Computes canonical `sha256/<base64(SHA-256(SubjectPublicKeyInfo))>` pins from X.509 certificates.
 */
object SpkiCertificateInspector {
    private const val PIN_PREFIX = "sha256/"
    private val validBase64Sha256Regex = Regex("""^sha256/[A-Za-z0-9+/]{43}=$""")

    fun computeSpkiSha256Pin(certificate: X509Certificate): String {
        val encodedSpki = certificate.publicKey.encoded
        val digest = MessageDigest.getInstance("SHA-256").digest(encodedSpki)
        val b64 = Base64.getEncoder().encodeToString(digest)
        return "$PIN_PREFIX$b64"
    }

    fun inspect(certificate: X509Certificate): CertificateInspection =
        CertificateInspection(
            subjectDn = certificate.subjectX500Principal.name,
            issuerDn = certificate.issuerX500Principal.name,
            spkiSha256 = computeSpkiSha256Pin(certificate),
            validFromEpochMs = certificate.notBefore.time,
            validUntilEpochMs = certificate.notAfter.time,
        )

    fun isValidSpkiPin(pin: String): Boolean = validBase64Sha256Regex.matches(pin.trim())
}

/**
 * TLS trust manager extending [X509ExtendedTrustManager] that combines system CA validation with
 * per-server TOFU SPKI SHA-256 pinning (supporting both leaf pins and private Enterprise CA pins).
 *
 * Security invariants:
 * - Never trusts arbitrary certificates.
 * - If per-server SPKI pins exist, the presented chain MUST match an approved leaf pin OR
 *   cryptographically chain to an approved CA pin (with valid CA basicConstraints, keyUsage,
 *   issuer DN linkage, signatures, and validity windows), or [SpkiPinMismatchException] is thrown.
 * - Private Enterprise CA non-leaf pins do NOT erroneously require the private CA to be present
 *   in the system root trust store.
 * - If no SPKI pins exist, validates against the platform default [X509TrustManager]; if untrusted,
 *   throws [UntrustedCertificateException] carrying leaf metadata for L2 TOFU user confirmation.
 */
class SpkiPinningTrustManager(
    private val host: String,
    private val approvedPinsProvider: () -> Set<String>,
    private val systemTrustManager: X509TrustManager = defaultSystemTrustManager(),
) : X509ExtendedTrustManager() {

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        systemTrustManager.checkClientTrusted(chain, authType)
    }

    override fun checkClientTrusted(
        chain: Array<out X509Certificate>?,
        authType: String?,
        socket: Socket?,
    ) {
        val extended = systemTrustManager as? X509ExtendedTrustManager
        if (extended != null) {
            extended.checkClientTrusted(chain, authType, socket)
        } else {
            systemTrustManager.checkClientTrusted(chain, authType)
        }
    }

    override fun checkClientTrusted(
        chain: Array<out X509Certificate>?,
        authType: String?,
        engine: SSLEngine?,
    ) {
        val extended = systemTrustManager as? X509ExtendedTrustManager
        if (extended != null) {
            extended.checkClientTrusted(chain, authType, engine)
        } else {
            systemTrustManager.checkClientTrusted(chain, authType)
        }
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        verifyServerChain(chain) {
            systemTrustManager.checkServerTrusted(chain, authType)
        }
    }

    override fun checkServerTrusted(
        chain: Array<out X509Certificate>?,
        authType: String?,
        socket: Socket?,
    ) {
        verifyServerChain(chain) {
            val extended = systemTrustManager as? X509ExtendedTrustManager
            if (extended != null) {
                extended.checkServerTrusted(chain, authType, socket)
            } else {
                systemTrustManager.checkServerTrusted(chain, authType)
            }
        }
    }

    override fun checkServerTrusted(
        chain: Array<out X509Certificate>?,
        authType: String?,
        engine: SSLEngine?,
    ) {
        verifyServerChain(chain) {
            val extended = systemTrustManager as? X509ExtendedTrustManager
            if (extended != null) {
                extended.checkServerTrusted(chain, authType, engine)
            } else {
                systemTrustManager.checkServerTrusted(chain, authType)
            }
        }
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> =
        systemTrustManager.acceptedIssuers

    private fun verifyServerChain(
        chain: Array<out X509Certificate>?,
        delegateSystemCheck: () -> Unit,
    ) {
        if (chain == null || chain.isEmpty()) {
            throw CertificateException("Server presented an empty certificate chain for $host")
        }
        val leaf = chain[0]
        val leafPin = SpkiCertificateInspector.computeSpkiSha256Pin(leaf)
        val subjectDn = leaf.subjectX500Principal.name
        val validUntil = leaf.notAfter.time

        val approvedPins = approvedPinsProvider()
            .asSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toSet()

        if (approvedPins.isNotEmpty()) {
            // 1. Exact leaf SPKI pin match (TLS handshake CertificateVerify proves leaf key possession)
            if (leafPin in approvedPins) {
                leaf.checkValidity()
                return
            }

            // 2. Non-leaf (Private / Enterprise CA) pin match:
            //    Verify full cryptographic chain linkage, CA basicConstraints / pathLen / keyCertSign,
            //    DN chaining, and validity windows from leaf up to the pinned trust anchor.
            //    Does NOT fall back to system root store so private Enterprise CAs succeed.
            val pinnedCaIndex = findMatchingNonLeafIndex(chain, approvedPins)
            if (pinnedCaIndex > 0) {
                try {
                    verifyChainUpToPinnedAnchor(chain, pinnedCaIndex)
                    return
                } catch (ex: Exception) {
                    throw SpkiPinMismatchException(
                        host = host,
                        subjectDn = subjectDn,
                        expectedPins = approvedPins,
                        actualSpkiSha256 = leafPin,
                        validUntil = validUntil,
                        cause = ex,
                    )
                }
            }

            throw SpkiPinMismatchException(
                host = host,
                subjectDn = subjectDn,
                expectedPins = approvedPins,
                actualSpkiSha256 = leafPin,
                validUntil = validUntil,
            )
        }

        try {
            delegateSystemCheck()
        } catch (ex: CertificateException) {
            throw UntrustedCertificateException(
                host = host,
                subjectDn = subjectDn,
                spkiSha256 = leafPin,
                validUntil = validUntil,
                cause = ex,
            )
        }
    }

    companion object {
        private const val KEY_USAGE_KEY_CERT_SIGN_BIT = 5

        internal fun findMatchingNonLeafIndex(
            chain: Array<out X509Certificate>,
            approvedPins: Set<String>,
        ): Int {
            for (i in 1 until chain.size) {
                if (SpkiCertificateInspector.computeSpkiSha256Pin(chain[i]) in approvedPins) {
                    return i
                }
            }
            return -1
        }

        internal fun verifyChainUpToPinnedAnchor(
            chain: Array<out X509Certificate>,
            anchorIndex: Int,
        ) {
            require(anchorIndex in 1 until chain.size) {
                "Pinned CA anchor index out of range"
            }
            chain[0].checkValidity()
            for (i in 0 until anchorIndex) {
                val subjectCert = chain[i]
                val issuerCert = chain[i + 1]
                subjectCert.checkValidity()
                issuerCert.checkValidity()
                val basicConstraints = issuerCert.basicConstraints
                if (basicConstraints < 0) {
                    throw CertificateException("Non-CA certificate cannot vouch for leaf certificate")
                }
                // RFC 5280 pathLenConstraint: at step i, there are `i` intermediate CA certs below issuerCert
                if (basicConstraints < i) {
                    throw CertificateException("CA pathLenConstraint violated at depth $i")
                }
                val keyUsage = issuerCert.keyUsage
                if (keyUsage != null && (keyUsage.size <= KEY_USAGE_KEY_CERT_SIGN_BIT || !keyUsage[KEY_USAGE_KEY_CERT_SIGN_BIT])) {
                    throw CertificateException("Issuer certificate lacks keyCertSign KeyUsage")
                }
                if (subjectCert.issuerX500Principal != issuerCert.subjectX500Principal) {
                    throw CertificateException("Certificate issuer DN does not match parent subject DN")
                }
                subjectCert.verify(issuerCert.publicKey)
            }
        }

        fun defaultSystemTrustManager(): X509TrustManager {
            val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            factory.init(null as KeyStore?)
            return factory.trustManagers
                .filterIsInstance<X509TrustManager>()
                .firstOrNull()
                ?: throw IllegalStateException("No default system X509TrustManager available")
        }
    }
}

/**
 * Companion [HostnameVerifier] for TOFU-pinned private-LAN servers.
 *
 * Delegates to [defaultVerifier] first. Only when the peer certificate fails standard SAN/CN
 * verification (e.g. a private-LAN IP self-signed cert lacking an IP-SAN) AND:
 * 1. `hostname` exactly matches [expectedHost] (case-insensitive), AND
 * 2. [approvedPinsProvider] returns non-empty user-approved SPKI pins for [expectedHost], AND
 * 3. The TLS session's peer X.509 chain strictly satisfies those SPKI pins (exact leaf pin or
 *    cryptographically verified private CA chain),
 * will the handshake be accepted. All unpinned or mismatched hosts strictly fail closed.
 */
class SpkiPinnedHostnameVerifier(
    private val expectedHost: String,
    private val approvedPinsProvider: () -> Set<String>,
    private val defaultVerifier: HostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
) : HostnameVerifier {

    override fun verify(hostname: String?, session: SSLSession?): Boolean {
        if (hostname.isNullOrBlank() || session == null) return false
        if (defaultVerifier.verify(hostname, session)) {
            return true
        }
        val cleanTarget = expectedHost.trim()
        if (cleanTarget.isEmpty() || !hostname.trim().equals(cleanTarget, ignoreCase = true)) {
            return false
        }
        val approvedPins = approvedPinsProvider()
            .asSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toSet()
        if (approvedPins.isEmpty()) {
            return false
        }

        val peerCerts = runCatching { session.peerCertificates }.getOrNull() ?: return false
        if (peerCerts.isEmpty()) return false
        val x509Chain = peerCerts.map { it as? X509Certificate ?: return false }.toTypedArray()
        val leaf = x509Chain[0]
        val leafPin = SpkiCertificateInspector.computeSpkiSha256Pin(leaf)
        if (leafPin in approvedPins) {
            return runCatching { leaf.checkValidity(); true }.getOrDefault(false)
        }
        val anchorIdx = SpkiPinningTrustManager.findMatchingNonLeafIndex(x509Chain, approvedPins)
        if (anchorIdx > 0) {
            return runCatching {
                SpkiPinningTrustManager.verifyChainUpToPinnedAnchor(x509Chain, anchorIdx)
                true
            }.getOrDefault(false)
        }
        return false
    }
}

/**
 * Encapsulates a configured [SSLSocketFactory], [X509ExtendedTrustManager], and companion
 * [HostnameVerifier] created inside `:core:security` so `:core:network` never directly touches
 * raw `X509TrustManager` APIs.
 */
data class ServerTlsConfig(
    val sslSocketFactory: SSLSocketFactory,
    val trustManager: X509TrustManager,
    val hostnameVerifier: HostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
)

object ServerTlsConfigFactory {
    fun create(
        host: String,
        approvedPinsProvider: () -> Set<String>,
        systemTrustManager: X509TrustManager = SpkiPinningTrustManager.defaultSystemTrustManager(),
        defaultHostnameVerifier: HostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
    ): ServerTlsConfig {
        val trustManager = SpkiPinningTrustManager(
            host = host,
            approvedPinsProvider = approvedPinsProvider,
            systemTrustManager = systemTrustManager,
        )
        val hostnameVerifier = SpkiPinnedHostnameVerifier(
            expectedHost = host,
            approvedPinsProvider = approvedPinsProvider,
            defaultVerifier = defaultHostnameVerifier,
        )
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf(trustManager), SecureRandom())
        return ServerTlsConfig(
            sslSocketFactory = sslContext.socketFactory,
            trustManager = trustManager,
            hostnameVerifier = hostnameVerifier,
        )
    }
}
