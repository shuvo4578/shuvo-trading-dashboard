import fs from 'fs';
import path from 'path';

export type LogName = 'entry_worker' | 'manager_worker' | 'system';

const DEFAULT_LOG_DIR = process.env.NODE_TEST_CONTEXT
  ? path.resolve(process.cwd(), '.test-runtime', 'logs')
  : path.resolve(process.cwd(), 'logs');
const LOG_DIR = path.resolve(process.env.TRADER_LOG_DIR || DEFAULT_LOG_DIR);
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function getLogFilePath(name: LogName): string {
  return path.join(LOG_DIR, `${name}.log`);
}

export function writeLog(name: LogName, level: 'INFO' | 'WARN' | 'ERROR' | 'DECISION', message: string, meta?: unknown): void {
  const ts = new Date().toISOString();
  const metaStr = meta !== undefined ? ` | ${JSON.stringify(meta)}` : '';
  const line = `[${ts}] [${level}] ${message}${metaStr}\n`;
  try {
    fs.appendFileSync(getLogFilePath(name), line, 'utf8');
  } catch (err) {
    console.error(`Failed to write ${name}.log:`, err);
  }
}

export function readLogTail(name: LogName, lines = 80): string[] {
  const filePath = getLogFilePath(name);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const allLines = content.split(/\r?\n/).filter(Boolean);
  return allLines.slice(-Math.max(1, Math.min(lines, 500)));
}

export function searchLogs(name: LogName, query: string, limit = 50): string[] {
  const filePath = getLogFilePath(name);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const q = query.toLowerCase();
  const allLines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  return allLines.filter((l) => l.toLowerCase().includes(q)).slice(-limit);
}
