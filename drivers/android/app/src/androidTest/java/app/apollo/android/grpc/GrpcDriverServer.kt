// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.
// Every call must carry the session token from the host (SessionTokenInterceptor).

package app.apollo.android.grpc

import io.grpc.Grpc
import io.grpc.InsecureServerCredentials
import io.grpc.Metadata
import io.grpc.Server
import io.grpc.ServerCall
import io.grpc.ServerCallHandler
import io.grpc.ServerInterceptor
import io.grpc.ServerInterceptors
import io.grpc.Status
import java.security.MessageDigest
import app.apollo.android.debugLog
import app.apollo.android.errorLog
import java.util.concurrent.TimeUnit

/**
 * gRPC server for the Android driver.
 *
 * Starts a gRPC server on the specified port and handles incoming RPC calls
 * from the TypeScript client (packages/device-node).
 */
/**
 * Rejects every call whose `x-apollo-token` metadata is not this session's
 * token. The forwarded port is reachable by any process on the host (and the
 * device port by any app on the device), so without this anyone could drive
 * the device, and a host that reached another session's driver would not know.
 */
class SessionTokenInterceptor(token: String) : ServerInterceptor {
    private val expected = token.toByteArray(Charsets.UTF_8)

    override fun <ReqT, RespT> interceptCall(
        call: ServerCall<ReqT, RespT>,
        headers: Metadata,
        next: ServerCallHandler<ReqT, RespT>,
    ): ServerCall.Listener<ReqT> {
        val got = headers.get(TOKEN_KEY)?.toByteArray(Charsets.UTF_8)
        if (got == null || !MessageDigest.isEqual(got, expected)) {
            call.close(Status.UNAUTHENTICATED.withDescription("missing or wrong apollo session token"), Metadata())
            return object : ServerCall.Listener<ReqT>() {}
        }
        return next.startCall(call, headers)
    }

    companion object {
        val TOKEN_KEY: Metadata.Key<String> = Metadata.Key.of("x-apollo-token", Metadata.ASCII_STRING_MARSHALLER)
    }
}

class GrpcDriverServer(private val port: Int, private val token: String?) {
    private var server: Server? = null
    private var driverService: DriverServiceImpl? = null

    companion object {
        private var instance: GrpcDriverServer? = null

        @Synchronized
        fun start(port: Int, token: String?) {
            instance?.stop()
            instance = GrpcDriverServer(port, token)
            instance?.start()
        }

        @Synchronized
        fun stop() {
            instance?.stop()
            instance = null
        }

        fun getInstance(): GrpcDriverServer? = instance
    }

    fun start() {
        try {
            // Create service instance so we can call cleanup() on shutdown
            val service = DriverServiceImpl()
            driverService = service

            // apollo-run: the host always passes a token; a manual start without
            // one (development only) runs unauthenticated and says so.
            val definition = if (token.isNullOrEmpty()) {
                errorLog("gRPC: no session token passed; the driver accepts unauthenticated calls")
                service.bindService()
            } else {
                ServerInterceptors.intercept(service, SessionTokenInterceptor(token))
            }

            // Use Grpc.newServerBuilderForPort for OkHttp provider compatibility
            // apollo-run: the host pings every 10 s while a call runs. The default allows one ping in
            // 5 minutes, so a call that stayed quiet for half a minute lost its connection.
            server = Grpc.newServerBuilderForPort(port, InsecureServerCredentials.create())
                .permitKeepAliveTime(5, TimeUnit.SECONDS)
                .addService(definition)
                .build()
                .start()

            debugLog("gRPC server started on port $port")

            // Handle server termination gracefully
            // Note: Calls shutdown() directly to avoid potential issues with stop() wrapper
            Runtime.getRuntime().addShutdownHook(Thread {
                debugLog("Shutting down gRPC server due to JVM shutdown")
                shutdown()
            })
        } catch (e: Exception) {
            errorLog("Failed to start gRPC server: ${e.message}")
            throw e
        }
    }

    fun stop() {
        try {
            shutdown()
        } catch (e: Exception) {
            errorLog("Error stopping gRPC server: ${e.message}")
        }
    }

    /**
     * Internal shutdown method that performs the actual cleanup.
     * Uses the server reference as a guard - if null, cleanup already happened.
     * Synchronized to ensure thread safety during concurrent stop/start calls.
     */
    @Synchronized
    private fun shutdown() {
        val srv = server ?: return
        server = null  // Clear immediately to prevent re-entry

        debugLog("Stopping gRPC server...")
        
        // Clean up DriverServiceImpl resources (cancels streamingScope)
        driverService?.cleanup()
        driverService = null
        srv.shutdown()
        if (!srv.awaitTermination(5, TimeUnit.SECONDS)) {
            debugLog("Forcing gRPC server shutdown...")
            srv.shutdownNow()
        }
        debugLog("gRPC server stopped")
    }

//    fun blockUntilShutdown() {
//        server?.awaitTermination()
//    }

//    fun isRunning(): Boolean = server != null && !server!!.isShutdown && !server!!.isTerminated
}
