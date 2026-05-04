require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const multer = require('multer');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" },
    pingTimeout: 60000
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// Uploads folder
const uploadsDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

// Database
const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'letsmeet'
};

let db;
async function connectDB() {
    try {
        db = await mysql.createPool({ ...dbConfig, waitForConnections: true, connectionLimit: 10 });
        console.log('✅ MySQL Connected');
    } catch (err) {
        console.error('❌ DB Error:', err.message);
        process.exit(1);
    }
}
connectDB();

// Auth Middleware
const authMiddleware = (req, res, next) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) return res.status(401).json({ message: 'No token' });
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret_key');
        req.userData = decoded;
        next();
    } catch {
        res.status(401).json({ message: 'Authentication failed' });
    }
};

// Socket auth map: socket.id -> user.id
const socketUserMap = {};

// =====================
// AUTH ROUTES
// =====================

app.post('/signup', upload.single('profilePic'), async (req, res) => {
    const { name, email, phone, password } = req.body;
    if (!name || !email || !phone || !password)
        return res.status(400).json({ message: 'All fields are required' });

    try {
        const hashed = await bcrypt.hash(password, 10);
        const picPath = req.file ? `/uploads/${req.file.filename}` : null;
        const [result] = await db.execute(
            'INSERT INTO users (name, email, phone, password, profilePic) VALUES (?, ?, ?, ?, ?)',
            [name, email, phone, hashed, picPath]
        );
        res.status(201).json({ message: 'User created', userId: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY')
            return res.status(409).json({ message: 'Email or phone already registered' });
        res.status(500).json({ message: 'Error creating user', error: err.message });
    }
});

app.post('/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const [users] = await db.execute('SELECT * FROM users WHERE email = ?', [email]);
        if (!users.length) return res.status(401).json({ message: 'Invalid credentials' });
        const user = users[0];
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(401).json({ message: 'Invalid credentials' });

        const token = jwt.sign(
            { id: user.id, email: user.email },
            process.env.JWT_SECRET || 'secret_key',
            { expiresIn: '7d' }
        );
        res.json({
            token,
            user: { id: user.id, name: user.name, email: user.email, profilePic: user.profilePic, bio: user.bio, age: user.age }
        });
    } catch {
        res.status(500).json({ message: 'Login error' });
    }
});

// =====================
// USER ROUTES
// =====================

app.get('/users/discover', authMiddleware, async (req, res) => {
    try {
        const [users] = await db.execute(
            `SELECT id, name, profilePic, age, bio FROM users 
             WHERE id != ? 
             AND id NOT IN (SELECT liked_user_id FROM likes WHERE user_id = ?)
             ORDER BY RAND() LIMIT 20`,
            [req.userData.id, req.userData.id]
        );
        res.json(users);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching users', error: err.message });
    }
});

app.get('/profile', authMiddleware, async (req, res) => {
    try {
        const [rows] = await db.execute('SELECT id, name, email, phone, profilePic, age, bio FROM users WHERE id = ?', [req.userData.id]);
        res.json(rows[0]);
    } catch {
        res.status(500).json({ message: 'Error fetching profile' });
    }
});

app.put('/profile', authMiddleware, upload.single('profilePic'), async (req, res) => {
    const { name, bio, age } = req.body;
    try {
        let query = 'UPDATE users SET name = ?, bio = ?, age = ? WHERE id = ?';
        let params = [name, bio, age, req.userData.id];
        if (req.file) {
            query = 'UPDATE users SET name = ?, bio = ?, age = ?, profilePic = ? WHERE id = ?';
            params = [name, bio, age, `/uploads/${req.file.filename}`, req.userData.id];
        }
        await db.execute(query, params);
        const [rows] = await db.execute('SELECT id, name, email, profilePic, age, bio FROM users WHERE id = ?', [req.userData.id]);
        res.json({ message: 'Profile updated', user: rows[0] });
    } catch {
        res.status(500).json({ message: 'Update failed' });
    }
});

// =====================
// MATCHING ROUTES
// =====================

app.post('/like', authMiddleware, async (req, res) => {
    const { liked_user_id, action } = req.body;
    const user_id = req.userData.id;
    if (!liked_user_id) return res.status(400).json({ message: 'liked_user_id required' });

    try {
        if (action === 'like') {
            // Avoid duplicate likes
            const [existing] = await db.execute(
                'SELECT id FROM likes WHERE user_id = ? AND liked_user_id = ?', [user_id, liked_user_id]
            );
            if (!existing.length) {
                await db.execute('INSERT INTO likes (user_id, liked_user_id) VALUES (?, ?)', [user_id, liked_user_id]);
            }

            const [mutual] = await db.execute(
                'SELECT id FROM likes WHERE user_id = ? AND liked_user_id = ?', [liked_user_id, user_id]
            );

            if (mutual.length > 0) {
                // Check if match already exists
                const [existingMatch] = await db.execute(
                    'SELECT id FROM matches WHERE (user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?)',
                    [user_id, liked_user_id, liked_user_id, user_id]
                );
                if (!existingMatch.length) {
                    await db.execute('INSERT INTO matches (user1_id, user2_id) VALUES (?, ?)', [user_id, liked_user_id]);
                }

                // Notify other user via socket
                const otherSocketId = Object.keys(socketUserMap).find(sid => socketUserMap[sid] == liked_user_id);
                if (otherSocketId) {
                    const [myInfo] = await db.execute('SELECT name, profilePic FROM users WHERE id = ?', [user_id]);
                    io.to(otherSocketId).emit('new_match', { ...myInfo[0], id: user_id });
                }

                return res.json({ match: true });
            }
        } else {
            // dislike — still record to avoid re-showing
            const [existing] = await db.execute(
                'SELECT id FROM likes WHERE user_id = ? AND liked_user_id = ?', [user_id, liked_user_id]
            );
            if (!existing.length) {
                await db.execute('INSERT INTO likes (user_id, liked_user_id) VALUES (?, ?)', [user_id, liked_user_id]);
            }
        }
        res.json({ match: false });
    } catch (err) {
        res.status(500).json({ message: 'Error processing action', error: err.message });
    }
});

app.get('/matches', authMiddleware, async (req, res) => {
    try {
        const [matches] = await db.execute(
            `SELECT u.id, u.name, u.profilePic FROM users u 
             JOIN matches m ON (u.id = m.user1_id OR u.id = m.user2_id)
             WHERE (m.user1_id = ? OR m.user2_id = ?) AND u.id != ?`,
            [req.userData.id, req.userData.id, req.userData.id]
        );
        res.json(matches);
    } catch {
        res.status(500).json({ message: 'Error fetching matches' });
    }
});

// =====================
// CHAT ROUTES
// =====================

app.get('/messages/:userId', authMiddleware, async (req, res) => {
    const otherId = req.params.userId;
    const myId = req.userData.id;
    try {
        const [msgs] = await db.execute(
            `SELECT m.*, u.name as sender_name, u.profilePic as sender_pic 
             FROM messages m JOIN users u ON m.sender_id = u.id
             WHERE (m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?)
             ORDER BY m.timestamp ASC`,
            [myId, otherId, otherId, myId]
        );
        res.json(msgs);
    } catch {
        res.status(500).json({ message: 'Error fetching messages' });
    }
});

// =====================
// SOCKET.IO
// =====================

io.use((socket, next) => {
    try {
        const token = socket.handshake.auth?.token;
        if (!token) return next(new Error('Auth error'));
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret_key');
        socket.userId = decoded.id;
        next();
    } catch {
        next(new Error('Auth error'));
    }
});

io.on('connection', (socket) => {
    const userId = socket.userId;
    socketUserMap[socket.id] = userId;
    socket.join(`user_${userId}`);
    console.log(`🔗 User ${userId} connected`);

    socket.on('send_message', async ({ receiver_id, message }) => {
        if (!receiver_id || !message?.trim()) return;
        try {
            const [result] = await db.execute(
                'INSERT INTO messages (sender_id, receiver_id, message) VALUES (?, ?, ?)',
                [userId, receiver_id, message]
            );
            const [rows] = await db.execute(
                `SELECT m.*, u.name as sender_name, u.profilePic as sender_pic 
                 FROM messages m JOIN users u ON m.sender_id = u.id WHERE m.id = ?`,
                [result.insertId]
            );
            const msg = rows[0];
            io.to(`user_${receiver_id}`).emit('receive_message', msg);
            socket.emit('message_sent', msg);
        } catch (err) {
            console.error('Message error:', err.message);
        }
    });

    socket.on('disconnect', () => {
        delete socketUserMap[socket.id];
        console.log(`❌ User ${userId} disconnected`);
    });
});

// Serve index.html for all non-API routes
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../public/index.html'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));
