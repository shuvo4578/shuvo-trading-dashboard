import crypto from 'node:crypto';
import type { ChatMessage, ChatSession, MemoryLesson, PendingApproval } from '../../shared/types.ts';
import { getSettingJson, memoryDb, setSettingJson, tradingDb } from '../db.ts';
import { readLogTail, writeLog } from '../logger.ts';
import { callOpenAIChat, callOpenAIEmbedding, isEndpointConfigured, parseOpenAIJsonContent } from '../llm/openaiClient.ts';

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Unified Shared Memory Agent:
 * Both System Assistant (read/write) AND Trading Workers (read-only) use the SAME memory.db!
 */
export class MemoryAgent {
  public createSession(title = 'New Session'): ChatSession {
    const id = `sess_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    memoryDb
      .prepare('INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, title, now, now);
    return { id, title, createdAt: now, updatedAt: now };
  }

  public listSessions(): ChatSession[] {
    const rows = memoryDb
      .prepare('SELECT id, title, created_at, updated_at FROM chat_sessions ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public deleteSession(sessionId: string): void {
    memoryDb.prepare('DELETE FROM chat_sessions WHERE id = ?').run(sessionId);
  }

  public updateSessionTitle(sessionId: string, title: string): void {
    memoryDb
      .prepare('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, new Date().toISOString(), sessionId);
  }

  public getMessages(sessionId: string): ChatMessage[] {
    const rows = memoryDb
      .prepare('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as ChatMessage['role'],
      content: String(r.content),
      toolTrace: r.tool_trace_json ? (JSON.parse(String(r.tool_trace_json)) as string[]) : undefined,
      pendingApproval: r.pending_approval_json
        ? (JSON.parse(String(r.pending_approval_json)) as PendingApproval)
        : undefined,
      createdAt: String(r.created_at),
    }));
  }

  public appendMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'>): ChatMessage {
    const id = `msg_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();

    memoryDb
      .prepare(`
        INSERT INTO chat_messages (id, session_id, role, content, tool_trace_json, pending_approval_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        msg.sessionId,
        msg.role,
        msg.content,
        msg.toolTrace ? JSON.stringify(msg.toolTrace) : null,
        msg.pendingApproval ? JSON.stringify(msg.pendingApproval) : null,
        createdAt
      );

    memoryDb
      .prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?')
      .run(createdAt, msg.sessionId);

    return { ...msg, id, createdAt };
  }

  public updateMessageApproval(approvalId: string, updated: PendingApproval): void {
    const rows = memoryDb
      .prepare('SELECT id, pending_approval_json FROM chat_messages WHERE pending_approval_json IS NOT NULL')
      .all() as Array<{ id: string; pending_approval_json: string }>;
    for (const row of rows) {
      const parsed = JSON.parse(row.pending_approval_json) as PendingApproval;
      if (parsed.id === approvalId) {
        memoryDb
          .prepare('UPDATE chat_messages SET pending_approval_json = ? WHERE id = ?')
          .run(JSON.stringify(updated), row.id);
        break;
      }
    }
  }

  public async addLesson(input: {
    pair: string;
    category: string;
    lesson: string;
    source: 'assistant' | 'trade_audit' | 'user';
    importance?: number;
  }): Promise<MemoryLesson> {
    const id = `lesson_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const importance = input.importance ?? 7;

    const embedding = await callOpenAIEmbedding(`${input.pair} ${input.category}: ${input.lesson}`);

    memoryDb.exec('BEGIN');
    try {
      memoryDb
        .prepare(`
          INSERT INTO lessons_learned (id, pair, category, lesson, source, importance, embedding_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.pair.toUpperCase(),
          input.category,
          input.lesson,
          input.source,
          importance,
          embedding ? JSON.stringify(embedding) : null,
          createdAt
        );

      memoryDb
        .prepare('INSERT INTO lessons_fts (id, pair, category, lesson) VALUES (?, ?, ?, ?)')
        .run(id, input.pair.toUpperCase(), input.category, input.lesson);
      memoryDb.exec('COMMIT');
    } catch (error) {
      memoryDb.exec('ROLLBACK');
      throw error;
    }

    return {
      id,
      pair: input.pair.toUpperCase(),
      category: input.category,
      lesson: input.lesson,
      source: input.source,
      importance,
      createdAt,
    };
  }

  public listLessons(limit = 50): MemoryLesson[] {
    const rows = memoryDb
      .prepare('SELECT id, pair, category, lesson, source, importance, created_at FROM lessons_learned ORDER BY importance DESC, created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      pair: String(r.pair),
      category: String(r.category),
      lesson: String(r.lesson),
      source: String(r.source) as MemoryLesson['source'],
      importance: Number(r.importance),
      createdAt: String(r.created_at),
    }));
  }

  /**
   * Hybrid retrieval (FTS5 + Vector Embedding Cosine Similarity) shared across Assistant & Workers.
   */
  public async querySharedMemory(
    query: string,
    pair?: string,
    limit = 5,
    onlyPairs?: string[]
  ): Promise<MemoryLesson[]> {
    const normalizedPair = pair?.toUpperCase();
    const scopedPairs = onlyPairs?.map((p) => p.toUpperCase()).filter(Boolean);
    if (scopedPairs && scopedPairs.length === 0) return [];
    const allRows = (scopedPairs && scopedPairs.length > 0
      ? memoryDb
        .prepare(
          `SELECT * FROM lessons_learned WHERE pair IN (${scopedPairs.map(() => '?').join(', ')})
           ORDER BY CASE WHEN pair = ? THEN 0 ELSE 1 END, importance DESC, created_at DESC LIMIT 100`
        )
        .all(...scopedPairs, normalizedPair || '')
      : memoryDb
        .prepare('SELECT * FROM lessons_learned ORDER BY importance DESC, created_at DESC LIMIT 100')
        .all()) as Array<Record<string, unknown>>;

    if (allRows.length === 0) return [];

    const ftsScores = new Map<string, number>();
    const safeQuery = query.replace(/[^a-zA-Z0-9\s]/g, ' ').trim();
    if (safeQuery) {
      try {
        const tokens = safeQuery
          .split(/\s+/)
          .filter((t) => t.length >= 2)
          .slice(0, 6)
          .map((t) => `"${t}"`)
          .join(' OR ');
        if (tokens) {
          const ftsMatches = memoryDb
            .prepare('SELECT id, bm25(lessons_fts) AS rank FROM lessons_fts WHERE lessons_fts MATCH ? LIMIT 25')
            .all(tokens) as Array<{ id: string; rank: number }>;
          for (const m of ftsMatches) {
            ftsScores.set(m.id, Math.max(0.1, 1 / (1 + Math.abs(m.rank))));
          }
        }
      } catch {
        // ignore malformed FTS query
      }
    }

    const queryEmbedding = await callOpenAIEmbedding(`${pair || ''} ${query}`);
    const scored = allRows.map((r) => {
      const id = String(r.id);
      const rowPair = String(r.pair);
      const pairBonus = normalizedPair
        ? rowPair === normalizedPair ? 0.35 : rowPair === 'ALL' ? 0.1 : 0
        : 0;
      const ftsScore = ftsScores.get(id) || 0;

      let vecScore = 0;
      if (queryEmbedding && r.embedding_json) {
        try {
          const emb = JSON.parse(String(r.embedding_json)) as number[];
          vecScore = Math.max(0, cosineSimilarity(queryEmbedding, emb));
        } catch {
          vecScore = 0;
        }
      }

      const importanceBonus = (Number(r.importance) || 5) / 30;
      const totalScore = pairBonus + ftsScore * 0.6 + vecScore * 0.9 + importanceBonus;

      return {
        score: totalScore,
        item: {
          id,
          pair: rowPair,
          category: String(r.category),
          lesson: String(r.lesson),
          source: String(r.source) as MemoryLesson['source'],
          importance: Number(r.importance),
          createdAt: String(r.created_at),
        },
      };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.item);
  }

  /**
   * Read-Only formatted context delivered to Entry Worker and Trade Manager Worker
   * from the SAME shared memory used by System Assistant.
   */
  public async getReadOnlyWorkerContext(
    pair: string,
    situation: string,
    onlyPairs?: string[]
  ): Promise<string> {
    const lessons = await this.querySharedMemory(situation, pair, 5, onlyPairs);
    if (lessons.length === 0) return 'No prior shared lessons recorded yet.';
    return lessons
      .map((l, i) => `${i + 1}. [${l.pair} · ${l.category} · imp=${l.importance}] ${l.lesson}`)
      .join('\n');
  }


  /**
   * Uses the dedicated Memory Agent LLM (if configured in .env) to distill a closed trade
   * into a concise reusable lesson saved to shared memory.db.
   */
  public async distillClosedTradeLesson(tradeSummary: string, pair: string): Promise<void> {
    if (!isEndpointConfigured('memory')) {
      return;
    }
    try {
      const res = await callOpenAIChat('memory', [
        {
          role: 'system',
          content:
            'You are the Memory Agent of an autonomous trading desk. Extract one crisp, non-rigid lesson (max 2 sentences) from this closed trade for future awareness by both the System Assistant and Trading Workers. Reply with JSON: {"category":"...", "lesson":"...", "importance": 1-10}.',
        },
        { role: 'user', content: tradeSummary },
      ], { jsonMode: true, temperature: 0.2 });

      const parsed = parseOpenAIJsonContent<{ category?: string; lesson?: string; importance?: number }>(res.content);
      if (parsed.lesson) {
        await this.addLesson({
          pair,
          category: parsed.category || 'trade_audit',
          lesson: parsed.lesson,
          source: 'trade_audit',
          importance: parsed.importance ?? 7,
        });
      }
    } catch (err) {
      writeLog('system', 'WARN', 'Memory Agent distillation failed', { error: (err as Error).message });
    }
  }

  private isSyncing = false;

  /**
   * Continuous Memory Sync:
   * Periodically inspects new chat sessions/messages, trading.db (closed trades & worker thoughts),
   * and logs (entry_worker, manager_worker, system) using BOTH Memory LLM + Embedding models,
   * keeping memory.db continuously updated without reprocessing old items.
   */
  public async syncFromSystemSources(): Promise<{ addedLessons: number; backfilledEmbeddings: number; skippedReason?: string }> {
    if (this.isSyncing) {
      return { addedLessons: 0, backfilledEmbeddings: 0, skippedReason: 'sync_already_running' };
    }
    this.isSyncing = true;
    let addedLessons = 0;
    let backfilledEmbeddings = 0;

    try {
      // 1. Backfill embeddings on any lessons that do not yet have vectors when embedding model is ready
      if (isEndpointConfigured('embedding')) {
        const missing = memoryDb
          .prepare('SELECT id, pair, category, lesson FROM lessons_learned WHERE embedding_json IS NULL LIMIT 10')
          .all() as Array<{ id: string; pair: string; category: string; lesson: string }>;
        for (const row of missing) {
          const emb = await callOpenAIEmbedding(`${row.pair} ${row.category}: ${row.lesson}`);
          if (emb) {
            memoryDb.prepare('UPDATE lessons_learned SET embedding_json = ? WHERE id = ?').run(JSON.stringify(emb), row.id);
            backfilledEmbeddings += 1;
          }
        }
      }

      if (!isEndpointConfigured('memory')) {
        return { addedLessons, backfilledEmbeddings, skippedReason: 'memory_llm_not_configured' };
      }

      const storedCursors = getSettingJson<Partial<Record<'lastChatAt' | 'lastThoughtAt' | 'lastTradeAt' | 'lastLogDigestHash', unknown>>>('memory_sync_cursors', {});
      const cursorText = (value: unknown): string => (typeof value === 'string' ? value : '');
      const cursors = {
        lastChatAt: cursorText(storedCursors.lastChatAt),
        lastThoughtAt: cursorText(storedCursors.lastThoughtAt),
        lastTradeAt: cursorText(storedCursors.lastTradeAt),
        lastLogDigestHash: cursorText(storedCursors.lastLogDigestHash),
      };

      const newChats = memoryDb
        .prepare('SELECT role, content, created_at FROM chat_messages WHERE created_at > ? ORDER BY created_at ASC LIMIT 20')
        .all(cursors.lastChatAt ?? '') as Array<{ role: string; content: string; created_at: string }>;

      const newTrades = tradingDb
        .prepare('SELECT pair, direction, realized_pnl, r_multiple, close_reason, closed_at FROM trade_history WHERE closed_at > ? ORDER BY closed_at ASC LIMIT 10')
        .all(cursors.lastTradeAt) as Array<Record<string, unknown>>;

      const newThoughts = tradingDb
        .prepare('SELECT worker, pair, action, thought, created_at FROM worker_thoughts WHERE created_at > ? ORDER BY created_at ASC LIMIT 15')
        .all(cursors.lastThoughtAt) as Array<Record<string, unknown>>;

      const logTail = [
        ...readLogTail('system', 12).filter((l) => l.includes('[WARN]') || l.includes('[ERROR]')),
        ...readLogTail('entry_worker', 8),
        ...readLogTail('manager_worker', 8),
      ].join('\n');
      const logHash = logTail ? crypto.createHash('sha1').update(logTail).digest('hex') : '';
      const hasNewLogs = Boolean(logHash && logHash !== cursors.lastLogDigestHash);

      if (newChats.length === 0 && newTrades.length === 0 && newThoughts.length === 0 && !hasNewLogs) {
        return { addedLessons, backfilledEmbeddings };
      }

      const existingLessons = this.listLessons(15)
        .map((l) => `[${l.pair}] ${l.lesson}`)
        .join('\n');

      const res = await callOpenAIChat(
        'memory',
        [
          {
            role: 'system',
            content: `You are the Continuous Shared Memory Agent of an autonomous trading server.
Inspect recent chat sessions, closed trades, worker thought traces, and system/worker logs.
Extract up to 3 genuinely NEW, non-duplicate, high-value operational or trading lessons for System Assistant & Trading Workers (avoid repeating existing lessons).
Reply ONLY in JSON:
{
  "lessons": [
    { "pair": "ALL" | "XAUUSD" | ..., "category": "user_guidance|trade_audit|worker_behavior|system_health", "lesson": "max 2 concise sentences", "importance": 1-10 }
  ]
}`,
          },
          {
            role: 'user',
            content: JSON.stringify({
              existingLessons,
              recentChats: newChats.map((c) => `[${c.role}] ${c.content.slice(0, 300)}`),
              recentClosedTrades: newTrades,
              recentWorkerThoughts: newThoughts,
              recentLogHighlights: hasNewLogs ? logTail.slice(0, 2500) : '',
            }),
          },
        ],
        { jsonMode: true, temperature: 0.2, maxTokens: 1024 }
      );

      const parsed = parseOpenAIJsonContent<{
        lessons?: Array<{ pair?: string; category?: string; lesson?: string; importance?: number }>;
      }>(res.content);

      for (const item of (parsed.lessons || []).slice(0, 3)) {
        if (!item.lesson || !item.lesson.trim()) continue;
        await this.addLesson({
          pair: item.pair || 'ALL',
          category: item.category || 'system_audit',
          lesson: item.lesson.trim(),
          source: 'trade_audit',
          importance: Number(item.importance || 7),
        });
        addedLessons += 1;
      }

      setSettingJson('memory_sync_cursors', {
        lastChatAt: newChats.length > 0 ? newChats[newChats.length - 1].created_at : cursors.lastChatAt,
        lastThoughtAt: newThoughts.length > 0 ? String(newThoughts[newThoughts.length - 1].created_at) : cursors.lastThoughtAt,
        lastTradeAt: newTrades.length > 0 ? String(newTrades[newTrades.length - 1].closed_at) : cursors.lastTradeAt,
        lastLogDigestHash: logHash || cursors.lastLogDigestHash,
      });

      return { addedLessons, backfilledEmbeddings };
    } catch (err) {
      writeLog('system', 'WARN', 'Continuous memory sync warning', { error: (err as Error).message });
      return { addedLessons, backfilledEmbeddings, skippedReason: (err as Error).message };
    } finally {
      this.isSyncing = false;
    }
  }
}

export const memoryAgent = new MemoryAgent();
