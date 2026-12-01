import React, { useEffect, useRef, useState } from 'react';
import { ChatHeader } from './features/chat/ChatHeader.jsx';
import { ChatArea } from './features/chat/ChatArea.jsx';
import { ChatFooter } from './features/chat/ChatFooter.jsx';
import { ConfigModal } from './features/config/ConfigModal.jsx';
import { LoginModal } from './components/LoginModal.jsx';
import { I18nProvider, useI18n } from './i18n/index.js';

if (typeof window !== 'undefined' && !(window as any).__FREYA_AUTH_FETCH_ATTACHED__) {
  (window as any).__FREYA_AUTH_FETCH_ATTACHED__ = true;
  const originalFetch = window.fetch;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const token = localStorage.getItem('freya_token');
    if (token) {
      init = init || {};
      const headers = new Headers(init.headers || {});
      if (!headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      init.headers = headers;
    }
    const res = await originalFetch(input, init);
    if (res.status === 401 && !String(input).includes('/api/auth/login')) {
      window.dispatchEvent(new CustomEvent('freya:unauthorized'));
    }
    return res;
  };
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  isTyping?: boolean;
  isTool?: boolean;
  isThought?: boolean;
}

interface BillingInfo {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  cost: number;
}

const generateId = () => {
  return (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : Math.random().toString(36).substring(2, 15);
};

function ChatApp() {
  const { t, setLocale } = useI18n();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isConnected, setIsConnected] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [billing, setBilling] = useState<BillingInfo>({
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    cost: 0
  });

  const [showConfig, setShowConfig] = useState(false);
  const [confirmModal, setConfirmModal] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string>('web:main');
  const chatPanelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (chatPanelRef.current) {
      chatPanelRef.current.scrollTop = chatPanelRef.current.scrollHeight;
    }
  }, [messages]);

  useEffect(() => {
    document.title = t('header.title', 'Freya Console');
  }, [t]);

  const getApiUrl = (path: string) => {
    const isDev = import.meta.env.DEV;
    if (isDev) return `http://localhost:3000${path}`;
    const basePath = window.location.pathname.endsWith('/')
      ? window.location.pathname.slice(0, -1)
      : window.location.pathname;
    return `${basePath}${path}`;
  };

  useEffect(() => {
    async function checkAuth() {
      try {
        const res = await fetch(getApiUrl('/api/auth/status'));
        if (res.ok) {
          const data = await res.json();
          if (data.requireAuth) {
            setAuthRequired(true);
            setIsAuthenticated(Boolean(data.authenticated));
          } else {
            setAuthRequired(false);
            setIsAuthenticated(true);
          }
        }
      } catch {
        // ignore
      } finally {
        setAuthChecking(false);
      }
    }
    checkAuth();
  }, []);

  useEffect(() => {
    const handleUnauthorized = () => {
      localStorage.removeItem('freya_token');
      setIsAuthenticated(false);
    };
    window.addEventListener('freya:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('freya:unauthorized', handleUnauthorized);
  }, []);

  useEffect(() => {
    if (authChecking || (authRequired && !isAuthenticated)) {
      return;
    }

    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let isUnmounted = false;

    function connect() {
      if (isUnmounted) return;

      let clientId = sessionStorage.getItem('freya_clientId');
      if (!clientId) {
        clientId = generateId();
        sessionStorage.setItem('freya_clientId', clientId);
      }

      const isDev = import.meta.env.DEV;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const basePath = window.location.pathname.endsWith('/')
        ? window.location.pathname
        : `${window.location.pathname}/`;
      const baseWsUrl = isDev
        ? 'ws://localhost:3000/ws'
        : `${protocol}//${window.location.host}${basePath}ws`;

      const wsUrlObj = new URL(baseWsUrl, window.location.href);
      wsUrlObj.searchParams.set('clientId', clientId);
      wsUrlObj.searchParams.set('sessionId', 'web:main');
      wsUrlObj.searchParams.set('channelType', 'web');

      const token = localStorage.getItem('freya_token');
      const protocols = token ? ['freya-auth', token] : undefined;

      ws = protocols ? new WebSocket(wsUrlObj.toString(), protocols) : new WebSocket(wsUrlObj.toString());
      wsRef.current = ws;

      ws.onopen = () => {
        setIsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          const { event: eventName, data } = payload;

          if (eventName === 'server:connected' || eventName === 'server:reconnected') {
            if (data?.language) {
              setLocale(data.language);
            }
            if (data?.sessionId) {
              sessionIdRef.current = data.sessionId;
            }
            if (eventName === 'server:connected') {
              setMessages((prev) => {
                if (prev.length > 0) return prev;
                return [{
                  id: 'sys-init',
                  role: 'assistant',
                  content: data.message
                }];
              });
            }
          } else if (eventName === 'server:language_changed') {
            if (data?.language) {
              setLocale(data.language);
            }
          } else if (eventName === 'server:reply') {
            setMessages((prev) => [
              ...prev,
              {
                id: generateId(),
                role: 'assistant',
                content: data.text,
                isTyping: false
              }
            ]);
          } else if (eventName === 'server:delta') {
            setMessages((prev) => {
              const lastMsg = prev[prev.length - 1];
              if (lastMsg && lastMsg.role === 'assistant' && lastMsg.isTyping && !lastMsg.isTool && !lastMsg.isThought) {
                return [
                  ...prev.slice(0, -1),
                  { ...lastMsg, content: lastMsg.content + data.text }
                ];
              } else {
                return [
                  ...prev,
                  {
                    id: generateId(),
                    role: 'assistant',
                    content: data.text,
                    isTyping: true
                  }
                ];
              }
            });
          } else if (eventName === 'server:billing') {
            setBilling({
              promptTokens: data.promptTokens,
              completionTokens: data.completionTokens,
              totalTokens: data.totalTokens,
              cachedPromptTokens: data.cachedPromptTokens,
              cost: data.cost
            });
          } else if (eventName === 'server:agent_thought') {
            const thoughtText = typeof data?.content === 'string' ? data.content.trim() : '';
            if (!thoughtText) return;
            const thoughtId = data?.turn !== undefined && data?.timestamp !== undefined
              ? `thought-${data.turn}-${data.timestamp}`
              : `thought-${generateId()}`;
            setMessages((prev) => {
              if (prev.some((msg) => msg.id === thoughtId)) {
                return prev;
              }
              return [
                ...prev,
                {
                  id: thoughtId,
                  role: 'assistant',
                  content: thoughtText,
                  isThought: true
                }
              ];
            });
          } else if (eventName === 'server:tool_status') {
            const toolCallId = data.toolCallId;
            const toolName = data.toolName;
            const status = data.status;
            const toolArgs = data.arguments;
            const result = data.result;
            setMessages((prev) => {
              let id = '';
              if (toolCallId) {
                id = `tool-${toolCallId}`;
              } else {
                let safeArgsString = '';
                try {
                  safeArgsString = JSON.stringify(toolArgs);
                } catch {
                  safeArgsString = String(toolArgs);
                }
                id = `tool-${toolName}-${safeArgsString}`;
              }
              const existingIndex = prev.findIndex((m) => m.id === id);

              let statusText = t('chat.toolStatusRunning', 'Executing...');
              if (status === 'completed') {
                statusText = t('chat.toolStatusSuccess', 'Succeeded');
              } else if (status === 'failed') {
                statusText = t('chat.toolStatusFailed', 'Failed: {error}', { error: String(result || '') });
              }

              let safeResult = result;
              try {
                JSON.stringify(result);
              } catch {
                safeResult = typeof result === 'object' ? String(result) : result;
              }

              let safeArgs = toolArgs;
              try {
                JSON.stringify(toolArgs);
              } catch {
                safeArgs = typeof toolArgs === 'object' ? String(toolArgs) : toolArgs;
              }

              const toolMsg: Message = {
                id,
                role: 'assistant',
                content: JSON.stringify({
                  toolName,
                  status,
                  arguments: safeArgs,
                  result: safeResult,
                  statusText
                }),
                isTool: true
              };

              if (existingIndex > -1) {
                const updated = [...prev];
                updated[existingIndex] = toolMsg;
                return updated;
              } else {
                return [...prev, toolMsg];
              }
            });
          } else if (eventName === 'server:status') {
            setIsGenerating(data.status === 'generating');
          } else if (eventName === 'server:completed') {
            setIsGenerating(false);
            setMessages((prev) => {
              const lastMsg = prev[prev.length - 1];
              if (lastMsg && lastMsg.role === 'assistant') {
                return [
                  ...prev.slice(0, -1),
                  { ...lastMsg, isTyping: false }
                ];
              }
              return prev;
            });
          }
        } catch (err) {
          console.error('WS payload parse error:', err);
        }
      };

      ws.onclose = () => {
        setIsConnected(false);
        setIsGenerating(false);
        if (!isUnmounted) {
          reconnectTimer = setTimeout(connect, 3000);
        }
      };

      ws.onerror = (err) => {
        console.error('WS connection error:', err);
        ws!.close();
      };
    }

    connect();

    return () => {
      isUnmounted = true;
      if (ws) ws.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [authChecking, authRequired, isAuthenticated]);

  const handleSend = () => {
    if (!input.trim() || !isConnected) return;
    setMessages((prev) => [
      ...prev,
      {
        id: generateId(),
        role: 'user',
        content: input
      }
    ]);
    setInput('');
    setIsGenerating(true);

    if (wsRef.current) {
      wsRef.current.send(JSON.stringify({
        event: 'client:message',
        data: {
          sessionId: sessionIdRef.current,
          content: input
        }
      }));
    }
  };

  const handleInterrupt = () => {
    if (!isConnected || !isGenerating) return;
    wsRef.current?.send(JSON.stringify({
      event: 'client:interrupt',
      data: { sessionId: sessionIdRef.current }
    }));
    setIsGenerating(false);

    setMessages((prev) => {
      const lastMsg = prev[prev.length - 1];
      if (lastMsg && lastMsg.role === 'assistant' && lastMsg.isTyping) {
        return [
          ...prev.slice(0, -1),
          { ...lastMsg, content: lastMsg.content + t('app.interrupted', ' [Interrupted]'), isTyping: false }
        ];
      }
      return prev;
    });
  };

  const handleClear = () => {
    setConfirmModal({
      title: t('app.resetTitle', 'Reset Current Session'),
      message: t('app.resetConfirmMessage', 'Are you sure you want to clear conversation history and reset the session? This cannot be undone.'),
      onConfirm: () => {
        setConfirmModal(null);
        setMessages([]);
        setBilling({
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          cachedPromptTokens: 0,
          cost: 0
        });
        if (wsRef.current && isConnected) {
          wsRef.current.send(JSON.stringify({
            event: 'client:message',
            data: {
              sessionId: sessionIdRef.current,
              content: '/reset'
            }
          }));
        }
      }
    });
  };

  if (authChecking) {
    return <div className="app-container" />;
  }

  if (authRequired && !isAuthenticated) {
    return (
      <div className="app-container" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoginModal
          onSuccess={(token) => {
            localStorage.setItem('freya_token', token);
            setIsAuthenticated(true);
          }}
          getApiUrl={getApiUrl}
        />
      </div>
    );
  }

  return (
    <div className="app-container">
      <ChatHeader
        isConnected={isConnected}
        onClear={handleClear}
        onOpenConfig={() => setShowConfig(true)}
        authRequired={authRequired}
        onLogout={async () => {
          try {
            await fetch(getApiUrl('/api/auth/logout'), { method: 'POST' });
          } catch {}
          localStorage.removeItem('freya_token');
          setIsAuthenticated(false);
        }}
      />

      <ChatArea
        messages={messages}
        chatPanelRef={chatPanelRef}
        isGenerating={isGenerating}
      />

      <ChatFooter
        input={input}
        isConnected={isConnected}
        isGenerating={isGenerating}
        billing={billing}
        onChangeInput={setInput}
        onSend={handleSend}
        onInterrupt={handleInterrupt}
      />

      {showConfig && (
        <ConfigModal
          onClose={() => setShowConfig(false)}
          getApiUrl={getApiUrl}
        />
      )}

      {confirmModal && (
        <div className="confirm-modal-overlay">
          <div className="confirm-modal-card">
            <div className="confirm-modal-title">
              <span>⚠️</span>
              <span>{confirmModal.title}</span>
            </div>
            <div className="confirm-modal-desc">
              {confirmModal.message}
            </div>
            <div className="confirm-modal-actions">
              <button className="btn-secondary" style={{ height: '32px', padding: '0 1rem' }} onClick={() => setConfirmModal(null)}>
                {t('app.cancel', 'Cancel')}
              </button>
              <button className="btn-primary" style={{ height: '32px', padding: '0 1rem', background: '#f43f5e', borderColor: '#f43f5e' }} onClick={confirmModal.onConfirm}>
                {t('app.confirmReset', 'Confirm Reset')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <I18nProvider>
      <ChatApp />
    </I18nProvider>
  );
}
