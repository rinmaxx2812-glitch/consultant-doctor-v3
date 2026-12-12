require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const { Server } = require('socket.io');
const {
    initDb,
    loadFullState,
    saveFullState,
    appendChatMessage
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3001;

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'DrLaYaung';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '482048';

app.use(express.json({ limit: '15mb' }));

// Block direct access to sensitive/internal files in project root
const BLOCKED_FILES = new Set([
    '.env',
    'db.js',
    'schema.sql',
    'server.js',
    'server_2.js',
    'package.json',
    'package-lock.json',
    'data-store.json',
    'key.pem',
    'cert.pem'
]);

app.use((req, res, next) => {
    const cleanPath = decodeURIComponent(req.path).replace(/^\/+/, '');
    if (
        cleanPath.startsWith('.env') ||
        cleanPath.endsWith('.pem') ||
        cleanPath.endsWith('.key') ||
        BLOCKED_FILES.has(cleanPath)
    ) {
        return res.status(403).json({ ok: false, error: 'Access denied' });
    }
    next();
});

app.use(express.static(__dirname));

// ================= REST API ROUTES =================
app.get('/api/health', (req, res) => {
    res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.post('/api/login', (req, res) => {
    const { username, password } = req.body || {};
    if (
        typeof username === 'string' &&
        typeof password === 'string' &&
        username.trim() === ADMIN_USERNAME &&
        password === ADMIN_PASSWORD
    ) {
        return res.json({ ok: true, admin: ADMIN_USERNAME });
    }
    return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
});

app.get('/api/turn-config', (req, res) => {
    const iceServers = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];

    const turnUrlsRaw = process.env.TURN_URLS || '';
    const turnUsername = process.env.TURN_USERNAME || '';
    const turnCredential = process.env.TURN_CREDENTIAL || '';

    const urls = turnUrlsRaw
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);

    if (urls.length > 0 && turnUsername && turnCredential) {
        iceServers.push({
            urls,
            username: turnUsername,
            credential: turnCredential
        });
    }

    res.json({ ok: true, iceServers });
});

app.get('/api/state', async (req, res) => {
    try {
        const state = await loadFullState();
        res.json({ ok: true, state });
    } catch (err) {
        console.error('GET /api/state error:', err);
        res.status(500).json({ ok: false, error: 'Failed to load state from PostgreSQL' });
    }
});

app.post('/api/state', async (req, res) => {
    try {
        const incomingState = req.body && req.body.state ? req.body.state : req.body;
        if (!incomingState || typeof incomingState !== 'object') {
            return res.status(400).json({ ok: false, error: 'Invalid state payload' });
        }

        const savedState = await saveFullState(incomingState);
        io.emit('state-updated', savedState);
        res.json({ ok: true, state: savedState });
    } catch (err) {
        console.error('POST /api/state error:', err);
        res.status(500).json({ ok: false, error: 'Failed to save state to PostgreSQL' });
    }
});

// ================= SERVER (HTTPS LOCAL / HTTP CLOUD) =================
const keyPath = path.join(__dirname, 'key.pem');
const certPath = path.join(__dirname, 'cert.pem');
const forceHttp = process.env.USE_HTTP === 'true' || Boolean(process.env.DATABASE_URL);
const hasCerts = !forceHttp && fs.existsSync(keyPath) && fs.existsSync(certPath);

const server = hasCerts
    ? https.createServer(
          {
              key: fs.readFileSync(keyPath),
              cert: fs.readFileSync(certPath)
          },
          app
      )
    : http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    },
    maxHttpBufferSize: 15 * 1024 * 1024
});

// ================= SOCKET.IO (STATE SYNC + WEBRTC SIGNALING) =================
io.on('connection', (socket) => {
    socket.on('join-room', ({ roomId, role } = {}) => {
        if (!roomId || typeof roomId !== 'string') return;
        socket.join(roomId);
        socket.data.roomId = roomId;
        socket.data.role = role || 'peer';
        socket.to(roomId).emit('peer-joined', {
            roomId,
            role: socket.data.role,
            socketId: socket.id
        });
    });

    socket.on('sync-state', async (incomingState) => {
        try {
            if (!incomingState || typeof incomingState !== 'object') return;
            const savedState = await saveFullState(incomingState);
            io.emit('state-updated', savedState);
        } catch (err) {
            console.error('sync-state error:', err);
        }
    });

    socket.on('chat-message', async ({ patientId, message } = {}) => {
        try {
            if (!patientId || !message || !message.text) return;
            const updatedState = await appendChatMessage(patientId, message);
            io.emit('state-updated', updatedState);
            io.to(`consult_room_${patientId}`).emit('chat-message', { patientId, message });
        } catch (err) {
            console.error('chat-message error:', err);
        }
    });

    socket.on('call-request', ({ roomId, withVideo, callerName } = {}) => {
        if (!roomId) return;
        socket.to(roomId).emit('call-request', {
            roomId,
            withVideo: Boolean(withVideo),
            callerName: callerName || 'Caller',
            from: socket.id
        });
    });

    socket.on('call-accepted', ({ roomId, withVideo } = {}) => {
        if (!roomId) return;
        socket.to(roomId).emit('call-accepted', {
            roomId,
            withVideo: Boolean(withVideo),
            from: socket.id
        });
    });

    socket.on('call-declined', ({ roomId } = {}) => {
        if (!roomId) return;
        socket.to(roomId).emit('call-declined', {
            roomId,
            from: socket.id
        });
    });

    socket.on('webrtc-offer', ({ roomId, offer, withVideo } = {}) => {
        if (!roomId || !offer) return;
        socket.to(roomId).emit('webrtc-offer', {
            roomId,
            offer,
            withVideo: Boolean(withVideo),
            from: socket.id
        });
    });

    socket.on('webrtc-answer', ({ roomId, answer } = {}) => {
        if (!roomId || !answer) return;
        socket.to(roomId).emit('webrtc-answer', {
            roomId,
            answer,
            from: socket.id
        });
    });

    socket.on('webrtc-ice-candidate', ({ roomId, candidate } = {}) => {
        if (!roomId || !candidate) return;
        socket.to(roomId).emit('webrtc-ice-candidate', {
            roomId,
            candidate,
            from: socket.id
        });
    });

    socket.on('end-call', ({ roomId } = {}) => {
        const targetRoom = roomId || socket.data.roomId;
        if (!targetRoom) return;
        socket.to(targetRoom).emit('end-call', { roomId: targetRoom, from: socket.id });
    });

    socket.on('disconnect', () => {
        const targetRoom = socket.data.roomId;
        if (targetRoom) {
            socket.to(targetRoom).emit('peer-left', {
                roomId: targetRoom,
                socketId: socket.id
            });
        }
    });
});

// ================= STARTUP =================
async function startServer() {
    try {
        await initDb();
        server.listen(PORT, '0.0.0.0', () => {
            const protocol = hasCerts ? 'https' : 'http';
            console.log(`Server running (${protocol.toUpperCase()}):`);
            console.log(`- Local: ${protocol}://localhost:${PORT}`);
            console.log(`- Port:  ${PORT}`);
        });
    } catch (err) {
        console.error('Failed to initialize PostgreSQL and start server:', err);
        process.exit(1);
    }
}

startServer();