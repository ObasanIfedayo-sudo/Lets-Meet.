const API_URL = '';
const token = localStorage.getItem('token');
const currentUser = JSON.parse(localStorage.getItem('user') || '{}');

if (!token) window.location.href = 'login.html';

let activeChat = null;
let socket;

// =====================
// SOCKET SETUP
// =====================
function setupSocket() {
    socket = io({ auth: { token } });

    socket.on('connect_error', (err) => console.error('Socket error:', err.message));

    socket.on('receive_message', (msg) => {
        if (msg.sender_id === activeChat) {
            appendMessage(msg, false);
        }
        // Update sidebar preview
        updateMatchPreview(msg.sender_id, msg.message);
    });

    socket.on('message_sent', (msg) => {
        // Confirm our optimistic message with full data (already shown)
    });
}

// =====================
// LOAD MATCHES
// =====================
async function loadMatches() {
    try {
        const res = await fetch(`${API_URL}/matches`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 401) { logout(); return; }
        const matches = await res.json();

        const list = document.getElementById('matches-list');
        if (!matches.length) {
            list.innerHTML = `<div class="empty-matches"><i class="fas fa-heart-broken"></i><p>No matches yet.<br>Go swipe on the dashboard!</p></div>`;
            return;
        }

        list.innerHTML = matches.map(m => `
            <div class="match-item" id="match-${m.id}" onclick="openChat(${m.id}, '${escHtml(m.name)}', '${escHtml(m.profilePic || '')}')">
                <div class="match-avatar" id="match-avatar-${m.id}">
                    ${m.profilePic ? `<img src="${m.profilePic}" alt="${escHtml(m.name)}">` : getEmoji(m.id)}
                </div>
                <div class="match-info">
                    <div class="match-info-name">${escHtml(m.name)}</div>
                    <div class="match-info-preview" id="preview-${m.id}">Tap to chat</div>
                </div>
            </div>
        `).join('');
    } catch (err) {
        console.error('Failed to load matches:', err);
    }
}

function getEmoji(id) {
    const emojis = ['👩‍🎓', '👨‍🎓', '🧑‍🎓'];
    return emojis[id % 3];
}

function updateMatchPreview(userId, text) {
    const el = document.getElementById(`preview-${userId}`);
    if (el) el.textContent = text.length > 30 ? text.substring(0, 30) + '…' : text;
}

// =====================
// OPEN CHAT
// =====================
async function openChat(userId, name, pic) {
    activeChat = userId;

    // Update active state in sidebar
    document.querySelectorAll('.match-item').forEach(el => el.classList.remove('active'));
    document.getElementById(`match-${userId}`)?.classList.add('active');

    // Update header
    const header = document.getElementById('chat-header');
    header.classList.remove('hidden');
    document.getElementById('chat-user-name').textContent = name;

    const avatarEl = document.getElementById('chat-header-avatar');
    if (pic) {
        avatarEl.innerHTML = `<img src="${pic}" alt="${escHtml(name)}">`;
    } else {
        avatarEl.textContent = getEmoji(userId);
    }

    // Show message form
    document.getElementById('message-form').classList.remove('hidden');

    // Show messages container
    document.getElementById('chat-empty').style.display = 'none';
    const msgContainer = document.getElementById('messages-container');
    msgContainer.style.display = 'flex';
    msgContainer.innerHTML = '<div style="text-align:center;color:#888;padding:1rem;font-size:0.85rem">Loading...</div>';

    // Join socket room
    socket.emit('join_room', { userId: currentUser.id });

    // Load history
    try {
        const res = await fetch(`${API_URL}/messages/${userId}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        const messages = await res.json();
        renderMessages(messages);
    } catch {
        msgContainer.innerHTML = '<div style="text-align:center;color:#888">Error loading messages</div>';
    }
}

// =====================
// RENDER MESSAGES
// =====================
function renderMessages(messages) {
    const container = document.getElementById('messages-container');
    if (!messages.length) {
        container.innerHTML = `<div style="text-align:center;color:var(--muted);font-size:0.85rem;margin:auto">No messages yet. Say hello! 👋</div>`;
        return;
    }
    container.innerHTML = '';
    messages.forEach(m => appendMessage(m, m.sender_id === currentUser.id, false));
    container.scrollTop = container.scrollHeight;
}

function appendMessage(msg, isSent, scroll = true) {
    const container = document.getElementById('messages-container');
    const el = document.createElement('div');
    el.className = `message ${isSent ? 'sent' : 'received'}`;

    const time = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    el.innerHTML = `
        ${escHtml(msg.message)}
        <div class="msg-time">${time}</div>
    `;
    container.appendChild(el);
    if (scroll) container.scrollTop = container.scrollHeight;
}

// =====================
// SEND MESSAGE
// =====================
document.getElementById('message-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('message-input');
    const message = input.value.trim();
    if (!message || !activeChat) return;

    // Optimistic UI
    const optimisticMsg = {
        message,
        sender_id: currentUser.id,
        timestamp: new Date().toISOString()
    };
    appendMessage(optimisticMsg, true);
    input.value = '';

    // Send via socket
    socket.emit('send_message', { receiver_id: activeChat, message });
    updateMatchPreview(activeChat, message);
});

// =====================
// HELPERS
// =====================
function escHtml(s) {
    if (!s) return '';
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function logout() {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    window.location.href = 'login.html';
}

setupSocket();
loadMatches();
