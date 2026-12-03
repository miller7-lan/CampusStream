package com.campusstream.android.net

import okhttp3.OkHttpClient
import java.net.InetAddress
import java.net.Proxy
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

object TlsPinning {

    private const val TCP_RECV_BUF_BYTES = 2 * 1024 * 1024
    private const val TCP_SEND_BUF_BYTES = 256 * 1024

    private fun tuneTcpSocket(sock: Socket): Socket {
        try {
            sock.tcpNoDelay = true
        } catch (_: Exception) {
        }
        try {
            sock.receiveBufferSize = TCP_RECV_BUF_BYTES
        } catch (_: Exception) {
        }
        try {
            sock.sendBufferSize = TCP_SEND_BUF_BYTES
        } catch (_: Exception) {
        }
        return sock
    }

    private class LowLatencySocketFactory(
        private val delegate: SocketFactory = SocketFactory.getDefault(),
    ) : SocketFactory() {
        override fun createSocket(): Socket = tuneTcpSocket(delegate.createSocket())
        override fun createSocket(host: String, port: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port))
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress, port: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            tuneTcpSocket(delegate.createSocket(address, port, localAddress, localPort))
    }

    private class LowLatencySSLSocketFactory(
        private val delegate: SSLSocketFactory,
    ) : SSLSocketFactory() {
        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
        override fun createSocket(): Socket = tuneTcpSocket(delegate.createSocket())
        override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket =
            tuneTcpSocket(delegate.createSocket(tuneTcpSocket(s), host, port, autoClose))
        override fun createSocket(host: String, port: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port))
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress, port: Int): Socket =
            tuneTcpSocket(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            tuneTcpSocket(delegate.createSocket(address, port, localAddress, localPort))
    }

    fun sha256Hex(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun buildPinnedClient(
        expectedCertSha256: String?,
        onObservedFingerprint: (String) -> Unit = {},
    ): OkHttpClient {
        val expected = expectedCertSha256
            ?.replace(":", "")
            ?.trim()
            ?.lowercase()
            ?.takeIf { it.isNotEmpty() }

        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull()
                    ?: throw CertificateException("服务端未提供 TLS 证书")
                val actual = sha256Hex(leaf)
                if (expected != null && actual != expected) {
                    throw CertificateException("证书指纹不匹配 (CERT_MISMATCH): expected=$expected actual=$actual")
                }
                onObservedFingerprint(actual)
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

        return OkHttpClient.Builder()
            // Campus LAN traffic must bypass device HTTP proxies
            .proxy(Proxy.NO_PROXY)
            .socketFactory(LowLatencySocketFactory())
            .sslSocketFactory(LowLatencySSLSocketFactory(sslContext.socketFactory), trustManager)
            .hostnameVerifier(HostnameVerifier { _, _ -> true })
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(15, TimeUnit.SECONDS)
            .build()
    }
}
