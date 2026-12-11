import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  History,
  MessageSquarePlus,
  Send,
  Terminal,
  X,
} from 'lucide-react';
import type { ChatMessage, ChatSession, PendingApproval } from '../../shared/types';

interface CoPilotDrawerProps {
  sessions: ChatSession[];
  activeSessionId: string;
  messages: ChatMessage[];
  sending: boolean;
  onSelectSession: (id: string) => void;
  onCreateSession: () => Promise<void>;
  onSendMessage: (text: string) => Promise<void>;
  onResolveApproval: (approval: PendingApproval, decision: 'approve' | 'reject') => Promise<void>;
}

export const CoPilotDrawer: React.FC<CoPilotDrawerProps> = ({
  sessions,
  activeSessionId,
  messages,
  sending,
  onSelectSession,
  onCreateSession,
  onSendMessage,
  onResolveApproval,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [showSessionsMenu, setShowSessionsMenu] = useState(false);
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (expanded) {
      endRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [messages, expanded]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    if (!expanded) setExpanded(true);
    await onSendMessage(text);
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId);

  return (
    <section
      aria-label="System Assistant Co-Pilot Inbox"
      className="relative z-30 border-t shrink-0"
      style={{
        backgroundColor: 'var(--bg-surface-solid)',
        borderColor: 'var(--border-hud)',
      }}
    >
      {/* Click-to-Expand Message Feed */}
      {expanded && (
        <div className="flex flex-col h-[300px] sm:h-[320px] border-b" style={{ borderColor: 'var(--border-subtle)' }}>
          <div
            className="flex items-center justify-between px-3 py-1.5 border-b text-xs"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Terminal className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="font-semibold truncate">
                {activeSession?.title || 'System Assistant'}
              </span>
              <span className="font-mono-num text-[11px] text-slate-400 hidden sm:inline">
                ({activeSessionId})
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowSessionsMenu((v) => !v)}
                  className="hud-btn-ghost px-2 py-1 rounded text-[11px] flex items-center gap-1"
                >
                  <History className="w-3 h-3" />
                  Sessions
                </button>
                {showSessionsMenu && (
                  <div
                    className="absolute right-0 bottom-8 w-64 max-h-56 overflow-y-auto rounded-md border p-1.5 shadow-xl z-40"
                    style={{
                      backgroundColor: 'var(--bg-surface-solid)',
                      borderColor: 'var(--border-hud)',
                    }}
                  >
                    {sessions.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          onSelectSession(s.id);
                          setShowSessionsMenu(false);
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded text-xs truncate hover:bg-white/10"
                        style={
                          s.id === activeSessionId
                            ? { color: 'var(--accent)', backgroundColor: 'var(--accent-soft)' }
                            : undefined
                        }
                      >
                        {s.title}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={onCreateSession}
                aria-label="New Chat Session"
                className="hud-btn-ghost px-2 py-1 rounded text-[11px] flex items-center gap-1"
              >
                <MessageSquarePlus className="w-3 h-3" />
                New
              </button>

              <button
                type="button"
                onClick={() => setExpanded(false)}
                aria-label="Minimize Co-Pilot"
                className="hud-btn-ghost p-1 rounded"
              >
                <ChevronDown className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-3 py-2.5 space-y-2.5 text-sm">
            {messages.length === 0 ? (
              <div className="text-xs text-slate-400 py-4 text-center">
                সিস্টেম অ্যাসিস্ট্যান্টের সাথে কথা বলুন — লগ অডিট, ওয়ার্কারদের চিন্তা দেখা, শেয়ার্ড মেমোরিতে শিক্ষা যোগ বা নতুন স্কিল/প্লাগইন তৈরি করতে লিখুন।
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className="max-w-[90%] sm:max-w-[78%] rounded-lg px-3 py-2 text-xs sm:text-sm whitespace-pre-wrap leading-relaxed"
                    style={
                      m.role === 'user'
                        ? { backgroundColor: 'var(--accent-soft)', border: '1px solid var(--border-hud)' }
                        : { backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)' }
                    }
                  >
                    {m.content}

                    {m.toolTrace && m.toolTrace.length > 0 && (
                      <div className="mt-1.5 pt-1 border-t border-white/10 text-[11px] font-mono-num text-slate-400">
                        Tools: {m.toolTrace.join(' · ')}
                      </div>
                    )}

                    {m.pendingApproval && (
                      <div className="mt-2 p-2.5 rounded border border-amber-500/40 bg-black/30 space-y-2">
                        <div className="text-xs font-semibold text-amber-300">
                          {m.pendingApproval.title}
                        </div>
                        <div className="text-[11px] text-slate-300">{m.pendingApproval.summary}</div>
                        <pre className="text-[11px] font-mono-num bg-black/50 p-2 rounded overflow-x-auto max-h-28 text-slate-200">
                          {m.pendingApproval.preview}
                        </pre>
                        {m.pendingApproval.status === 'pending' ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onResolveApproval(m.pendingApproval!, 'approve')}
                              className="px-3 py-1 rounded text-xs font-semibold bg-emerald-500 text-slate-950 flex items-center gap-1"
                            >
                              <Check className="w-3.5 h-3.5" />
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => onResolveApproval(m.pendingApproval!, 'reject')}
                              className="px-3 py-1 rounded text-xs border border-red-500/40 text-red-400 flex items-center gap-1"
                            >
                              <X className="w-3.5 h-3.5" />
                              Reject
                            </button>
                          </div>
                        ) : (
                          <div className="text-[11px] font-mono-num text-slate-400">
                            Status: {m.pendingApproval.status.toUpperCase()}
                            {m.pendingApproval.resultMessage ? ` — ${m.pendingApproval.resultMessage}` : ''}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
            <div ref={endRef} />
          </div>
        </div>
      )}

      {/* Compact Single-Row Inbox Bar (Always reachable, click to expand/minimize) */}
      <form onSubmit={handleSubmit} className="flex items-center gap-2 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-label={expanded ? 'Minimize Assistant Inbox' : 'Expand Assistant Inbox'}
          className="hud-btn-ghost flex items-center justify-center min-w-[38px] min-h-[38px] rounded-md shrink-0"
          title={expanded ? 'Minimize' : 'Expand'}
        >
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
        </button>

        {!expanded && (
          <button
            type="button"
            onClick={onCreateSession}
            aria-label="Start New Chat"
            title="New Chat Session"
            className="hud-btn-ghost flex items-center justify-center min-w-[38px] min-h-[38px] rounded-md shrink-0"
          >
            <MessageSquarePlus className="w-4 h-4" />
          </button>
        )}

        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="System Assistant-কে লিখুন..."
          className="flex-1 min-w-0 bg-black/30 border rounded-md px-3 min-h-[38px] text-xs sm:text-sm focus:outline-none"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
        />

        <button
          type="submit"
          disabled={sending || !input.trim()}
          aria-label="Send Message"
          className="hud-btn-primary flex items-center justify-center gap-1.5 px-3.5 min-h-[38px] rounded-md text-xs shrink-0 disabled:opacity-45"
        >
          <Send className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{sending ? 'Sending...' : 'Send'}</span>
        </button>
      </form>
    </section>
  );
};
