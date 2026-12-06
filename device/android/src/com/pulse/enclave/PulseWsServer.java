package com.pulse.enclave;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pure-Java RFC 6455 WebSocket server bound strictly to 127.0.0.1.
 * Speaks device/PROTOCOL.md v0.2 with zero external dependencies.
 */
public class PulseWsServer {
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final String FW_VERSION = "android-0.2";
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final int MAX_HEADERS = 64;
    private static final int MAX_PAYLOAD_BYTES = 64 * 1024;
    private static final int HANDSHAKE_TIMEOUT_MS = 5000;
    private static final int CLOSE_FRAME_TIMEOUT_MS = 500;
    private static final int CHECK_DISPATCH_TIMEOUT_MS = 250;
    private static final int MAX_JSON_DEPTH = 16;

    private final int requestedPort;
    private final EnclaveContracts.EnclaveRunner runner;
    private final EnclaveContracts.ServerStatusListener status;

    private final Object lifecycleLock = new Object();
    private final Object clientLock = new Object();
    private final AtomicBoolean checkInFlight = new AtomicBoolean(false);

    private volatile boolean running = false;
    /** False while the host app is paused: Android suppresses vibrator/sensors for background apps. */
    private volatile boolean foreground = true;
    private volatile int boundPort = -1;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private ClientSession activeSession;

    public PulseWsServer(int port, EnclaveContracts.EnclaveRunner runner,
                         EnclaveContracts.ServerStatusListener status) {
        if (port < 0 || port > 65535) {
            throw new IllegalArgumentException("Invalid port: " + port);
        }
        this.requestedPort = port;
        this.runner = Objects.requireNonNull(runner, "runner");
        this.status = status;
    }

    public void start() {
        synchronized (lifecycleLock) {
            if (running) return;
            try {
                ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), requestedPort), 16);
                this.serverSocket = ss;
                this.boundPort = ss.getLocalPort();
                this.running = true;

                Thread t = new Thread(this::acceptLoop, "pulse-ws-accept");
                t.setDaemon(true);
                this.acceptThread = t;
                t.start();
                notifyListening(this.boundPort);
            } catch (IOException e) {
                notifyError("Failed to start WebSocket server: " + e.getMessage());
                throw new IllegalStateException("Failed to bind 127.0.0.1:" + requestedPort, e);
            }
        }
    }

    public void stop() {
        ServerSocket ss;
        ClientSession session;
        Thread t;
        synchronized (lifecycleLock) {
            running = false;
            ss = this.serverSocket;
            this.serverSocket = null;
            t = this.acceptThread;
            this.acceptThread = null;
        }
        synchronized (clientLock) {
            session = this.activeSession;
        }
        if (session != null) {
            session.forceClose();
        }
        if (ss != null) {
            try {
                ss.close();
            } catch (IOException ignored) {
            }
        }
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(1000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    public void setForeground(boolean value) {
        this.foreground = value;
    }

    public int getBoundPort() {
        return boundPort;
    }

    private void acceptLoop() {
        while (running) {
            ServerSocket ss = this.serverSocket;
            if (ss == null || ss.isClosed()) break;
            try {
                Socket socket = ss.accept();
                if (!running) {
                    closeQuietly(socket);
                    break;
                }
                Thread worker = new Thread(() -> handleConnection(socket), "pulse-ws-conn");
                worker.setDaemon(true);
                worker.start();
            } catch (IOException e) {
                if (running) {
                    notifyError("Accept error: " + e.getMessage());
                }
                break;
            }
        }
    }

    private void handleConnection(Socket socket) {
        ClientSession session = null;
        String detail = socket.getRemoteSocketAddress() != null
                ? socket.getRemoteSocketAddress().toString()
                : "127.0.0.1";
        try {
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(HANDSHAKE_TIMEOUT_MS);

            InputStream in = new BufferedInputStream(socket.getInputStream(), 8192);
            OutputStream out = socket.getOutputStream();

            HttpRequest req = readHttpRequest(in);
            if (req == null) {
                writeHttpError(out, 400, "Bad Request");
                return;
            }
            if (!"GET".equalsIgnoreCase(req.method)) {
                writeHttpError(out, 405, "Method Not Allowed");
                return;
            }

            String origin = req.headers.get("origin");
            if (!isAllowedOrigin(origin)) {
                writeHttpError(out, 403, "Forbidden");
                notifyError("Rejected Origin: " + origin);
                return;
            }

            String upgrade = req.headers.get("upgrade");
            String connection = req.headers.get("connection");
            String wsKey = req.headers.get("sec-websocket-key");
            if (!"websocket".equalsIgnoreCase(upgrade)
                    || !headerHasToken(connection, "upgrade")
                    || wsKey == null || wsKey.isEmpty() || hasControlOrSpace(wsKey)) {
                writeHttpError(out, 400, "Bad Request");
                return;
            }

            ClientSession candidate = new ClientSession(socket, in, out, detail);
            synchronized (clientLock) {
                if (!running || activeSession != null) {
                    writeHttpError(out, 409, "Conflict");
                    return;
                }
                activeSession = candidate;
                session = candidate;
            }

            boolean notifiedConnected = false;
            try {
                String accept = computeAcceptKey(wsKey);
                String response = "HTTP/1.1 101 Switching Protocols\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                out.write(response.getBytes(StandardCharsets.US_ASCII));
                out.flush();
                session.upgraded = true;

                socket.setSoTimeout(0);
                notifyClientChanged(true, detail);
                notifiedConnected = true;
                session.runReadLoop();
            } finally {
                try {
                    // Cancel first: no new client may connect while a check is still running.
                    session.cleanupOnExit();
                } finally {
                    synchronized (clientLock) {
                        if (activeSession == session) {
                            activeSession = null;
                        }
                    }
                }
                if (notifiedConnected) {
                    notifyClientChanged(false, detail);
                }
            }
        } catch (IOException e) {
            if (session != null && running) {
                notifyError("WebSocket I/O closed: " + e.getMessage());
            }
        } finally {
            closeQuietly(socket);
        }
    }

    static boolean isAllowedOrigin(String origin) {
        if (origin == null) {
            return true;
        }
        String trimmed = origin.trim().toLowerCase(Locale.US);
        if (trimmed.isEmpty()) {
            return false;
        }
        return matchesOriginPrefix(trimmed, "http://localhost")
                || matchesOriginPrefix(trimmed, "https://localhost")
                || matchesOriginPrefix(trimmed, "http://127.0.0.1")
                || matchesOriginPrefix(trimmed, "https://127.0.0.1");
    }

    private static boolean matchesOriginPrefix(String origin, String prefix) {
        if (!origin.startsWith(prefix)) return false;
        if (origin.length() == prefix.length()) return true;
        char next = origin.charAt(prefix.length());
        return next == ':' || next == '/';
    }

    private static boolean headerHasToken(String header, String token) {
        if (header == null) return false;
        String[] parts = header.split(",");
        for (String part : parts) {
            if (token.equalsIgnoreCase(part.trim())) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasControlOrSpace(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c <= ' ' || c == 0x7F) return true;
        }
        return false;
    }

    static String computeAcceptKey(String wsKey) {
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            byte[] digest = sha1.digest((wsKey + WS_GUID).getBytes(StandardCharsets.ISO_8859_1));
            return Base64.getEncoder().encodeToString(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-1 unavailable", e);
        }
    }

    private static void writeHttpError(OutputStream out, int code, String reason) throws IOException {
        String resp = "HTTP/1.1 " + code + " " + reason + "\r\n"
                + "Content-Length: 0\r\n"
                + "Connection: close\r\n\r\n";
        out.write(resp.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static HttpRequest readHttpRequest(InputStream in) throws IOException {
        ByteArrayOutputStream lineBuf = new ByteArrayOutputStream(256);
        int totalBytes = 0;
        String requestLine = readHttpLine(in, lineBuf, MAX_HEADER_BYTES);
        if (requestLine == null || requestLine.isEmpty()) return null;
        totalBytes += requestLine.length() + 2;

        String[] reqParts = requestLine.split(" ");
        if (reqParts.length < 3) return null;
        String method = reqParts[0].trim();

        Map<String, String> headers = new LinkedHashMap<>();
        while (headers.size() < MAX_HEADERS) {
            String line = readHttpLine(in, lineBuf, MAX_HEADER_BYTES - totalBytes);
            if (line == null) return null;
            totalBytes += line.length() + 2;
            if (totalBytes > MAX_HEADER_BYTES) return null;
            if (line.isEmpty()) {
                return new HttpRequest(method, headers);
            }
            int colon = line.indexOf(':');
            if (colon <= 0) return null;
            String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
            String value = line.substring(colon + 1).trim();
            headers.put(name, value);
        }
        return null;
    }

    private static String readHttpLine(InputStream in, ByteArrayOutputStream buf, int maxLen) throws IOException {
        buf.reset();
        while (buf.size() < maxLen) {
            int b = in.read();
            if (b == -1) return null;
            if (b == '\n') {
                byte[] raw = buf.toByteArray();
                int len = raw.length;
                if (len > 0 && raw[len - 1] == '\r') {
                    len--;
                }
                return new String(raw, 0, len, StandardCharsets.ISO_8859_1);
            }
            buf.write(b);
        }
        return null;
    }

    private static void closeQuietly(Socket socket) {
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void notifyListening(int port) {
        if (status != null) status.onListening(port);
    }

    private void notifyClientChanged(boolean connected, String detail) {
        if (status != null) status.onClientChanged(connected, detail);
    }

    private void notifyStrongStarted(String nonce, String ctx) {
        if (status != null) status.onStrongStarted(nonce, ctx);
    }

    private void notifyStrongStimulus(int index, String side) {
        if (status != null) status.onStrongStimulus(index, side);
    }

    private void notifyStrongVerdict(EnclaveContracts.StrongVerdict verdict) {
        if (status != null) status.onStrongVerdict(verdict);
    }

    private void notifyError(String message) {
        if (status != null) status.onError(message);
    }

    private static final class HttpRequest {
        final String method;
        final Map<String, String> headers;

        HttpRequest(String method, Map<String, String> headers) {
            this.method = method;
            this.headers = headers;
        }
    }

    /** One Strong Check. finish() frees the server-wide slot at most once per check. */
    private final class StrongCheck {
        private final AtomicBoolean finished = new AtomicBoolean(false);
        private Thread dispatcher;

        boolean finish() {
            if (!finished.compareAndSet(false, true)) return false;
            checkInFlight.set(false);
            return true;
        }
    }

    private final class ClientSession {
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;
        private final String detail;
        private final Object writeLock = new Object();
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private boolean closeSent = false; // guarded by writeLock
        private volatile boolean upgraded = false;
        private StrongCheck currentCheck; // confined to the connection thread

        ClientSession(Socket socket, InputStream in, OutputStream out, String detail) {
            this.socket = socket;
            this.in = in;
            this.out = out;
            this.detail = detail;
        }

        void runReadLoop() throws IOException {
            ByteArrayOutputStream fragmentedText = null;
            while (!closed.get() && running) {
                int b0 = in.read();
                if (b0 == -1) break;
                int b1 = readByteRequired(in);

                boolean fin = (b0 & 0x80) != 0;
                int rsv = b0 & 0x70;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                int len7 = b1 & 0x7F;

                if (rsv != 0 || !masked) {
                    sendClose(1002, "protocol-error");
                    break;
                }

                boolean isControl = (opcode & 0x08) != 0;
                if (isControl && (!fin || len7 > 125)) {
                    sendClose(1002, "bad-control-frame");
                    break;
                }

                int payloadLen;
                if (len7 <= 125) {
                    payloadLen = len7;
                } else if (len7 == 126) {
                    int hi = readByteRequired(in);
                    int lo = readByteRequired(in);
                    payloadLen = (hi << 8) | lo;
                } else {
                    sendClose(1009, "payload-too-large");
                    break;
                }

                if (payloadLen > MAX_PAYLOAD_BYTES) {
                    sendClose(1009, "payload-too-large");
                    break;
                }

                byte[] mask = new byte[4];
                readFully(in, mask, 4);

                byte[] payload = new byte[payloadLen];
                readFully(in, payload, payloadLen);
                for (int i = 0; i < payloadLen; i++) {
                    payload[i] = (byte) (payload[i] ^ mask[i & 3]);
                }

                if (opcode == 0x8) { // Close
                    int closeCode = 1000;
                    if (payloadLen >= 2) {
                        closeCode = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
                    }
                    sendClose(closeCode, "");
                    break;
                } else if (opcode == 0x9) { // Ping -> Pong
                    sendFrame(0xA, payload);
                } else if (opcode == 0xA) { // Pong
                    // No-op
                } else if (opcode == 0x1) { // Text
                    if (fragmentedText != null) {
                        sendClose(1002, "unexpected-text-frame");
                        break;
                    }
                    if (fin) {
                        handleTextPayload(payload);
                    } else {
                        fragmentedText = new ByteArrayOutputStream(payloadLen);
                        fragmentedText.write(payload, 0, payloadLen);
                    }
                } else if (opcode == 0x0) { // Continuation
                    if (fragmentedText == null) {
                        sendClose(1002, "unexpected-continuation");
                        break;
                    }
                    if (fragmentedText.size() + payloadLen > MAX_PAYLOAD_BYTES) {
                        sendClose(1009, "payload-too-large");
                        break;
                    }
                    fragmentedText.write(payload, 0, payloadLen);
                    if (fin) {
                        byte[] complete = fragmentedText.toByteArray();
                        fragmentedText = null;
                        handleTextPayload(complete);
                    }
                } else {
                    sendClose(1003, "unsupported-opcode");
                    break;
                }
            }
        }

        private void handleTextPayload(byte[] utf8Bytes) {
            String text;
            try {
                CharBuffer cb = StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT)
                        .decode(ByteBuffer.wrap(utf8Bytes));
                text = cb.toString().trim();
            } catch (CharacterCodingException e) {
                sendText("{\"type\":\"error\",\"reason\":\"bad-utf8\"}");
                return;
            }
            if (text.isEmpty()) return;

            Map<String, Object> msg;
            try {
                msg = parseJsonObject(text);
            } catch (IllegalArgumentException e) {
                sendText("{\"type\":\"error\",\"reason\":\"bad-json\"}");
                return;
            }

            Object cmdObj = msg.get("cmd");
            if (!(cmdObj instanceof String)) {
                sendText("{\"type\":\"error\",\"reason\":\"bad-command\"}");
                return;
            }
            String cmd = (String) cmdObj;
            if ("hello".equals(cmd)) {
                sendText(buildHelloJson());
            } else if ("start".equals(cmd)) {
                handleStartCommand(msg);
            } else {
                sendText("{\"type\":\"error\",\"reason\":\"unknown-cmd\"}");
            }
        }

        private void handleStartCommand(Map<String, Object> msg) {
            Object nonceObj = msg.get("nonce");
            String nonce = (nonceObj instanceof String) ? (String) nonceObj : null;

            String ctx;
            if (!msg.containsKey("ctx")) {
                ctx = "";
            } else {
                Object ctxObj = msg.get("ctx");
                ctx = (ctxObj instanceof String) ? (String) ctxObj : null;
            }

            // Note: any browser-supplied "n" field is intentionally ignored (device hardcodes STIMULI=3).
            if (!PulseCrypto.isHex32(nonce) || !PulseCrypto.isEmptyOrHex64(ctx)) {
                sendText("{\"type\":\"error\",\"reason\":\"bad-start\"}");
                notifyError("Rejected malformed start command (" + detail + ")");
                return;
            }

            if (!foreground) {
                sendText("{\"type\":\"error\",\"reason\":\"app-not-foreground\"}");
                return;
            }

            if (!checkInFlight.compareAndSet(false, true)) {
                sendText("{\"type\":\"error\",\"reason\":\"busy\"}");
                return;
            }

            StrongCheck check = new StrongCheck();
            Thread checkThread = new Thread(() -> runStrongCheckWorker(check, nonce, ctx), "pulse-strong-check");
            checkThread.setDaemon(true);
            check.dispatcher = checkThread;
            currentCheck = check;
            checkThread.start();
        }

        private void runStrongCheckWorker(StrongCheck check, String nonce, String ctx) {
            // runStrongCheck() may return long before the check ends, so returning does not free the slot.
            try {
                EnclaveContracts.StrongCheckListener listener = new EnclaveContracts.StrongCheckListener() {
                    @Override
                    public void onStarted(String n, String c) {
                        notifyStrongStarted(n, c);
                    }

                    @Override
                    public void onSample(long deviceMs, float pulse, float motionDps) {
                        // Intentionally a no-op on the wire: 0 bytes of raw sensor data leave this phone.
                    }

                    @Override
                    public void onStimulus(int index, String side, long deviceMs) {
                        notifyStrongStimulus(index, side);
                        if (!closed.get()) {
                            sendText(buildStimulusJson(index, side, deviceMs));
                        }
                    }

                    @Override
                    public void onReaction(int index, int ms) {
                        if (!closed.get()) {
                            sendText(buildReactionJson(index, ms));
                        }
                    }

                    @Override
                    public void onAxes(String cardio, String reflex, String physical,
                                       boolean stimulusLocked, String reflexNote, String physicalNote) {
                        if (!closed.get()) {
                            sendText(buildAxesMessageJson(cardio, reflex, physical,
                                    stimulusLocked, reflexNote, physicalNote));
                        }
                    }

                    @Override
                    public void onVerdict(EnclaveContracts.StrongVerdict verdict) {
                        // Free the slot before sending, so the client may start again right away.
                        check.finish();
                        if (verdict == null) return;
                        notifyStrongVerdict(verdict);
                        if (!closed.get()) {
                            sendText(buildVerdictJson(verdict));
                        }
                    }
                };
                runner.runStrongCheck(nonce, ctx, listener);
            } catch (RuntimeException e) {
                check.finish();
                notifyError("Strong check error: " + e.getMessage());
                if (!closed.get()) {
                    sendText("{\"type\":\"error\",\"reason\":\"check-failed\"}");
                }
            }
        }

        void cleanupOnExit() {
            closed.set(true);
            StrongCheck check = currentCheck;
            if (check == null || !check.finish()) return;
            // Let an async runStrongCheck() return first, so the cancel cannot overtake the start.
            // A blocking runner just times out here and is then cancelled.
            try {
                check.dispatcher.join(CHECK_DISPATCH_TIMEOUT_MS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            try {
                runner.cancelStrongCheck();
            } catch (RuntimeException e) {
                notifyError("Cancel check error: " + e.getMessage());
            }
        }

        void forceClose() {
            if (closed.compareAndSet(false, true) && upgraded) {
                // Write off-thread: stop() may run on the Android main thread, and a stalled
                // peer must not block it. Closing the socket below unblocks a stuck write.
                Thread closer = new Thread(() -> sendClose(1001, "going-away"), "pulse-ws-close");
                closer.setDaemon(true);
                closer.start();
                try {
                    closer.join(CLOSE_FRAME_TIMEOUT_MS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            closeQuietly(socket);
        }

        void sendText(String text) {
            if (closed.get()) return;
            sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        void sendClose(int code, String reason) {
            byte[] reasonBytes = (reason == null || reason.isEmpty())
                    ? new byte[0]
                    : reason.getBytes(StandardCharsets.UTF_8);
            int maxReason = Math.min(reasonBytes.length, 123);
            byte[] payload = new byte[2 + maxReason];
            payload[0] = (byte) ((code >> 8) & 0xFF);
            payload[1] = (byte) (code & 0xFF);
            System.arraycopy(reasonBytes, 0, payload, 2, maxReason);
            sendFrame(0x8, payload);
        }

        void sendFrame(int opcode, byte[] payload) {
            synchronized (writeLock) {
                if (closeSent || (closed.get() && opcode != 0x8)) return;
                if (opcode == 0x8) closeSent = true;
                try {
                    int len = payload.length;
                    out.write(0x80 | (opcode & 0x0F));
                    if (len <= 125) {
                        out.write(len);
                    } else if (len <= 65535) {
                        out.write(126);
                        out.write((len >> 8) & 0xFF);
                        out.write(len & 0xFF);
                    } else {
                        out.write(127);
                        for (int shift = 56; shift >= 0; shift -= 8) {
                            out.write((int) (((long) len >>> shift) & 0xFF));
                        }
                    }
                    if (len > 0) {
                        out.write(payload);
                    }
                    out.flush();
                } catch (IOException e) {
                    closed.set(true);
                    closeQuietly(socket);
                }
            }
        }
    }

    private static int readByteRequired(InputStream in) throws IOException {
        int b = in.read();
        if (b == -1) throw new EOFException("Unexpected EOF");
        return b;
    }

    private static void readFully(InputStream in, byte[] dst, int len) throws IOException {
        int off = 0;
        while (off < len) {
            int n = in.read(dst, off, len - off);
            if (n == -1) throw new EOFException("Unexpected EOF");
            off += n;
        }
    }

    // ---- Hand-rolled v0.2 JSON builders (zero external libraries) ----

    private String buildHelloJson() {
        return "{"
                + "\"type\":\"hello\","
                + "\"id\":" + jsonStr(runner.getDeviceId()) + ","
                + "\"fw\":" + jsonStr(FW_VERSION) + ","
                + "\"pulse\":false,"
                + "\"gyro\":" + runner.hasGyro() + ","
                + "\"touch\":true,"
                + "\"camera\":false,"
                + "\"ir\":false,"
                + "\"leds\":false,"
                + "\"sim\":false"
                + "}";
    }

    private static String buildStimulusJson(int index, String side, long deviceMs) {
        return "{"
                + "\"type\":\"stim\","
                + "\"i\":" + index + ","
                + "\"side\":" + jsonStr(side) + ","
                + "\"t\":" + deviceMs
                + "}";
    }

    private static String buildReactionJson(int index, int ms) {
        return "{"
                + "\"type\":\"react\","
                + "\"i\":" + index + ","
                + "\"ms\":" + ms
                + "}";
    }

    private static String buildAxesObjectJson(String cardio, String reflex, String physical,
                                              boolean stimulusLocked, String reflexNote, String physicalNote) {
        return "{"
                + "\"cardio\":" + jsonStr(cardio) + ","
                + "\"reflex\":" + jsonStr(reflex) + ","
                + "\"physical\":" + jsonStr(physical) + ","
                + "\"stimulusLocked\":" + stimulusLocked + ","
                + "\"notes\":{"
                + "\"reflex\":" + jsonStr(reflexNote) + ","
                + "\"physical\":" + jsonStr(physicalNote)
                + "}"
                + "}";
    }

    private static String buildAxesMessageJson(String cardio, String reflex, String physical,
                                               boolean stimulusLocked, String reflexNote, String physicalNote) {
        return "{"
                + "\"type\":\"axes\","
                + "\"axes\":" + buildAxesObjectJson(cardio, reflex, physical, stimulusLocked, reflexNote, physicalNote)
                + "}";
    }

    private static String buildVerdictJson(EnclaveContracts.StrongVerdict v) {
        return "{"
                + "\"type\":\"verdict\","
                + "\"nonce\":" + jsonStr(v.nonce) + ","
                + "\"ctx\":" + jsonStr(v.ctx) + ","
                + "\"deviceId\":" + jsonStr(v.deviceId) + ","
                + "\"pass\":" + v.pass + ","
                + "\"score\":" + v.score + ","
                + "\"bpm\":0,"
                + "\"reactions\":" + v.reactions + ","
                + "\"axes\":" + buildAxesObjectJson(
                        v.cardioAxis, v.reflexAxis, v.physicalAxis,
                        v.stimulusLocked, v.reflexNote, v.physicalNote) + ","
                + "\"sig\":" + jsonStr(v.sig)
                + "}";
    }

    private static String jsonFloat(float v) {
        return Float.isFinite(v) ? Float.toString(v) : "0";
    }

    static String jsonStr(String s) {
        if (s == null) return "\"\"";
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                    break;
            }
        }
        sb.append('"');
        return sb.toString();
    }

    // ---- Minimal strict JSON object parser (zero external libraries) ----

    static Map<String, Object> parseJsonObject(String input) {
        JsonParser p = new JsonParser(input);
        Map<String, Object> obj = p.readObject();
        p.skipWs();
        if (!p.eof()) {
            throw new IllegalArgumentException("Trailing JSON content");
        }
        return obj;
    }

    private static final class JsonParser {
        private final String s;
        private int pos;
        private int depth;

        JsonParser(String s) {
            this.s = s;
        }

        boolean eof() {
            return pos >= s.length();
        }

        void skipWs() {
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                    pos++;
                } else {
                    break;
                }
            }
        }

        char peek() {
            if (pos >= s.length()) throw new IllegalArgumentException("Unexpected EOF");
            return s.charAt(pos);
        }

        void expect(char expected) {
            if (pos >= s.length() || s.charAt(pos) != expected) {
                throw new IllegalArgumentException("Expected '" + expected + "'");
            }
            pos++;
        }

        private void enterContainer() {
            if (++depth > MAX_JSON_DEPTH) {
                throw new IllegalArgumentException("JSON nested too deeply");
            }
        }

        Map<String, Object> readObject() {
            skipWs();
            expect('{');
            enterContainer();
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (peek() == '}') {
                pos++;
                depth--;
                return map;
            }
            while (true) {
                skipWs();
                String key = readString();
                skipWs();
                expect(':');
                skipWs();
                Object val = readValue();
                map.put(key, val);
                skipWs();
                char c = peek();
                if (c == '}') {
                    pos++;
                    depth--;
                    return map;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("Expected ',' or '}'");
                }
                pos++;
            }
        }

        List<Object> readArray() {
            expect('[');
            enterContainer();
            List<Object> list = new ArrayList<>();
            skipWs();
            if (peek() == ']') {
                pos++;
                depth--;
                return list;
            }
            while (true) {
                skipWs();
                list.add(readValue());
                skipWs();
                char c = peek();
                if (c == ']') {
                    pos++;
                    depth--;
                    return list;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("Expected ',' or ']'");
                }
                pos++;
            }
        }

        Object readValue() {
            skipWs();
            char c = peek();
            if (c == '"') return readString();
            if (c == '{') return readObject();
            if (c == '[') return readArray();
            if (c == 't') {
                expectLiteral("true");
                return Boolean.TRUE;
            }
            if (c == 'f') {
                expectLiteral("false");
                return Boolean.FALSE;
            }
            if (c == 'n') {
                expectLiteral("null");
                return null;
            }
            if (c == '-' || (c >= '0' && c <= '9')) {
                return readNumber();
            }
            throw new IllegalArgumentException("Unexpected JSON char: " + c);
        }

        void expectLiteral(String lit) {
            if (!s.startsWith(lit, pos)) {
                throw new IllegalArgumentException("Expected " + lit);
            }
            pos += lit.length();
        }

        Number readNumber() {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            boolean isFloat = false;
            if (pos >= s.length()) throw new IllegalArgumentException("Bad number");
            if (s.charAt(pos) == '0') {
                pos++;
            } else if (s.charAt(pos) >= '1' && s.charAt(pos) <= '9') {
                while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            } else {
                throw new IllegalArgumentException("Bad number");
            }
            if (pos < s.length() && s.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                if (pos >= s.length() || !Character.isDigit(s.charAt(pos))) {
                    throw new IllegalArgumentException("Bad fraction");
                }
                while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            }
            if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
                if (pos >= s.length() || !Character.isDigit(s.charAt(pos))) {
                    throw new IllegalArgumentException("Bad exponent");
                }
                while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            }
            String num = s.substring(start, pos);
            try {
                return isFloat ? Double.valueOf(num) : Long.valueOf(num);
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("Invalid number: " + num);
            }
        }

        String readString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c < 0x20) throw new IllegalArgumentException("Unescaped control char");
                if (c == '\\') {
                    if (pos >= s.length()) throw new IllegalArgumentException("Trailing backslash");
                    char esc = s.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > s.length()) throw new IllegalArgumentException("Bad unicode escape");
                            String hex = s.substring(pos, pos + 4);
                            pos += 4;
                            try {
                                sb.append((char) Integer.parseInt(hex, 16));
                            } catch (NumberFormatException e) {
                                throw new IllegalArgumentException("Bad unicode escape: " + hex);
                            }
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid escape: \\" + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated JSON string");
        }
    }
}
