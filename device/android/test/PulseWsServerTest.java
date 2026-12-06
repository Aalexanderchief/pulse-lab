import com.pulse.enclave.EnclaveContracts;
import com.pulse.enclave.PulseCrypto;

import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Pure-JVM integration test for PulseWsServer using real raw-socket RFC 6455 clients.
 */
public final class PulseWsServerTest {
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final String TEST_NONCE = "522a0e982f4f7be7d6b91fb8187918c8";
    private static final String TEST_CTX = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static final String TEST_DEVICE_ID = "pulse-phone-01";
    private static final String TEST_DEVICE_KEY = "test-device-key";

    public static void main(String[] args) throws Exception {
        Class<?> serverClass = loadPulseWsServerClass();
        testOriginAllowlistAndSingleClient(serverClass);
        testProtocolHelloPingStartAndVerdict(serverClass);
        testDisconnectMidCheckCancelsRunner(serverClass);
        testAsyncRunnerBusyAndCancelBeforeRelease(serverClass);
        testDeeplyNestedJsonRejected(serverClass);
        testStopSendsGoingAwayClose(serverClass);
        System.out.println("PulseWsServerTest: all RFC 6455, Origin, single-client, and v0.2 protocol assertions passed.");
    }

    private static Class<?> loadPulseWsServerClass() throws Exception {
        try {
            return Class.forName("com.pulse.enclave.PulseWsServer");
        } catch (ClassNotFoundException ignored) {
            // build.sh compiles PulseCrypto + EnclaveContracts + test/*.java; compile PulseWsServer.java here.
        }
        File src = new File("src/com/pulse/enclave/PulseWsServer.java");
        if (!src.isFile()) {
            URL loc = PulseWsServerTest.class.getProtectionDomain().getCodeSource().getLocation();
            File base = new File(loc.toURI()).getParentFile().getParentFile();
            src = new File(base, "src/com/pulse/enclave/PulseWsServer.java");
        }
        if (!src.isFile()) {
            throw new AssertionError("Cannot locate PulseWsServer.java at " + src.getAbsolutePath());
        }

        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            throw new AssertionError("No system JavaCompiler available");
        }
        Path tmpDir = Files.createTempDirectory("pulse-ws-test-classes");
        tmpDir.toFile().deleteOnExit();

        ByteArrayOutputStream err = new ByteArrayOutputStream();
        int rc = compiler.run(null, null, err,
                "--release", "11",
                "-cp", System.getProperty("java.class.path"),
                "-d", tmpDir.toString(),
                src.getAbsolutePath());
        if (rc != 0) {
            throw new AssertionError("Failed to compile PulseWsServer.java:\n" + err.toString(StandardCharsets.UTF_8));
        }
        URLClassLoader loader = new URLClassLoader(
                new URL[]{tmpDir.toUri().toURL()},
                PulseWsServerTest.class.getClassLoader());
        return loader.loadClass("com.pulse.enclave.PulseWsServer");
    }

    private static ServerHandle startServer(
            Class<?> serverClass,
            EnclaveContracts.EnclaveRunner runner,
            EnclaveContracts.ServerStatusListener status) throws Exception {
        Constructor<?> ctor = serverClass.getConstructor(
                int.class,
                EnclaveContracts.EnclaveRunner.class,
                EnclaveContracts.ServerStatusListener.class);
        Object instance = ctor.newInstance(0, runner, status);
        Method start = serverClass.getMethod("start");
        Method stop = serverClass.getMethod("stop");
        Method getBoundPort = serverClass.getMethod("getBoundPort");
        start.invoke(instance);
        int port = (Integer) getBoundPort.invoke(instance);
        assertTrue("ephemeral port > 0", port > 0);
        return new ServerHandle(instance, stop, port);
    }

    private static void testOriginAllowlistAndSingleClient(Class<?> serverClass) throws Exception {
        RecordingStatus status = new RecordingStatus();
        MockRunner runner = new MockRunner();
        ServerHandle srv = startServer(serverClass, runner, status);
        try {
            assertTrue("onListening called", status.listeningPort.get() == srv.port);

            // Disallowed origins -> 403 Forbidden
            for (String badOrigin : new String[]{
                    "https://evil.com",
                    "http://localhost.evil.com",
                    "http://127.0.0.1.evil.com",
                    "null"
            }) {
                RawHttpResponse resp = RawWsClient.sendHandshakeOnly(srv.port, badOrigin);
                assertEq("rejected origin " + badOrigin, resp.statusCode, 403);
            }

            // Allowed origins -> 101 Switching Protocols
            for (String goodOrigin : new String[]{
                    null,
                    "http://localhost:5173",
                    "https://localhost",
                    "http://127.0.0.1:8080",
                    "https://127.0.0.1:443"
            }) {
                try (RawWsClient c = RawWsClient.connect(srv.port, goodOrigin)) {
                    assertEq("allowed origin " + goodOrigin, c.handshakeStatus, 101);
                    c.sendClose(1000, "done");
                    WsFrame closeReply = c.readFrame();
                    assertEq("close echo opcode", closeReply.opcode, 0x8);
                }
                Thread.sleep(25);
            }

            // Single active client lock: second client gets 409 (or close 1013) while first is active
            try (RawWsClient first = RawWsClient.connect(srv.port, "http://localhost:5173")) {
                assertEq("first client 101", first.handshakeStatus, 101);
                RawHttpResponse second = RawWsClient.sendHandshakeOnly(srv.port, "http://localhost:5173");
                if (second.statusCode == 101) {
                    // If upgraded, server must immediately close with 1013
                    throw new AssertionError("Expected 409 Conflict for second client, got 101");
                }
                assertEq("second client rejected with 409", second.statusCode, 409);

                // First client still works normally
                first.sendText("{\"cmd\":\"hello\"}");
                WsFrame hello = first.readFrame();
                assertEq("first client hello after second rejected", hello.text(),
                        "{\"type\":\"hello\",\"id\":\"pulse-phone-01\",\"fw\":\"android-0.2\","
                                + "\"pulse\":false,\"gyro\":true,\"touch\":true,"
                                + "\"camera\":false,\"ir\":false,\"leds\":false,\"sim\":false}");
                first.sendClose(1000, "bye");
                first.readFrame();
            }

            Thread.sleep(30);

            // After first closes, a new client can connect cleanly
            try (RawWsClient third = RawWsClient.connect(srv.port, null)) {
                assertEq("third client after release", third.handshakeStatus, 101);
                third.sendClose(1000, "bye");
                third.readFrame();
            }
        } finally {
            srv.close();
        }
    }

    private static void testProtocolHelloPingStartAndVerdict(Class<?> serverClass) throws Exception {
        RecordingStatus status = new RecordingStatus();
        MockRunner runner = new MockRunner();
        ServerHandle srv = startServer(serverClass, runner, status);
        try (RawWsClient client = RawWsClient.connect(srv.port, "http://127.0.0.1:5173")) {
            // Ping -> Pong
            client.sendPing("pulse-ping".getBytes(StandardCharsets.UTF_8));
            WsFrame pong = client.readFrame();
            assertEq("pong opcode", pong.opcode, 0xA);
            assertEq("pong payload", pong.text(), "pulse-ping");

            // 16-bit payload (>125 bytes) masked text frame
            String padding = "x".repeat(220);
            client.sendText("{\"cmd\":\"hello\",\"pad\":\"" + padding + "\"}");
            WsFrame helloFrame = client.readFrame();
            assertEq("hello json", helloFrame.text(),
                    "{\"type\":\"hello\",\"id\":\"pulse-phone-01\",\"fw\":\"android-0.2\","
                            + "\"pulse\":false,\"gyro\":true,\"touch\":true,"
                            + "\"camera\":false,\"ir\":false,\"leds\":false,\"sim\":false}");

            // Delimiter injection & malformed start rejections
            String[] badStarts = {
                    "{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "|inject\",\"ctx\":\"\"}",
                    "{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":\"bad|ctx\"}",
                    "{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE.toUpperCase() + "\",\"ctx\":\"\"}",
                    "{\"cmd\":\"start\",\"nonce\":\"deadbeef\",\"ctx\":\"\"}",
                    "{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":null}"
            };
            for (String bad : badStarts) {
                client.sendText(bad);
                WsFrame errFrame = client.readFrame();
                assertEq("bad-start rejected: " + bad, errFrame.text(), "{\"type\":\"error\",\"reason\":\"bad-start\"}");
            }
            assertEq("runner not called on bad-start", runner.runCount.get(), 0);

            // Backgrounded app: Android suppresses vibrator/sensors, so start must be rejected cleanly.
            Method setForeground = serverClass.getMethod("setForeground", boolean.class);
            setForeground.invoke(srv.instance, false);
            client.sendText("{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":\"\"}");
            assertEq("app-not-foreground rejected", client.readFrame().text(),
                    "{\"type\":\"error\",\"reason\":\"app-not-foreground\"}");
            assertEq("runner not called while backgrounded", runner.runCount.get(), 0);
            setForeground.invoke(srv.instance, true);

            // Valid start with "n":0 (must be ignored!) and full ctx
            client.sendText("{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":\"" + TEST_CTX + "\",\"n\":0}");
            // The runner emits onSample(), but raw "s" frames must never leave the socket: first frame is "stim".
            WsFrame stimFrame = client.readFrame();
            WsFrame reactFrame = client.readFrame();
            WsFrame axesFrame = client.readFrame();
            WsFrame verdictFrame = client.readFrame();

            assertEq("stim frame", stimFrame.text(), "{\"type\":\"stim\",\"i\":0,\"side\":\"L\",\"t\":1200}");
            assertEq("react frame", reactFrame.text(), "{\"type\":\"react\",\"i\":0,\"ms\":210}");
            assertEq("axes frame", axesFrame.text(),
                    "{\"type\":\"axes\",\"axes\":{\"cardio\":\"na\",\"reflex\":\"pass\",\"physical\":\"pass\","
                            + "\"stimulusLocked\":true,\"notes\":{\"reflex\":\"3/3 flinch (210ms)\","
                            + "\"physical\":\"hand damped (0.18)\"}}}");

            String expectedSig = PulseCrypto.signVerdict(TEST_DEVICE_KEY, TEST_NONCE, TEST_CTX, TEST_DEVICE_ID, true, 92);
            String expectedVerdict = "{"
                    + "\"type\":\"verdict\","
                    + "\"nonce\":\"" + TEST_NONCE + "\","
                    + "\"ctx\":\"" + TEST_CTX + "\","
                    + "\"deviceId\":\"" + TEST_DEVICE_ID + "\","
                    + "\"pass\":true,"
                    + "\"score\":92,"
                    + "\"bpm\":0,"
                    + "\"reactions\":3,"
                    + "\"axes\":{\"cardio\":\"na\",\"reflex\":\"pass\",\"physical\":\"pass\","
                    + "\"stimulusLocked\":true,\"notes\":{\"reflex\":\"3/3 flinch (210ms)\","
                    + "\"physical\":\"hand damped (0.18)\"}},"
                    + "\"sig\":\"" + expectedSig + "\""
                    + "}";
            assertEq("verdict frame", verdictFrame.text(), expectedVerdict);
            assertEq("runner received nonce", runner.lastNonce.get(), TEST_NONCE);
            assertEq("runner received ctx", runner.lastCtx.get(), TEST_CTX);
            assertEq("status started nonce", status.startedNonce.get(), TEST_NONCE);
            assertEq("status stim count", status.stimCount.get(), 1);
            assertTrue("status verdict received", status.verdictCount.get() == 1);

            // Valid start with omitted ctx (defaults to "")
            client.sendText("{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"n\":1}");
            client.readFrame(); // stim
            client.readFrame(); // react
            client.readFrame(); // axes
            WsFrame verdictDefaultCtx = client.readFrame();
            String expectedEmptySig = PulseCrypto.signVerdict(TEST_DEVICE_KEY, TEST_NONCE, "", TEST_DEVICE_ID, true, 92);
            assertTrue("default empty ctx verdict", verdictDefaultCtx.text().contains("\"ctx\":\"\"")
                    && verdictDefaultCtx.text().contains("\"sig\":\"" + expectedEmptySig + "\""));

            client.sendClose(1000, "done");
            client.readFrame();
        } finally {
            srv.close();
        }
    }

    private static void testDisconnectMidCheckCancelsRunner(Class<?> serverClass) throws Exception {
        RecordingStatus status = new RecordingStatus();
        CountDownLatch checkStarted = new CountDownLatch(1);
        CountDownLatch checkCancelled = new CountDownLatch(1);

        EnclaveContracts.EnclaveRunner blockingRunner = new EnclaveContracts.EnclaveRunner() {
            @Override
            public String getDeviceId() {
                return TEST_DEVICE_ID;
            }

            @Override
            public boolean hasGyro() {
                return true;
            }

            @Override
            public boolean hasMagnetometer() {
                return true;
            }

            @Override
            public void runStrongCheck(String nonce, String ctx, EnclaveContracts.StrongCheckListener listener) {
                listener.onStarted(nonce, ctx);
                checkStarted.countDown();
                try {
                    checkCancelled.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }

            @Override
            public void cancelStrongCheck() {
                checkCancelled.countDown();
            }
        };

        ServerHandle srv = startServer(serverClass, blockingRunner, status);
        try {
            RawWsClient client = RawWsClient.connect(srv.port, "http://localhost:5173");
            client.sendText("{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":\"\"}");
            assertTrue("check started", checkStarted.await(3, TimeUnit.SECONDS));

            // Abruptly close TCP socket mid-check without WS Close frame
            client.close();

            assertTrue("cancelStrongCheck called on disconnect", checkCancelled.await(3, TimeUnit.SECONDS));
            assertTrue("onClientChanged(false) called", status.disconnectedLatch.await(3, TimeUnit.SECONDS));
            assertTrue("disconnect status recorded", status.clientEvents.contains(Boolean.FALSE));
        } finally {
            srv.close();
        }
    }

    private static void testAsyncRunnerBusyAndCancelBeforeRelease(Class<?> serverClass) throws Exception {
        RecordingStatus status = new RecordingStatus();
        AsyncRunner runner = new AsyncRunner();
        ServerHandle srv = startServer(serverClass, runner, status);
        runner.port = srv.port;
        String start = "{\"cmd\":\"start\",\"nonce\":\"" + TEST_NONCE + "\",\"ctx\":\"\"}";
        String busy = "{\"type\":\"error\",\"reason\":\"busy\"}";
        try {
            try (RawWsClient client = RawWsClient.connect(srv.port, null)) {
                client.sendText(start);
                EnclaveContracts.StrongCheckListener first = runner.awaitDispatch();
                client.sendText(start);
                assertEq("busy while async check runs", client.readFrame().text(), busy);
                assertEq("one run while busy", runner.runCount.get(), 1);

                // onVerdict frees the slot
                first.onVerdict(failVerdict());
                assertTrue("first verdict", client.readFrame().text().contains("\"type\":\"verdict\""));
                client.sendText(start);
                runner.awaitDispatch();
                assertEq("second run after verdict", runner.runCount.get(), 2);

                // A repeated verdict from the finished check must not free the running one
                first.onVerdict(failVerdict());
                client.readFrame();
                client.sendText(start);
                assertEq("still busy after stale verdict", client.readFrame().text(), busy);
                assertEq("no cancel before disconnect", runner.cancelCount.get(), 0);
            } // abrupt disconnect with the second check in flight

            assertTrue("cancel on async mid-check disconnect", runner.cancelled.await(5, TimeUnit.SECONDS));
            assertTrue("disconnected", status.disconnectedLatch.await(5, TimeUnit.SECONDS));
            assertEq("cancel count", runner.cancelCount.get(), 1);
            assertEq("client lock still held during cancel", runner.statusDuringCancel.get(), 409);

            // The next client is not stuck busy, and a synchronous throw frees the slot too
            try (RawWsClient next = RawWsClient.connect(srv.port, null)) {
                runner.throwOnRun.set(true);
                for (int i = 0; i < 2; i++) {
                    next.sendText(start);
                    assertEq("sync throw " + i, next.readFrame().text(),
                            "{\"type\":\"error\",\"reason\":\"check-failed\"}");
                }
            }
        } finally {
            srv.close();
        }
    }

    private static void testDeeplyNestedJsonRejected(Class<?> serverClass) throws Exception {
        ServerHandle srv = startServer(serverClass, new MockRunner(), new RecordingStatus());
        String badJson = "{\"type\":\"error\",\"reason\":\"bad-json\"}";
        try (RawWsClient client = RawWsClient.connect(srv.port, null)) {
            for (String deep : new String[]{
                    "{\"a\":" + "[".repeat(60000),
                    "{\"a\":".repeat(12000),
                    nestedHello(17)
            }) {
                client.sendText(deep);
                assertEq("deep JSON rejected", client.readFrame().text(), badJson);
            }
            // Depth 16 (root object + 15 arrays) is still accepted, also for sibling containers
            client.sendText(nestedHello(16));
            assertTrue("depth 16 accepted", client.readFrame().text().contains("\"type\":\"hello\""));
            client.sendText("{\"cmd\":\"hello\",\"a\":[" + "[],{},".repeat(40) + "0]}");
            assertTrue("siblings accepted", client.readFrame().text().contains("\"type\":\"hello\""));
        } finally {
            srv.close();
        }
    }

    private static void testStopSendsGoingAwayClose(Class<?> serverClass) throws Exception {
        ServerHandle srv = startServer(serverClass, new MockRunner(), new RecordingStatus());
        try (RawWsClient client = RawWsClient.connect(srv.port, null)) {
            client.sendText("{\"cmd\":\"hello\"}");
            client.readFrame(); // server is now in its read loop
            srv.close();
            WsFrame close = client.readFrame();
            assertEq("close opcode on stop", close.opcode, 0x8);
            assertEq("close code on stop", ((close.payload[0] & 0xFF) << 8) | (close.payload[1] & 0xFF), 1001);
        } finally {
            srv.close();
        }
    }

    private static String nestedHello(int depth) {
        int arrays = depth - 1;
        return "{\"cmd\":\"hello\",\"a\":" + "[".repeat(arrays) + "]".repeat(arrays) + "}";
    }

    private static EnclaveContracts.StrongVerdict failVerdict() {
        return new EnclaveContracts.StrongVerdict(TEST_NONCE, "", TEST_DEVICE_ID, false, 0, 0,
                "na", "fail", "fail", false, "test", "test",
                PulseCrypto.signVerdict(TEST_DEVICE_KEY, TEST_NONCE, "", TEST_DEVICE_ID, false, 0));
    }

    private static void assertTrue(String label, boolean cond) {
        if (!cond) throw new AssertionError("Assertion failed: " + label);
    }

    private static void assertEq(String label, int actual, int expected) {
        if (actual != expected) {
            throw new AssertionError(label + ": expected " + expected + " got " + actual);
        }
    }

    private static void assertEq(String label, String actual, String expected) {
        if (!expected.equals(actual)) {
            throw new AssertionError(label + ":\n  expected: " + expected + "\n  actual:   " + actual);
        }
    }

    private static final class ServerHandle implements AutoCloseable {
        final Object instance;
        final Method stopMethod;
        final int port;

        ServerHandle(Object instance, Method stopMethod, int port) {
            this.instance = instance;
            this.stopMethod = stopMethod;
            this.port = port;
        }

        @Override
        public void close() throws Exception {
            stopMethod.invoke(instance);
        }
    }

    private static final class MockRunner implements EnclaveContracts.EnclaveRunner {
        final AtomicInteger runCount = new AtomicInteger();
        final AtomicReference<String> lastNonce = new AtomicReference<>();
        final AtomicReference<String> lastCtx = new AtomicReference<>();

        @Override
        public String getDeviceId() {
            return TEST_DEVICE_ID;
        }

        @Override
        public boolean hasGyro() {
            return true;
        }

        @Override
        public boolean hasMagnetometer() {
            return true;
        }

        @Override
        public void runStrongCheck(String nonce, String ctx, EnclaveContracts.StrongCheckListener listener) {
            runCount.incrementAndGet();
            lastNonce.set(nonce);
            lastCtx.set(ctx);
            listener.onStarted(nonce, ctx);
            listener.onSample(1000L, 0.0f, 1.25f);
            listener.onStimulus(0, "L", 1200L);
            listener.onReaction(0, 210);
            listener.onAxes("na", "pass", "pass", true, "3/3 flinch (210ms)", "hand damped (0.18)");
            String sig = PulseCrypto.signVerdict(TEST_DEVICE_KEY, nonce, ctx, TEST_DEVICE_ID, true, 92);
            listener.onVerdict(new EnclaveContracts.StrongVerdict(
                    nonce, ctx, TEST_DEVICE_ID, true, 92, 3,
                    "na", "pass", "pass", true,
                    "3/3 flinch (210ms)", "hand damped (0.18)", sig));
        }

        @Override
        public void cancelStrongCheck() {
        }
    }

    /** Like the real SensorEngine: runStrongCheck() returns at once and the verdict arrives later. */
    private static final class AsyncRunner implements EnclaveContracts.EnclaveRunner {
        final AtomicInteger runCount = new AtomicInteger();
        final AtomicInteger cancelCount = new AtomicInteger();
        final AtomicInteger statusDuringCancel = new AtomicInteger(-1);
        final AtomicBoolean throwOnRun = new AtomicBoolean(false);
        final CountDownLatch cancelled = new CountDownLatch(1);
        private final BlockingQueue<Dispatch> dispatches = new LinkedBlockingQueue<>();
        volatile int port;

        private static final class Dispatch {
            final Thread caller;
            final EnclaveContracts.StrongCheckListener listener;

            Dispatch(Thread caller, EnclaveContracts.StrongCheckListener listener) {
                this.caller = caller;
                this.listener = listener;
            }
        }

        /** Waits until the server's calling thread has fully returned from runStrongCheck(). */
        EnclaveContracts.StrongCheckListener awaitDispatch() throws InterruptedException {
            Dispatch d = dispatches.poll(5, TimeUnit.SECONDS);
            assertTrue("runStrongCheck dispatched", d != null);
            d.caller.join(5000);
            assertTrue("server check thread finished", !d.caller.isAlive());
            return d.listener;
        }

        @Override
        public String getDeviceId() {
            return TEST_DEVICE_ID;
        }

        @Override
        public boolean hasGyro() {
            return true;
        }

        @Override
        public boolean hasMagnetometer() {
            return true;
        }

        @Override
        public void runStrongCheck(String nonce, String ctx, EnclaveContracts.StrongCheckListener listener) {
            runCount.incrementAndGet();
            if (throwOnRun.get()) {
                throw new IllegalStateException("sensor unavailable");
            }
            dispatches.add(new Dispatch(Thread.currentThread(), listener));
        }

        @Override
        public void cancelStrongCheck() {
            cancelCount.incrementAndGet();
            try {
                statusDuringCancel.set(RawWsClient.sendHandshakeOnly(port, null).statusCode);
            } catch (Exception e) {
                throw new IllegalStateException(e);
            } finally {
                cancelled.countDown();
            }
        }
    }

    private static final class RecordingStatus implements EnclaveContracts.ServerStatusListener {
        final AtomicInteger listeningPort = new AtomicInteger(-1);
        final List<Boolean> clientEvents = Collections.synchronizedList(new ArrayList<>());
        final CountDownLatch disconnectedLatch = new CountDownLatch(1);
        final AtomicReference<String> startedNonce = new AtomicReference<>();
        final AtomicInteger stimCount = new AtomicInteger();
        final AtomicInteger verdictCount = new AtomicInteger();

        @Override
        public void onListening(int port) {
            listeningPort.set(port);
        }

        @Override
        public void onClientChanged(boolean connected, String detail) {
            clientEvents.add(connected);
            if (!connected) {
                disconnectedLatch.countDown();
            }
        }

        @Override
        public void onStrongStarted(String nonce, String ctx) {
            startedNonce.set(nonce);
        }

        @Override
        public void onStrongStimulus(int index, String side) {
            stimCount.incrementAndGet();
        }

        @Override
        public void onStrongVerdict(EnclaveContracts.StrongVerdict verdict) {
            verdictCount.incrementAndGet();
        }

        @Override
        public void onError(String message) {
        }
    }

    private static final class RawHttpResponse {
        final int statusCode;
        final String acceptHeader;

        RawHttpResponse(int statusCode, String acceptHeader) {
            this.statusCode = statusCode;
            this.acceptHeader = acceptHeader;
        }
    }

    private static final class WsFrame {
        final int opcode;
        final byte[] payload;

        WsFrame(int opcode, byte[] payload) {
            this.opcode = opcode;
            this.payload = payload;
        }

        String text() {
            return new String(payload, StandardCharsets.UTF_8);
        }
    }

    private static final class RawWsClient implements AutoCloseable {
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;
        private final SecureRandom rng = new SecureRandom();
        final int handshakeStatus;

        private RawWsClient(Socket socket, InputStream in, OutputStream out, int handshakeStatus) {
            this.socket = socket;
            this.in = in;
            this.out = out;
            this.handshakeStatus = handshakeStatus;
        }

        static RawHttpResponse sendHandshakeOnly(int port, String origin) throws Exception {
            try (Socket s = new Socket()) {
                s.connect(new InetSocketAddress("127.0.0.1", port), 3000);
                s.setSoTimeout(3000);
                InputStream in = new BufferedInputStream(s.getInputStream());
                OutputStream out = s.getOutputStream();
                byte[] nonce = new byte[16];
                new SecureRandom().nextBytes(nonce);
                String key = Base64.getEncoder().encodeToString(nonce);
                writeUpgradeRequest(out, port, origin, key);
                return readHttpResponse(in);
            }
        }

        static RawWsClient connect(int port, String origin) throws Exception {
            Socket s = new Socket();
            s.connect(new InetSocketAddress("127.0.0.1", port), 3000);
            s.setSoTimeout(5000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();
            byte[] nonce = new byte[16];
            new SecureRandom().nextBytes(nonce);
            String key = Base64.getEncoder().encodeToString(nonce);
            writeUpgradeRequest(out, port, origin, key);
            RawHttpResponse resp = readHttpResponse(in);
            if (resp.statusCode != 101) {
                s.close();
                throw new AssertionError("Expected 101, got " + resp.statusCode);
            }
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            String expectedAccept = Base64.getEncoder().encodeToString(
                    sha1.digest((key + WS_GUID).getBytes(StandardCharsets.ISO_8859_1)));
            assertEq("Sec-WebSocket-Accept", resp.acceptHeader, expectedAccept);
            return new RawWsClient(s, in, out, resp.statusCode);
        }

        private static void writeUpgradeRequest(OutputStream out, int port, String origin, String key) throws IOException {
            StringBuilder sb = new StringBuilder();
            sb.append("GET / HTTP/1.1\r\n");
            sb.append("Host: 127.0.0.1:").append(port).append("\r\n");
            sb.append("Upgrade: websocket\r\n");
            sb.append("Connection: keep-alive, Upgrade\r\n");
            sb.append("Sec-WebSocket-Key: ").append(key).append("\r\n");
            sb.append("Sec-WebSocket-Version: 13\r\n");
            if (origin != null) {
                sb.append("Origin: ").append(origin).append("\r\n");
            }
            sb.append("\r\n");
            out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
            out.flush();
        }

        private static RawHttpResponse readHttpResponse(InputStream in) throws IOException {
            String statusLine = readLine(in);
            if (statusLine == null) throw new EOFException("No HTTP response");
            String[] parts = statusLine.split(" ");
            int code = Integer.parseInt(parts[1]);
            String accept = null;
            while (true) {
                String line = readLine(in);
                if (line == null || line.isEmpty()) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase();
                    if ("sec-websocket-accept".equals(name)) {
                        accept = line.substring(colon + 1).trim();
                    }
                }
            }
            return new RawHttpResponse(code, accept);
        }

        private static String readLine(InputStream in) throws IOException {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            while (true) {
                int b = in.read();
                if (b == -1) return buf.size() == 0 ? null : buf.toString(StandardCharsets.ISO_8859_1);
                if (b == '\n') {
                    byte[] arr = buf.toByteArray();
                    int len = arr.length;
                    if (len > 0 && arr[len - 1] == '\r') len--;
                    return new String(arr, 0, len, StandardCharsets.ISO_8859_1);
                }
                buf.write(b);
            }
        }

        void sendText(String text) throws IOException {
            sendMaskedFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        void sendPing(byte[] payload) throws IOException {
            sendMaskedFrame(0x9, payload);
        }

        void sendClose(int code, String reason) throws IOException {
            byte[] r = reason.getBytes(StandardCharsets.UTF_8);
            byte[] payload = new byte[2 + r.length];
            payload[0] = (byte) ((code >> 8) & 0xFF);
            payload[1] = (byte) (code & 0xFF);
            System.arraycopy(r, 0, payload, 2, r.length);
            sendMaskedFrame(0x8, payload);
        }

        private void sendMaskedFrame(int opcode, byte[] payload) throws IOException {
            byte[] mask = new byte[4];
            rng.nextBytes(mask);
            out.write(0x80 | (opcode & 0x0F));
            int len = payload.length;
            if (len <= 125) {
                out.write(0x80 | len);
            } else if (len <= 65535) {
                out.write(0x80 | 126);
                out.write((len >> 8) & 0xFF);
                out.write(len & 0xFF);
            } else {
                throw new IllegalArgumentException("Payload too large for test");
            }
            out.write(mask);
            byte[] masked = new byte[len];
            for (int i = 0; i < len; i++) {
                masked[i] = (byte) (payload[i] ^ mask[i & 3]);
            }
            out.write(masked);
            out.flush();
        }

        WsFrame readFrame() throws IOException {
            int b0 = in.read();
            if (b0 == -1) throw new EOFException("EOF reading frame");
            int b1 = in.read();
            if (b1 == -1) throw new EOFException("EOF reading frame len");
            boolean masked = (b1 & 0x80) != 0;
            if (masked) throw new AssertionError("Server frame must NOT be masked");
            int len7 = b1 & 0x7F;
            int len;
            if (len7 <= 125) {
                len = len7;
            } else if (len7 == 126) {
                int hi = in.read();
                int lo = in.read();
                len = (hi << 8) | lo;
            } else {
                throw new AssertionError("Unexpected 64-bit server frame in test");
            }
            byte[] payload = new byte[len];
            int off = 0;
            while (off < len) {
                int n = in.read(payload, off, len - off);
                if (n == -1) throw new EOFException("EOF reading payload");
                off += n;
            }
            return new WsFrame(b0 & 0x0F, payload);
        }

        @Override
        public void close() throws IOException {
            socket.close();
        }
    }
}
