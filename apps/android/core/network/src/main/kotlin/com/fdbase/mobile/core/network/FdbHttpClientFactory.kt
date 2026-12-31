package com.fdbase.mobile.core.network

import android.os.Build
import com.fdbase.mobile.core.security.ServerTlsConfigFactory
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.util.concurrent.TimeUnit

/**
 * Builds [OkHttpClient] instances pre-configured with:
 * - Deterministic `User-Agent: FDBase-Android/<ver> (Android <sdk>; <model>)` header
 * - Credential-safe redirect policy that strips `Authorization`, `Cookie`, `Origin`, and `X-Fdbase-*`
 *   on cross-origin redirects and blocks HTTPS -> HTTP downgrade redirects
 * - Per-server SPKI pinning (`X509ExtendedTrustManager` + companion `HostnameVerifier`) delegated
 *   strictly to `:core:security`.
 */
object FdbHttpClientFactory {
    const val DEFAULT_APP_VERSION = "0.1.0"
    private const val MAX_REDIRECTS = 5

    fun buildUserAgent(
        appVersion: String = DEFAULT_APP_VERSION,
        androidSdk: String = defaultAndroidSdk(),
        deviceModel: String = defaultDeviceModel(),
    ): String {
        val safeVer = sanitizeHeaderValue(appVersion.ifBlank { DEFAULT_APP_VERSION })
        val safeSdk = sanitizeHeaderValue(androidSdk.ifBlank { "unknown" })
        val safeModel = sanitizeHeaderValue(deviceModel.ifBlank { "Android" })
        return "FDBase-Android/$safeVer (Android $safeSdk; $safeModel)"
    }

    fun createBaseClient(
        connectTimeoutSec: Long = 15L,
        readTimeoutSec: Long = 30L,
        writeTimeoutSec: Long = 30L,
        appVersion: String = DEFAULT_APP_VERSION,
        userAgent: String = buildUserAgent(appVersion),
    ): OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(connectTimeoutSec, TimeUnit.SECONDS)
            .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
            .writeTimeout(writeTimeoutSec, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor(UserAgentInterceptor(userAgent))
            .addInterceptor(CredentialSafeRedirectInterceptor(maxRedirects = MAX_REDIRECTS))
            .build()

    fun forServerHost(
        baseClient: OkHttpClient,
        host: String,
        approvedPinsProvider: () -> Set<String>,
    ): OkHttpClient {
        val tlsConfig = ServerTlsConfigFactory.create(
            host = host,
            approvedPinsProvider = approvedPinsProvider,
        )
        return baseClient.newBuilder()
            .sslSocketFactory(tlsConfig.sslSocketFactory, tlsConfig.trustManager)
            .hostnameVerifier(tlsConfig.hostnameVerifier)
            .build()
    }

    private fun defaultAndroidSdk(): String {
        val sdk = runCatching { Build.VERSION.SDK_INT }.getOrDefault(0)
        return if (sdk > 0) sdk.toString() else "JVM"
    }

    private fun defaultDeviceModel(): String {
        val model = runCatching { Build.MODEL }.getOrNull()?.trim()
        return if (!model.isNullOrEmpty()) model else "Unknown"
    }

    private fun sanitizeHeaderValue(raw: String): String =
        raw.trim()
            .map { ch -> if (ch.code in 0x20..0x7E) ch else '_' }
            .joinToString("")
            .ifEmpty { "unknown" }

    private class UserAgentInterceptor(
        private val userAgent: String,
    ) : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val original = chain.request()
            if (original.header("User-Agent") != null) {
                return chain.proceed(original)
            }
            val updated = original.newBuilder()
                .header("User-Agent", userAgent)
                .build()
            return chain.proceed(updated)
        }
    }

    /**
     * Handles HTTP 301/302/303/307/308 redirects explicitly so manually attached `Cookie` and
     * `Authorization` headers can NEVER leak across origin boundaries (scheme, host, or port change),
     * and HTTPS -> HTTP protocol downgrades are never followed.
     */
    private class CredentialSafeRedirectInterceptor(
        private val maxRedirects: Int,
    ) : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            var currentRequest = chain.request()
            var response = chain.proceed(currentRequest)
            var redirects = 0

            while (isRedirectStatus(response.code) && redirects < maxRedirects) {
                val location = response.header("Location")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: return response
                val targetUrl = currentRequest.url.resolve(location) ?: return response

                // Never follow HTTPS -> HTTP downgrade redirects
                if (currentRequest.url.isHttps && !targetUrl.isHttps) {
                    return response
                }

                val sameOrigin = isSameOrigin(currentRequest.url, targetUrl)
                val nextRequest = buildRedirectRequest(
                    previous = currentRequest,
                    statusCode = response.code,
                    targetUrl = targetUrl,
                    preserveCredentials = sameOrigin,
                )
                response.close()
                currentRequest = nextRequest
                response = chain.proceed(currentRequest)
                redirects++
            }
            return response
        }

        private fun isRedirectStatus(code: Int): Boolean =
            code == 301 || code == 302 || code == 303 || code == 307 || code == 308

        private fun isSameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
            a.scheme.equals(b.scheme, ignoreCase = true) &&
                a.host.equals(b.host, ignoreCase = true) &&
                a.port == b.port

        private fun buildRedirectRequest(
            previous: Request,
            statusCode: Int,
            targetUrl: HttpUrl,
            preserveCredentials: Boolean,
        ): Request {
            val builder = previous.newBuilder().url(targetUrl)

            if (!preserveCredentials) {
                builder.removeHeader("Authorization")
                builder.removeHeader("Proxy-Authorization")
                builder.removeHeader("Cookie")
                builder.removeHeader("Origin")
                for (headerName in previous.headers.names()) {
                    if (headerName.startsWith("X-Fdbase-", ignoreCase = true)) {
                        builder.removeHeader(headerName)
                    }
                }
            }

            val method = previous.method
            val maintainMethod = statusCode == 307 || statusCode == 308
            if (!maintainMethod && method != "GET" && method != "HEAD") {
                builder.method("GET", null)
                builder.removeHeader("Transfer-Encoding")
                builder.removeHeader("Content-Length")
                builder.removeHeader("Content-Type")
            }

            return builder.build()
        }
    }
}
