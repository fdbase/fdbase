package com.fdbase.mobile.core.security

import org.junit.jupiter.api.Assertions.assertDoesNotThrow
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Principal
import java.security.PublicKey
import java.security.Signature
import java.security.SignatureException
import java.security.cert.Certificate
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.Date
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSessionContext
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal

class SpkiPinningTest {

    @Test
    fun `SpkiPinningTrustManager extends X509ExtendedTrustManager and computes canonical SPKI pin`() {
        val cert = fakeCert("CN=fdbase.lan")
        val expectedDigest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
        val expectedPin = "sha256/${Base64.getEncoder().encodeToString(expectedDigest)}"

        val actualPin = SpkiCertificateInspector.computeSpkiSha256Pin(cert)
        assertEquals(expectedPin, actualPin)
        assertTrue(SpkiCertificateInspector.isValidSpkiPin(actualPin))
        assertFalse(SpkiCertificateInspector.isValidSpkiPin("sha1/not-valid"))
        assertFalse(SpkiCertificateInspector.isValidSpkiPin("sha256/short"))

        val inspection = SpkiCertificateInspector.inspect(cert)
        assertEquals("CN=fdbase.lan", inspection.subjectDn)
        assertEquals(expectedPin, inspection.spkiSha256)

        val tm = SpkiPinningTrustManager(
            host = "fdbase.lan",
            approvedPinsProvider = { setOf(expectedPin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = false),
        )
        assertTrue(tm is X509ExtendedTrustManager)
        assertDoesNotThrow {
            tm.checkServerTrusted(arrayOf(cert), "RSA", null as java.net.Socket?)
            tm.checkServerTrusted(arrayOf(cert), "RSA", null as javax.net.ssl.SSLEngine?)
        }
    }

    @Test
    fun `unpinned server delegates to system trust manager and accepts trusted certs`() {
        val cert = fakeCert("CN=fdbase.example.com")
        val tm = SpkiPinningTrustManager(
            host = "fdbase.example.com",
            approvedPinsProvider = { emptySet() },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = true),
        )

        assertDoesNotThrow {
            tm.checkServerTrusted(arrayOf(cert), "RSA")
        }
    }

    @Test
    fun `unpinned self-signed cert throws UntrustedCertificateException with TOFU metadata`() {
        val cert = fakeCert("CN=lan.fdbase.local")
        val expectedPin = SpkiCertificateInspector.computeSpkiSha256Pin(cert)
        val tm = SpkiPinningTrustManager(
            host = "lan.fdbase.local",
            approvedPinsProvider = { emptySet() },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = false),
        )

        val ex = assertThrows(UntrustedCertificateException::class.java) {
            tm.checkServerTrusted(arrayOf(cert), "RSA")
        }
        assertEquals("lan.fdbase.local", ex.host)
        assertEquals("CN=lan.fdbase.local", ex.subjectDn)
        assertEquals(expectedPin, ex.spkiSha256)
        assertEquals(cert.notAfter.time, ex.validUntil)
    }

    @Test
    fun `pinned self-signed cert succeeds when SPKI pin matches`() {
        val cert = fakeCert("CN=lan.fdbase.local")
        val pin = SpkiCertificateInspector.computeSpkiSha256Pin(cert)
        val tm = SpkiPinningTrustManager(
            host = "lan.fdbase.local",
            approvedPinsProvider = { setOf(pin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = false),
        )

        assertDoesNotThrow {
            tm.checkServerTrusted(arrayOf(cert), "RSA")
        }
    }

    @Test
    fun `private enterprise CA non-leaf pin succeeds without falling back to system root store`() {
        val caKeys = generateRsaKeyPair()
        val leafKeys = generateRsaKeyPair()
        val caCert = fakeCert(
            subject = "CN=Corp Private Root CA",
            issuer = "CN=Corp Private Root CA",
            keyPair = caKeys,
            signedBy = caKeys,
            basicConstraints = 1,
            keyUsage = BooleanArray(9) { idx -> idx == 5 }, // keyCertSign
        )
        val leafCert = fakeCert(
            subject = "CN=fdbase.internal",
            issuer = "CN=Corp Private Root CA",
            keyPair = leafKeys,
            signedBy = caKeys,
            basicConstraints = -1,
        )
        val caPin = SpkiCertificateInspector.computeSpkiSha256Pin(caCert)

        // System trust store does NOT know about Corp Private Root CA
        val tm = SpkiPinningTrustManager(
            host = "fdbase.internal",
            approvedPinsProvider = { setOf(caPin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = false),
        )

        assertDoesNotThrow {
            tm.checkServerTrusted(arrayOf(leafCert, caCert), "RSA")
        }

        // Tampered leaf signed by wrong key MUST be rejected even with pinned private CA in chain
        val attackerKeys = generateRsaKeyPair()
        val forgedLeaf = fakeCert(
            subject = "CN=fdbase.internal",
            issuer = "CN=Corp Private Root CA",
            keyPair = attackerKeys,
            signedBy = attackerKeys, // NOT signed by caKeys!
            basicConstraints = -1,
        )
        assertThrows(SpkiPinMismatchException::class.java) {
            tm.checkServerTrusted(arrayOf(forgedLeaf, caCert), "RSA")
        }
    }

    @Test
    fun `pinned server hard-blocks mismatched cert even if system trust store would accept`() {
        val originalCert = fakeCert("CN=corp.fdbase.example")
        val rogueCert = fakeCert("CN=corp.fdbase.example")
        val approvedPin = SpkiCertificateInspector.computeSpkiSha256Pin(originalCert)
        val roguePin = SpkiCertificateInspector.computeSpkiSha256Pin(rogueCert)

        val tm = SpkiPinningTrustManager(
            host = "corp.fdbase.example",
            approvedPinsProvider = { setOf(approvedPin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = true),
        )

        val ex = assertThrows(SpkiPinMismatchException::class.java) {
            tm.checkServerTrusted(arrayOf(rogueCert), "RSA")
        }
        assertEquals("corp.fdbase.example", ex.host)
        assertEquals(setOf(approvedPin), ex.expectedPins)
        assertEquals(roguePin, ex.actualSpkiSha256)
    }

    @Test
    fun `forged chain appending victim pinned leaf behind attacker leaf is hard-blocked`() {
        val victimPinnedCert = fakeCert("CN=corp.fdbase.example")
        val attackerLeafCert = fakeCert("CN=corp.fdbase.example")
        val approvedPin = SpkiCertificateInspector.computeSpkiSha256Pin(victimPinnedCert)
        val attackerPin = SpkiCertificateInspector.computeSpkiSha256Pin(attackerLeafCert)

        val tmUntrusted = SpkiPinningTrustManager(
            host = "corp.fdbase.example",
            approvedPinsProvider = { setOf(approvedPin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = false),
        )
        val ex1 = assertThrows(SpkiPinMismatchException::class.java) {
            tmUntrusted.checkServerTrusted(arrayOf(attackerLeafCert, victimPinnedCert), "RSA")
        }
        assertEquals(attackerPin, ex1.actualSpkiSha256)

        val tmPermissive = SpkiPinningTrustManager(
            host = "corp.fdbase.example",
            approvedPinsProvider = { setOf(approvedPin) },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = true),
        )
        val ex2 = assertThrows(SpkiPinMismatchException::class.java) {
            tmPermissive.checkServerTrusted(arrayOf(attackerLeafCert, victimPinnedCert), "RSA")
        }
        assertEquals(attackerPin, ex2.actualSpkiSha256)
    }

    @Test
    fun `SpkiPinnedHostnameVerifier allows TOFU-pinned LAN cert without IP-SAN but rejects unpinned or wrong host`() {
        val lanCert = fakeCert("CN=fdbase-lan-selfsigned")
        val lanPin = SpkiCertificateInspector.computeSpkiSha256Pin(lanCert)
        val otherCert = fakeCert("CN=attacker")
        val rejectingDefault = HostnameVerifier { _, _ -> false }
        val acceptingDefault = HostnameVerifier { _, _ -> true }

        val pinnedVerifier = SpkiPinnedHostnameVerifier(
            expectedHost = "192.168.1.50",
            approvedPinsProvider = { setOf(lanPin) },
            defaultVerifier = rejectingDefault,
        )

        // Matching host + matching SPKI pin -> allowed even without IP-SAN
        assertTrue(pinnedVerifier.verify("192.168.1.50", fakeSslSession(arrayOf(lanCert))))

        // Different host with same cert -> strictly rejected
        assertFalse(pinnedVerifier.verify("192.168.1.99", fakeSslSession(arrayOf(lanCert))))

        // Matching host with mismatched cert -> strictly rejected
        assertFalse(pinnedVerifier.verify("192.168.1.50", fakeSslSession(arrayOf(otherCert))))

        // Unpinned host -> strictly delegates to default verifier (fails closed)
        val unpinnedVerifier = SpkiPinnedHostnameVerifier(
            expectedHost = "192.168.1.50",
            approvedPinsProvider = { emptySet() },
            defaultVerifier = rejectingDefault,
        )
        assertFalse(unpinnedVerifier.verify("192.168.1.50", fakeSslSession(arrayOf(lanCert))))

        // Standard CA-verified host passes via default verifier
        val standardVerifier = SpkiPinnedHostnameVerifier(
            expectedHost = "cloud.fdbase.example",
            approvedPinsProvider = { emptySet() },
            defaultVerifier = acceptingDefault,
        )
        assertTrue(standardVerifier.verify("cloud.fdbase.example", fakeSslSession(arrayOf(lanCert))))
    }

    @Test
    fun `empty certificate chain is always rejected`() {
        val tm = SpkiPinningTrustManager(
            host = "fdbase.example.com",
            approvedPinsProvider = { emptySet() },
            systemTrustManager = fakeSystemTrustManager(shouldTrust = true),
        )

        assertThrows(CertificateException::class.java) {
            tm.checkServerTrusted(emptyArray(), "RSA")
        }
    }

    private fun generateRsaKeyPair(): KeyPair {
        val kpg = KeyPairGenerator.getInstance("RSA")
        kpg.initialize(2048)
        return kpg.generateKeyPair()
    }

    private fun fakeSystemTrustManager(shouldTrust: Boolean): X509TrustManager =
        object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                if (!shouldTrust) {
                    throw CertificateException("Untrusted by mock system trust store")
                }
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

    private fun fakeSslSession(peerCerts: Array<Certificate>): SSLSession =
        object : SSLSession {
            override fun getPeerCertificates(): Array<Certificate> = peerCerts
            override fun getId(): ByteArray = ByteArray(0)
            override fun getSessionContext(): SSLSessionContext? = null
            override fun getCreationTime(): Long = 0L
            override fun getLastAccessedTime(): Long = 0L
            override fun invalidate() = Unit
            override fun isValid(): Boolean = true
            override fun putValue(name: String?, value: Any?) = Unit
            override fun getValue(name: String?): Any? = null
            override fun removeValue(name: String?) = Unit
            override fun getValueNames(): Array<String> = emptyArray()
            override fun getLocalCertificates(): Array<Certificate>? = null
            @Deprecated("Deprecated in Java")
            override fun getPeerCertificateChain(): Array<javax.security.cert.X509Certificate> = emptyArray()
            override fun getPeerPrincipal(): Principal? = null
            override fun getLocalPrincipal(): Principal? = null
            override fun getCipherSuite(): String = "TLS_AES_256_GCM_SHA384"
            override fun getProtocol(): String = "TLSv1.3"
            override fun getPeerHost(): String = "192.168.1.50"
            override fun getPeerPort(): Int = 443
            override fun getPacketBufferSize(): Int = 0
            override fun getApplicationBufferSize(): Int = 0
        }

    private fun fakeCert(
        subject: String,
        issuer: String = subject,
        keyPair: KeyPair = generateRsaKeyPair(),
        signedBy: KeyPair = keyPair,
        basicConstraints: Int = -1,
        keyUsage: BooleanArray? = null,
    ): X509Certificate {
        val now = System.currentTimeMillis()
        val notBefore = Date(now - 60_000L)
        val notAfter = Date(now + 86_400_000L)
        val subjectPrincipal = X500Principal(subject)
        val issuerPrincipal = X500Principal(issuer)
        val tbs = "$subject|$issuer|${Base64.getEncoder().encodeToString(keyPair.public.encoded)}".toByteArray()
        val sigBytes = Signature.getInstance("SHA256withRSA").run {
            initSign(signedBy.private)
            update(tbs)
            sign()
        }

        return object : X509Certificate() {
            override fun getPublicKey(): PublicKey = keyPair.public
            override fun getSubjectX500Principal(): X500Principal = subjectPrincipal
            override fun getIssuerX500Principal(): X500Principal = issuerPrincipal
            override fun getNotBefore(): Date = notBefore
            override fun getNotAfter(): Date = notAfter
            override fun checkValidity() = checkValidity(Date())
            override fun checkValidity(date: Date) {
                if (date.before(notBefore) || date.after(notAfter)) {
                    throw CertificateException("Certificate outside validity window")
                }
            }
            override fun getVersion(): Int = 3
            override fun getSerialNumber(): BigInteger = BigInteger.ONE
            override fun getIssuerDN(): Principal = issuerPrincipal
            override fun getSubjectDN(): Principal = subjectPrincipal
            override fun getTBSCertificate(): ByteArray = tbs
            override fun getSignature(): ByteArray = sigBytes
            override fun getSigAlgName(): String = "SHA256withRSA"
            override fun getSigAlgOID(): String = "1.2.840.113549.1.1.11"
            override fun getSigAlgParams(): ByteArray? = null
            override fun getIssuerUniqueID(): BooleanArray? = null
            override fun getSubjectUniqueID(): BooleanArray? = null
            override fun getKeyUsage(): BooleanArray? = keyUsage
            override fun getBasicConstraints(): Int = basicConstraints
            override fun getEncoded(): ByteArray = keyPair.public.encoded
            override fun verify(key: PublicKey?) {
                val verifier = Signature.getInstance("SHA256withRSA")
                verifier.initVerify(key)
                verifier.update(tbs)
                if (!verifier.verify(sigBytes)) {
                    throw SignatureException("Certificate signature verification failed")
                }
            }
            override fun verify(key: PublicKey?, sigProvider: String?) = verify(key)
            override fun toString(): String = "FakeX509Certificate($subject)"
            override fun hasUnsupportedCriticalExtension(): Boolean = false
            override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
            override fun getNonCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
            override fun getExtensionValue(oid: String?): ByteArray? = null
        }
    }
}
