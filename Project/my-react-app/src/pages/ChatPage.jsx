import { useState, useRef, useEffect, useCallback } from 'react';
import { useUser, useClerk } from '@clerk/clerk-react';
import '../styles/chat.css';

// ── API base ──────────────────────────────────────────────────────────────────
// Dev:  add VITE_API_BASE=http://localhost:7860 to your .env file
// Prod: add VITE_API_BASE=https://<your-hf-username>-justawake.hf.space
//       in Vercel / Netlify environment settings
const API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:7860';
const CHAT_URL = `${API_BASE}/api/chat`;
const STT_URL = `${API_BASE}/api/stt`;
const TTS_URL = `${API_BASE}/api/tts`;

// ── Utilities ─────────────────────────────────────────────────────────────────
function getDateLabel(dateStr) {
  const d = new Date(dateStr);
  const now = new Date();
  const diff = Math.floor((now - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function getTitleFromMessages(messages) {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return 'New conversation';
  return first.content.slice(0, 36) + (first.content.length > 36 ? '…' : '');
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function loadHistory() {
  try { return JSON.parse(localStorage.getItem('ja_history') || '[]'); }
  catch { return []; }
}

function saveHistory(h) {
  localStorage.setItem('ja_history', JSON.stringify(h));
}

async function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

// ── Icons ─────────────────────────────────────────────────────────────────────
const PlusIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const SendIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="22" y1="2" x2="11" y2="13" />
    <polygon points="22 2 15 22 11 13 2 9 22 2" />
  </svg>
);

const MicIcon = ({ recording }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="2" width="6" height="12" rx="3" fill={recording ? 'currentColor' : 'none'} />
    <path d="M5 10a7 7 0 0 0 14 0" />
    <line x1="12" y1="19" x2="12" y2="22" />
    <line x1="8" y1="22" x2="16" y2="22" />
  </svg>
);

const SpeakerIcon = ({ muted }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
    {muted ? (
      <>
        <line x1="23" y1="9" x2="17" y2="15" />
        <line x1="17" y1="9" x2="23" y2="15" />
      </>
    ) : (
      <>
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      </>
    )}
  </svg>
);

// ── Component ─────────────────────────────────────────────────────────────────
export default function ChatPage() {
  const { user } = useUser();
  const { signOut } = useClerk();

  const displayName = user?.firstName
    ?? user?.emailAddresses?.[0]?.emailAddress?.split('@')[0]
    ?? 'you';

  // chat state
  const [history, setHistory] = useState(loadHistory);
  const [activeId, setActiveId] = useState(history[0]?.id ?? null);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');

  // voice state
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(true);
  const [speaking, setSpeaking] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);

  // refs
  const healthPollRef = useRef(null);
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const mediaRecRef = useRef(null);
  const audioChunksRef = useRef([]);
  const ttsAudioRef = useRef(null);

  const activeChat = history.find((c) => c.id === activeId) ?? null;
  const messages = activeChat?.messages ?? [];

  // scroll + persist
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingText]);

  useEffect(() => { saveHistory(history); }, [history]);

  // Fetch chats from DB on mount
  useEffect(() => {
    if (!user) return;

    const fetchChats = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/chats/${user.id}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.length > 0) {
            setHistory(data);
            setActiveId(prev => prev || data[0].id);
          }
        }
      } catch (err) {
        console.error("Failed to fetch chats", err);
      }
    };
    fetchChats();
  }, [user]);

  useEffect(() => {
    const HEALTH_URL = `${API_BASE}/health`;

    const check = async () => {
      try {
        const res = await fetch(HEALTH_URL);
        const data = await res.json();
        if (data.models_ready) {
          setModelsReady(true);
          clearInterval(healthPollRef.current);
        }
      } catch {
        // Space still waking up — keep polling
      }
    };

    check(); // immediate first check
    healthPollRef.current = setInterval(check, 4000); // then every 4s

    return () => clearInterval(healthPollRef.current);
  }, []);

  // new chat
  const newChat = useCallback(async () => {
    const id = genId();
    const newChatObj = { id, user_id: user?.id, date: new Date().toISOString(), messages: [] };

    setHistory((h) => [newChatObj, ...h]);
    setActiveId(id);
    setInput('');
    setStreamingText('');
    setTimeout(() => inputRef.current?.focus(), 50);

    if (user) {
      fetch(`${API_BASE}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newChatObj)
      }).catch(err => console.error("DB Insert Error:", err));
    }
  }, [user]);

  const deleteChat = useCallback(async (e, id) => {
    e.stopPropagation();
    setHistory((h) => {
      const next = h.filter((c) => c.id !== id);
      if (activeId === id) setActiveId(next[0]?.id ?? null);
      return next;
    });

    if (user) {
      fetch(`${API_BASE}/api/chats/${id}?user_id=${user.id}`, {
        method: 'DELETE'
      }).catch(err => console.error("DB Delete Error:", err));
    }
  }, [activeId, user]);

  useEffect(() => {
    if (history.length === 0) newChat();
    else setActiveId(history[0].id);
  }, []); // eslint-disable-line

  const updateChatMessages = useCallback((id, updater) => {
    setHistory((h) =>
      h.map((c) => (c.id === id ? { ...c, messages: updater(c.messages) } : c))
    );
  }, []);

  // ── TTS ───────────────────────────────────────────────────────────────────
  const speakText = useCallback(async (text) => {
    if (!ttsEnabled || !text.trim() || !modelsReady) return;
    if (ttsAudioRef.current) { ttsAudioRef.current.pause(); ttsAudioRef.current = null; }

    try {
      setSpeaking(true);
      const res = await fetch(TTS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || `TTS failed with status ${res.status}`);
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      audio.onended = () => { setSpeaking(false); URL.revokeObjectURL(url); };
      audio.onerror = () => setSpeaking(false);
      audio.play();
    } catch (err) {
      console.error("TTS Error:", err);
      // Only alert if it's a model loading error so we don't spam the user
      if (err.message.includes("loading")) {
        alert("Voice model is still loading on the server. Try again in a few seconds!");
      }
      setSpeaking(false);
    }
  }, [ttsEnabled, modelsReady]);

  // ── Send message — parses SSE stream from HF backend ─────────────────────
  const sendMessage = useCallback(async (overrideText) => {
    const text = (overrideText ?? input).trim();
    if (!text || streaming) return;

    const chatId = activeId;
    const userMsg = { role: 'user', content: text };

    updateChatMessages(chatId, (msgs) => [...msgs, userMsg]);
    setInput('');
    setStreaming(true);
    setStreamingText('');

    const currentMessages = [...(activeChat?.messages ?? []), userMsg];

    // Sync user message to DB immediately
    if (user) {
      fetch(`${API_BASE}/api/chats/${chatId}?user_id=${user.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(currentMessages)
      }).catch(err => console.error("DB Update Error:", err));
    }

    try {
      const controller = new AbortController();
      abortRef.current = controller;

      const res = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ messages: currentMessages }),
      });

      if (!res.ok) throw new Error(`API error ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let full = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';   // keep incomplete last line in buffer

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;

          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') break;

          let json;
          try {
            json = JSON.parse(data);
          } catch {
            continue; // partial line — skip
          }
          if (json.error) throw new Error(json.error);
          const token = json.content ?? '';
          full += token;
          setStreamingText(full);
        }
      }

      const finalMessages = [...currentMessages, { role: 'assistant', content: full }];
      updateChatMessages(chatId, () => finalMessages);
      setStreamingText('');

      // Sync final response to DB
      if (user) {
        fetch(`${API_BASE}/api/chats/${chatId}?user_id=${user.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(finalMessages)
        }).catch(err => console.error("DB Update Error:", err));
      }

      speakText(full);        // 🔊 read the response aloud
    } catch (err) {
      if (err.name !== 'AbortError') {
        updateChatMessages(chatId, (msgs) => [
          ...msgs,
          { role: 'assistant', content: "couldn't connect to the server. is the HF Space running?" },
        ]);
        setStreamingText('');
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [input, streaming, activeId, activeChat, updateChatMessages, speakText]);

  // ── Mic recording ─────────────────────────────────────────────────────────
  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const options = MediaRecorder.isTypeSupported('audio/webm')
        ? { mimeType: 'audio/webm' }
        : {};
      const rec = new MediaRecorder(stream, options);
      audioChunksRef.current = [];

      rec.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };

      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const mimeType = rec.mimeType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, { type: mimeType });

        setTranscribing(true);
        try {
          const b64 = await blobToBase64(blob);
          const res = await fetch(STT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio: b64, mime_type: mimeType }),
          });

          const data = await res.json();
          if (!res.ok) {
            throw new Error(data.error || "STT failed");
          }

          if (data.text?.trim()) sendMessage(data.text.trim());
        } catch (err) {
          console.error("STT Error:", err);
          if (err.message.includes("loading")) {
            alert("Speech recognition model is still loading on the server. Try again in a few seconds!");
          }
        } finally {
          setTranscribing(false);
        }
      };

      rec.start();
      mediaRecRef.current = rec;
      setRecording(true);
    } catch {
      alert('Microphone access denied. Please allow it in your browser settings.');
    }
  }, [sendMessage]);

  const stopRecording = useCallback(() => {
    mediaRecRef.current?.stop();
    mediaRecRef.current = null;
    setRecording(false);
  }, []);

  const toggleMic = useCallback(() => {
    if (recording) stopRecording(); else startRecording();
  }, [recording, startRecording, stopRecording]);

  const toggleSpeaker = useCallback(() => {
    if (speaking) {
      ttsAudioRef.current?.pause();
      ttsAudioRef.current = null;
      setSpeaking(false);
    }
    setTtsEnabled((v) => !v);
  }, [speaking]);

  // ── Input handlers ────────────────────────────────────────────────────────
  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  };

  const handleInput = (e) => {
    setInput(e.target.value);
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px';
  };

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="chat-page">

      {/* SIDEBAR */}
      <aside className="sidebar">
        <div className="sidebar-logo">Kind<span>eled</span></div>

        <button className="btn-new-chat" onClick={newChat}>
          <PlusIcon /> New conversation
        </button>

        {history.length > 0 && (
          <>
            <p className="sidebar-section-label">Recent</p>
            <div className="history-list">
              {history.map((chat) => (
                <div
                  key={chat.id}
                  className={`history-item ${chat.id === activeId ? 'active' : ''}`}
                  onClick={() => setActiveId(chat.id)}
                >
                  <div className="history-item-content">
                    <span className="history-item-title">{getTitleFromMessages(chat.messages)}</span>
                    <span className="history-item-date">{getDateLabel(chat.date)}</span>
                  </div>
                  <button className="delete-btn" onClick={(e) => deleteChat(e, chat.id)} title="Delete chat">
                    ×
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="user-avatar">{displayName[0].toUpperCase()}</div>
            <span className="user-name">{displayName}</span>
            <button className="signout-btn" onClick={() => signOut()} title="Sign out">
              <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN */}
      <div className="chat-main">

        {/* Header */}
        <div className="chat-header">
          <div className="chat-header-info">
            <div className="header-avatar">j</div>
            <div>
              <div className="header-name">justawake</div>
              <div className="header-status">
                <span className={modelsReady ? "status-dot-green" : "status-dot-yellow"} />
                {!modelsReady ? 'warming up…' :
                  speaking ? 'speaking…' :
                    transcribing ? 'listening…' :
                      streaming ? 'typing…' : 'online'}
              </div>
            </div>
          </div>

          {/* Speaker toggle */}
          <button
            className={`speaker-btn ${!ttsEnabled ? 'muted' : ''}`}
            onClick={toggleSpeaker}
            title={ttsEnabled ? 'Mute voice' : 'Unmute voice'}
          >
            <SpeakerIcon muted={!ttsEnabled} />
          </button>
        </div>

        {/* Messages */}
        <div className="messages-area">
          {messages.length === 0 && !streaming ? (
            <div className="empty-state">
              <p className="empty-title">hey. up late?</p>
              <p className="empty-sub">say whatever's on your mind. or nothing at all.</p>
            </div>
          ) : (
            <div className="messages-inner">
              {messages.map((msg, i) => (
                <div key={i} className={`message-row ${msg.role === 'user' ? 'user' : 'them'}`}>
                  <div className={`message-bubble ${msg.role === 'user' ? 'user' : 'them'}`}>
                    {msg.content}
                  </div>
                </div>
              ))}

              {streaming && (
                <div className="message-row them">
                  {streamingText ? (
                    <div className="message-bubble them">
                      {streamingText}<span className="cursor" />
                    </div>
                  ) : (
                    <div className="typing-indicator">
                      <div className="typing-dot" />
                      <div className="typing-dot" />
                      <div className="typing-dot" />
                    </div>
                  )}
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Input */}
        <div className="input-area">
          <div className="input-box">
            <button
              className={`mic-btn ${recording ? 'recording' : ''} ${transcribing ? 'transcribing' : ''}`}
              onClick={toggleMic}
              disabled={streaming || transcribing || !modelsReady}
              title={
                !modelsReady ? 'Voice model loading…' :
                  recording ? 'Stop recording' : 'Speak your message'
              }
            >
              <MicIcon recording={recording} />
            </button>

            <textarea
              ref={inputRef}
              className="chat-input"
              placeholder={
                recording ? 'listening…' :
                  transcribing ? 'transcribing…' :
                    'say something…'
              }
              rows={1}
              value={input}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              disabled={streaming || recording || transcribing}
            />

            <button
              className="send-btn"
              onClick={() => sendMessage()}
              disabled={!input.trim() || streaming}
            >
              <SendIcon />
            </button>
          </div>
        </div>

      </div>
    </div>
  );
}