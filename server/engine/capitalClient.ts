import crypto from 'node:crypto';
import WebSocket from 'ws';
import {
  ASSETS_24,
  type AssetPair,
  type Candle,
  type CapitalMode,
  type LiveTick,
  type TimeframeLabel,
} from '../../shared/types.ts';
import { getEnvConfig } from '../config.ts';
import { writeLog } from '../logger.ts';

const DEMO_BASE_URL = 'https://demo-api-capital.backend-capital.com';
const LIVE_BASE_URL = 'https://api-capital.backend-capital.com';
const WS_STREAM_URL = 'wss://api-streaming-capital.backend-capital.com/connect';

const PAIR_BASE_PRICES: Record<AssetPair, { price: number; step: number; spread: number; decimals: number }> = {
  AUDCAD: { price: 0.9045, step: 0.0007, spread: 0.0002, decimals: 5 },
  AUDJPY: { price: 98.42, step: 0.12, spread: 0.025, decimals: 3 },
  AUDUSD: { price: 0.6542, step: 0.0006, spread: 0.00015, decimals: 5 },
  BTCUSD: { price: 94250, step: 280, spread: 25, decimals: 2 },
  ETHUSD: { price: 3420, step: 18, spread: 1.8, decimals: 2 },
  EURAUD: { price: 1.6520, step: 0.0011, spread: 0.0003, decimals: 5 },
  EURCAD: { price: 1.4945, step: 0.0009, spread: 0.00025, decimals: 5 },
  EURCHF: { price: 0.9425, step: 0.0006, spread: 0.0002, decimals: 5 },
  EURGBP: { price: 0.8415, step: 0.0005, spread: 0.00015, decimals: 5 },
  EURJPY: { price: 162.85, step: 0.18, spread: 0.025, decimals: 3 },
  EURNZD: { price: 1.8120, step: 0.0014, spread: 0.00035, decimals: 5 },
  EURUSD: { price: 1.0812, step: 0.0007, spread: 0.00012, decimals: 5 },
  GBPAUD: { price: 1.9635, step: 0.0013, spread: 0.00035, decimals: 5 },
  GBPCAD: { price: 1.7755, step: 0.0011, spread: 0.0003, decimals: 5 },
  GBPCHF: { price: 1.1205, step: 0.0008, spread: 0.00025, decimals: 5 },
  GBPJPY: { price: 193.55, step: 0.22, spread: 0.03, decimals: 3 },
  GBPNZD: { price: 2.1540, step: 0.0016, spread: 0.0004, decimals: 5 },
  GBPUSD: { price: 1.2845, step: 0.0008, spread: 0.00016, decimals: 5 },
  NZDUSD: { price: 0.5965, step: 0.0006, spread: 0.00018, decimals: 5 },
  USDCAD: { price: 1.3820, step: 0.0008, spread: 0.00018, decimals: 5 },
  USDCHF: { price: 0.8715, step: 0.0006, spread: 0.00018, decimals: 5 },
  USDJPY: { price: 150.62, step: 0.16, spread: 0.02, decimals: 3 },
  XAGUSD: { price: 31.45, step: 0.14, spread: 0.03, decimals: 3 },
  XAUUSD: { price: 2668.5, step: 3.4, spread: 0.35, decimals: 2 },
};

const TF_SECONDS: Record<TimeframeLabel, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

export const TF_TO_CAPITAL_RES: Record<TimeframeLabel, string> = {
  '1m': 'MINUTE',
  '5m': 'MINUTE_5',
  '15m': 'MINUTE_15',
  '1h': 'HOUR',
  '4h': 'HOUR_4',
  '1d': 'DAY',
};

const PAIR_TO_CAPITAL_EPIC: Partial<Record<string, string>> = {
  XAUUSD: 'GOLD',
  XAGUSD: 'SILVER',
};

const CAPITAL_EPIC_TO_PAIR: Record<string, AssetPair> = {
  GOLD: 'XAUUSD',
  SILVER: 'XAGUSD',
};

export function toCapitalEpic(pairOrEpic: string): string {
  return PAIR_TO_CAPITAL_EPIC[pairOrEpic] || pairOrEpic;
}

export function fromCapitalEpic(epic: string): AssetPair {
  return CAPITAL_EPIC_TO_PAIR[epic] || (epic as AssetPair);
}

export function formatCapitalUtc(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().slice(0, 19);
}

export function parseCapitalUtcSec(snapshotTimeUTC: string): number {
  const normalized = /Z$|[+-]\d{2}:\d{2}$/.test(snapshotTimeUTC)
    ? snapshotTimeUTC
    : `${snapshotTimeUTC}Z`;
  return Math.floor(new Date(normalized).getTime() / 1000);
}

export interface ResolvedMarketRules {
  epic: string;
  pair: AssetPair;
  minDealSize: number;
  minSizeIncrement: number;
  minStepDistance: number;
  minStopOrProfitDistance: number;
  minStopOrProfitUnit: 'PERCENTAGE' | 'POINTS';
  lotSize: number;
  currency: string;
  marginFactor: number;
  decimals: number;
}

export function roundPriceToMarketRules(price: number, decimals: number, minStepDistance = 0): number {
  if (!Number.isFinite(price)) return price;
  if (minStepDistance > 0 && Number.isFinite(minStepDistance)) {
    const snapped = Math.round(price / minStepDistance) * minStepDistance;
    return Number(snapped.toFixed(decimals));
  }
  return Number(price.toFixed(decimals));
}

export function getMinStopDistancePoints(referencePrice: number, rules: ResolvedMarketRules): number {
  if (rules.minStopOrProfitDistance <= 0) {
    return rules.minStepDistance > 0 ? rules.minStepDistance : Number((10 ** -rules.decimals).toFixed(rules.decimals));
  }
  if (rules.minStopOrProfitUnit === 'PERCENTAGE') {
    return Math.max(
      rules.minStepDistance || 0,
      referencePrice * (rules.minStopOrProfitDistance / 100)
    );
  }
  return Math.max(rules.minStepDistance || 0, rules.minStopOrProfitDistance);
}

interface SessionTokens {
  cst: string;
  securityToken: string;
  lastActivityAt: number;
  mode: CapitalMode;
}

export class CapitalClient {
  public async diagnoseDemoApi(): Promise<Array<{ name: string; status: 'PASS' | 'SKIP' | 'FAIL'; detail: string }>> {
    if (!this.isBrokerConfigured('demo')) {
      return [{ name: 'demo-credentials', status: 'FAIL', detail: 'Demo broker credentials are not configured.' }];
    }
    const checks: Array<{ name: string; status: 'PASS' | 'SKIP' | 'FAIL'; detail: string }> = [];
    const check = async (name: string, action: () => Promise<unknown>): Promise<unknown> => {
      try {
        const result = await action();
        checks.push({ name, status: 'PASS', detail: 'Request succeeded.' });
        return result;
      } catch (error) {
        const message = (error as Error).message.replace(/(CST|X-SECURITY-TOKEN|X-CAP-API-KEY)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
        checks.push({ name, status: 'FAIL', detail: message });
        return null;
      }
    };

    await check('server-time', () => this.getServerTime('demo'));
    await check('encryption-key', () => this.getEncryptionKey('demo'));
    await check('authenticated-ping', () => this.ping('demo'));
    await check('session', () => this.getSession('demo'));
    const accounts = await check('accounts', () => this.getAccounts('demo')) as { accounts?: Array<{ accountId: string }> } | null;
    await check('account-preferences-read', () => this.getAccountPreferences('demo'));
    await check('activity-history', () => this.getActivityHistory('demo'));
    await check('transaction-history', () => this.getTransactionHistory('demo'));
    const navigation = await check('market-navigation', () => this.getMarketNavigation('demo')) as { nodes?: Array<{ id?: string }> } | null;
    const nodeId = navigation?.nodes?.find((node) => node.id)?.id;
    if (nodeId) await check('market-navigation-node', () => this.getMarketNavigationNode('demo', nodeId));
    else checks.push({ name: 'market-navigation-node', status: 'SKIP', detail: 'Broker returned no navigation node id.' });
    await check('market-search', () => this.searchMarkets('demo', 'GOLD'));
    await check('markets-by-epic', () => this.getMarketsByEpics('demo', ['XAUUSD']));
    await check('all-markets', () => this.getAllMarkets('demo'));
    await check('market-details', () => this.getMarketDetails('demo', 'XAUUSD'));
    await check('prices-default', () => this.getPricesRaw('demo', 'XAUUSD', undefined, 5));
    await check('prices-hour', () => this.getPricesRaw('demo', 'XAUUSD', 'HOUR', 5));
    await check('sentiment-single', () => this.getClientSentiment('demo', 'XAUUSD'));
    await check('sentiment-multiple', () => this.getAllClientSentiments('demo', ['XAUUSD']));
    await check('watchlists-read', () => this.getWatchlists('demo'));
    await check('positions-read', () => this.getPositions('demo'));
    await check('working-orders-read', () => this.getWorkingOrders('demo'));
    const candles = await check('candles', () => this.getCandles('demo', 'XAUUSD', '5m', 5)) as { source?: string; candles?: unknown[] } | null;
    if (candles?.source !== 'capital_api' || !candles.candles?.length) {
      const item = checks.find((entry) => entry.name === 'candles');
      if (item) {
        item.status = 'FAIL';
        item.detail = 'Broker returned no real candle data.';
      }
    }
    const account = accounts?.accounts?.[0];
    if (!account) checks.push({ name: 'account-preferences-write', status: 'SKIP', detail: 'No account available.' });
    else {
      const prefs = await check('account-preferences-readback', () => this.getAccountPreferences('demo')) as {
        hedgingMode?: boolean;
        leverages?: Record<string, { current: number }>;
      } | null;
      if (prefs?.leverages) {
        const payload = {
          hedgingMode: prefs.hedgingMode,
          leverages: Object.fromEntries(Object.entries(prefs.leverages).map(([key, value]) => [key, value.current])),
        };
        await check('account-preferences-write-same-values', () => this.updateAccountPreferences('demo', payload));
      } else checks.push({ name: 'account-preferences-write-same-values', status: 'SKIP', detail: 'Could not snapshot existing preferences.' });
    }
    const summary = await check('account-summary', () => this.getAccountSummary('demo')) as { brokerConnected?: boolean } | null;
    if (!summary?.brokerConnected) {
      const item = checks.find((entry) => entry.name === 'account-summary');
      if (item) {
        item.status = 'FAIL';
        item.detail = 'Broker account summary is unavailable.';
      }
    }
    if ((accounts?.accounts?.length || 0) < 2) checks.push({ name: 'account-switch', status: 'SKIP', detail: 'Only one Demo account is available; switching would risk the current account.' });
    return checks;
  }

  private sessions = new Map<CapitalMode, SessionTokens>();
  private sessionPromises = new Map<CapitalMode, Promise<void>>();
  private ws: WebSocket | null = null;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private restKeepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsManualStop = false;
  private activeStreamArgs: { mode: CapitalMode; epics: string[]; resolutions: string[] } | null = null;
  private rateQueue: Promise<void> = Promise.resolve();
  private requestTimestamps: number[] = [];
  private lastSessionAttemptAt = 0;
  private liveTicks = new Map<AssetPair, LiveTick>();
  private tickListeners = new Set<(tick: LiveTick) => void>();
  private marketRulesCache = new Map<string, { rules: ResolvedMarketRules; fetchedAt: number }>();

  constructor() {}

  public isBrokerConfigured(mode: CapitalMode): boolean {
    const cfg = getEnvConfig();
    const creds = mode === 'live' ? cfg.capitalLive : cfg.capitalDemo;
    return Boolean(creds.apiKey && creds.identifier && creds.password);
  }

  private getBaseUrl(mode: CapitalMode): string {
    return mode === 'live' ? LIVE_BASE_URL : DEMO_BASE_URL;
  }

  private getCredentials(mode: CapitalMode) {
    const cfg = getEnvConfig();
    return mode === 'live' ? cfg.capitalLive : cfg.capitalDemo;
  }

  /**
   * Serialized FIFO rate-limit queue: Capital.com limits general requests to 10 req/sec
   * and POST /session to 1 req/sec. Keeping general traffic <= 8 req/rolling 1.05s prevents 429 bursts.
   */
  public async throttle(isSessionCreate = false): Promise<void> {
    const slot = this.rateQueue.then(async () => {
      const now = Date.now();
      if (isSessionCreate) {
        const waitMs = Math.max(0, 1100 - (now - this.lastSessionAttemptAt));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        this.lastSessionAttemptAt = Date.now();
        return;
      }

      const windowCutoff = Date.now() - 1050;
      this.requestTimestamps = this.requestTimestamps.filter((t) => t > windowCutoff);
      if (this.requestTimestamps.length >= 8) {
        const oldest = this.requestTimestamps[0];
        const waitMs = Math.max(25, oldest + 1060 - Date.now());
        await new Promise((r) => setTimeout(r, waitMs));
        const afterCutoff = Date.now() - 1050;
        this.requestTimestamps = this.requestTimestamps.filter((t) => t > afterCutoff);
      }
      this.requestTimestamps.push(Date.now());
    });
    this.rateQueue = slot.catch(() => {});
    return slot;
  }

  private async request<T = unknown>(
    mode: CapitalMode,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    endpoint: string,
    body?: unknown,
    requireAuth = true,
    retryCount = 0
  ): Promise<T> {
    const creds = this.getCredentials(mode);
    if (!creds.apiKey || !creds.identifier || !creds.password) {
      throw new Error(`Capital.com ${mode} credentials are not configured in .env`);
    }

    if (requireAuth) {
      await this.ensureSession(mode);
    }

    await this.throttle(endpoint === '/api/v1/session' && method === 'POST');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-CAP-API-KEY': creds.apiKey,
    };

    const activeSession = this.sessions.get(mode);
    if (requireAuth && activeSession) {
      headers.CST = activeSession.cst;
      headers['X-SECURITY-TOKEN'] = activeSession.securityToken;
    }

    const res = await fetch(`${this.getBaseUrl(mode)}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 429 && retryCount < 3) {
      const backoff = Math.pow(2, retryCount) * 800;
      writeLog('system', 'WARN', `Capital.com HTTP 429 rate limit on ${endpoint}; backing off ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
      return this.request<T>(mode, method, endpoint, body, requireAuth, retryCount + 1);
    }

    if (res.status === 401 && requireAuth && retryCount < 1) {
      this.sessions.delete(mode);
      await this.createSession(mode);
      return this.request<T>(mode, method, endpoint, body, requireAuth, retryCount + 1);
    }

    if (endpoint === '/api/v1/session' && method === 'POST' && res.ok) {
      const cst = res.headers.get('CST') || '';
      const securityToken = res.headers.get('X-SECURITY-TOKEN') || '';
      if (!cst || !securityToken) {
        throw new Error('Capital.com session response missing CST or X-SECURITY-TOKEN headers');
      }
      this.sessions.set(mode, { cst, securityToken, lastActivityAt: Date.now(), mode });
    } else if (activeSession) {
      activeSession.lastActivityAt = Date.now();
    }

    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      writeLog('system', 'ERROR', `Capital.com ${method} ${endpoint} failed (${res.status})`, parsed);
      throw new Error(`Capital.com API error ${res.status}: ${JSON.stringify(parsed)}`);
    }

    return parsed as T;
  }

  private async ensureSession(mode: CapitalMode): Promise<void> {
    const nineMinMs = 9 * 60 * 1000;
    const existing = this.sessions.get(mode);
    if (existing && Date.now() - existing.lastActivityAt < nineMinMs) {
      return;
    }
    const inflight = this.sessionPromises.get(mode);
    if (inflight) {
      await inflight;
      return;
    }
    const promise = this.createSession(mode)
      .then(() => undefined)
      .finally(() => {
        this.sessionPromises.delete(mode);
      });
    this.sessionPromises.set(mode, promise);
    await promise;
  }

  // ===== 1–11: Session, Authentication & Accounts =====
  public getServerTime(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/time', undefined, false);
  }
  public ping(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/ping');
  }
  public getEncryptionKey(mode: CapitalMode) {
    return this.request<{ encryptionKey: string; timeStamp: number }>(
      mode,
      'GET',
      '/api/v1/session/encryptionKey',
      undefined,
      false
    );
  }
  public async createSession(mode: CapitalMode, useEncryption = false) {
    const creds = this.getCredentials(mode);
    let passwordPayload = creds.password;
    let encryptedPassword = false;

    if (useEncryption) {
      const enc = await this.getEncryptionKey(mode);
      const raw = Buffer.from(`${creds.password}|${enc.timeStamp}`, 'utf8').toString('base64');
      const pem = `-----BEGIN PUBLIC KEY-----\n${enc.encryptionKey}\n-----END PUBLIC KEY-----`;
      passwordPayload = crypto.publicEncrypt(
        { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(raw, 'utf8')
      ).toString('base64');
      encryptedPassword = true;
    }

    const result = await this.request(
      mode,
      'POST',
      '/api/v1/session',
      {
        identifier: creds.identifier,
        password: passwordPayload,
        encryptedPassword,
      },
      false
    );
    this.startRestKeepAlive(mode);
    return result;
  }
  public getSession(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/session');
  }
  public switchAccount(mode: CapitalMode, accountId: string) {
    return this.request(mode, 'PUT', '/api/v1/session', { accountId });
  }
  public async logoutSession(mode: CapitalMode) {
    const res = await this.request(mode, 'DELETE', '/api/v1/session');
    this.sessions.delete(mode);
    if (this.activeStreamArgs?.mode === mode) {
      this.stopStreaming();
    }
    return res;
  }
  public getAccounts(mode: CapitalMode) {
    return this.request<{ accounts: Array<{ accountId: string; accountName: string; balance: { balance: number; deposit: number; profitLoss: number; available: number }; currency: string }> }>(
      mode,
      'GET',
      '/api/v1/accounts'
    );
  }
  public getAccountPreferences(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/accounts/preferences');
  }
  public updateAccountPreferences(mode: CapitalMode, preferences: Record<string, unknown>) {
    return this.request(mode, 'PUT', '/api/v1/accounts/preferences', preferences);
  }
  public topUpDemoAccount(amount: number) {
    return this.request('demo', 'POST', '/api/v1/accounts/topUp', { amount });
  }

  // ===== 12–13: History & Transactions =====
  public getActivityHistory(mode: CapitalMode, params = '') {
    return this.request(mode, 'GET', `/api/v1/history/activity${params}`);
  }
  public getTransactionHistory(mode: CapitalMode, params = '') {
    return this.request(mode, 'GET', `/api/v1/history/transactions${params}`);
  }

  // ===== 14–23: Market Data & Prices =====
  public getMarketNavigation(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/marketnavigation');
  }
  public getMarketNavigationNode(mode: CapitalMode, nodeId: string) {
    return this.request(mode, 'GET', `/api/v1/marketnavigation/${encodeURIComponent(nodeId)}`);
  }
  public searchMarkets(mode: CapitalMode, searchTerm: string) {
    return this.request(mode, 'GET', `/api/v1/markets?searchTerm=${encodeURIComponent(searchTerm)}`);
  }
  public getMarketsByEpics(mode: CapitalMode, epics: string[]) {
    const mapped = epics.map((e) => encodeURIComponent(toCapitalEpic(e))).join(',');
    return this.request(mode, 'GET', `/api/v1/markets?epics=${mapped}`);
  }
  public getAllMarkets(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/markets');
  }
  public getMarketDetails(mode: CapitalMode, epic: string) {
    return this.request<{
      instrument: {
        epic: string;
        name: string;
        lotSize?: number;
        marginFactor?: number;
        currency?: string;
        minDealSize?: number;
      };
      dealingRules?: {
        minDealSize?: { value: number };
        minSizeIncrement?: { value: number };
        minStepDistance?: { unit?: string; value: number };
        minStopOrProfitDistance?: { unit?: string; value: number };
      };
      snapshot?: { bid: number; offer: number; decimalPlacesFactor?: number };
    }>(mode, 'GET', `/api/v1/markets/${encodeURIComponent(toCapitalEpic(epic))}`);
  }
  public getPricesRaw(mode: CapitalMode, epic: string, resolution?: string, max = 100, toUtc?: string) {
    const params = new URLSearchParams();
    if (resolution) params.set('resolution', resolution);
    params.set('max', String(max));
    if (toUtc) params.set('to', toUtc);
    const query = `?${params.toString()}`;
    return this.request<{
      prices: Array<{
        snapshotTimeUTC: string;
        openPrice: { bid: number; ask: number };
        highPrice: { bid: number; ask: number };
        lowPrice: { bid: number; ask: number };
        closePrice: { bid: number; ask: number };
        lastTradedVolume?: number;
      }>;
    }>(mode, 'GET', `/api/v1/prices/${encodeURIComponent(toCapitalEpic(epic))}${query}`);
  }
  public getAllClientSentiments(mode: CapitalMode, marketIds: string[] = [...ASSETS_24]) {
    const mapped = marketIds.map((m) => encodeURIComponent(toCapitalEpic(m))).join(',');
    return this.request<{
      clientSentiments: Array<{
        marketId: string;
        longPositionPercentage: number;
        shortPositionPercentage: number;
      }>;
    }>(mode, 'GET', `/api/v1/clientsentiment?marketIds=${mapped}`);
  }
  public getClientSentiment(mode: CapitalMode, marketId: string) {
    return this.request<{ marketId: string; longPositionPercentage: number; shortPositionPercentage: number }>(
      mode,
      'GET',
      `/api/v1/clientsentiment/${encodeURIComponent(toCapitalEpic(marketId))}`
    );
  }

  // ===== 24–29: Watchlists =====
  public getWatchlists(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/watchlists');
  }
  public createWatchlist(mode: CapitalMode, name: string, epics: string[]) {
    return this.request(mode, 'POST', '/api/v1/watchlists', {
      name,
      epics: epics.map(toCapitalEpic),
    });
  }
  public getWatchlist(mode: CapitalMode, watchlistId: string) {
    return this.request(mode, 'GET', `/api/v1/watchlists/${encodeURIComponent(watchlistId)}`);
  }
  public addEpicToWatchlist(mode: CapitalMode, watchlistId: string, epic: string) {
    return this.request(mode, 'PUT', `/api/v1/watchlists/${encodeURIComponent(watchlistId)}`, {
      epic: toCapitalEpic(epic),
    });
  }
  public removeEpicFromWatchlist(mode: CapitalMode, watchlistId: string, epic: string) {
    return this.request(
      mode,
      'DELETE',
      `/api/v1/watchlists/${encodeURIComponent(watchlistId)}/${encodeURIComponent(toCapitalEpic(epic))}`
    );
  }
  public deleteWatchlist(mode: CapitalMode, watchlistId: string) {
    return this.request(mode, 'DELETE', `/api/v1/watchlists/${encodeURIComponent(watchlistId)}`);
  }

  // ===== 30–35: Live Positions & Execution =====
  public getPositions(mode: CapitalMode) {
    return this.request<{ positions: Array<Record<string, unknown>> }>(mode, 'GET', '/api/v1/positions');
  }
  public createPosition(
    mode: CapitalMode,
    payload: {
      epic: string;
      direction: 'BUY' | 'SELL';
      size: number;
      stopLevel?: number;
      profitLevel?: number;
      guaranteedStop?: boolean;
    }
  ) {
    return this.request<{ dealReference: string }>(mode, 'POST', '/api/v1/positions', {
      ...payload,
      epic: toCapitalEpic(payload.epic),
    });
  }
  public getDealConfirmation(mode: CapitalMode, dealReference: string) {
    return this.request<{
      dealReference: string;
      dealId: string;
      dealStatus: string;
      status: string;
      reason?: string;
      level?: number;
      profit?: number;
      profitCurrency?: string;
      affectedDeals?: Array<{ dealId: string; status: string }>;
    }>(mode, 'GET', `/api/v1/confirms/${encodeURIComponent(dealReference)}`);
  }
  public getPositionById(mode: CapitalMode, dealId: string) {
    return this.request(mode, 'GET', `/api/v1/positions/${encodeURIComponent(dealId)}`);
  }
  public updatePosition(mode: CapitalMode, dealId: string, payload: { stopLevel?: number; profitLevel?: number }) {
    return this.request<{ dealReference: string }>(mode, 'PUT', `/api/v1/positions/${encodeURIComponent(dealId)}`, payload);
  }
  public closePosition(mode: CapitalMode, dealId: string) {
    return this.request<{ dealReference: string }>(mode, 'DELETE', `/api/v1/positions/${encodeURIComponent(dealId)}`);
  }

  // ===== 36–40: Working Orders =====
  public getWorkingOrders(mode: CapitalMode) {
    return this.request(mode, 'GET', '/api/v1/workingorders');
  }
  public createWorkingOrder(mode: CapitalMode, payload: Record<string, unknown>) {
    return this.request<{ dealReference: string }>(mode, 'POST', '/api/v1/workingorders', {
      ...payload,
      epic: payload.epic ? toCapitalEpic(String(payload.epic)) : payload.epic,
    });
  }
  public getWorkingOrderConfirmation(mode: CapitalMode, dealReference: string) {
    return this.getDealConfirmation(mode, dealReference);
  }
  public updateWorkingOrder(mode: CapitalMode, dealId: string, payload: Record<string, unknown>) {
    return this.request(mode, 'PUT', `/api/v1/workingorders/${encodeURIComponent(dealId)}`, payload);
  }
  public deleteWorkingOrder(mode: CapitalMode, dealId: string) {
    return this.request(mode, 'DELETE', `/api/v1/workingorders/${encodeURIComponent(dealId)}`);
  }

  // ===== 41–45: WebSocket Streaming Engine =====
  public async startStreaming(mode: CapitalMode, epics: string[], resolutions: string[] = ['MINUTE_5', 'MINUTE_15']): Promise<void> {
    if (!this.isBrokerConfigured(mode)) return;
    await this.ensureSession(mode);
    if (!this.sessions.get(mode)) return;

    this.stopStreaming();
    this.wsManualStop = false;
    this.activeStreamArgs = { mode, epics: [...epics], resolutions: [...resolutions] };
    const ws = new WebSocket(WS_STREAM_URL);
    this.ws = ws;

    ws.on('open', () => {
      writeLog('system', 'INFO', `Capital.com WS connected for ${epics.length} epics`);
      this.wsSubscribeMarketData(epics);
      this.wsSubscribeOHLC(epics, resolutions);
      this.wsPingTimer = setInterval(() => this.wsPing(), 4 * 60 * 1000);
      this.wsPingTimer.unref();
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as {
          destination?: string;
          payload?: { epic?: string; bid?: number; ofr?: number; o?: number; h?: number; l?: number; c?: number; t?: number };
        };
        if (msg.destination === 'quote' && msg.payload?.epic && msg.payload.bid && msg.payload.ofr) {
          const pair = fromCapitalEpic(msg.payload.epic);
          const bid = msg.payload.bid;
          const ask = msg.payload.ofr;
          const tick: LiveTick = {
            pair,
            bid,
            ask,
            mid: Number(((bid + ask) / 2).toFixed(PAIR_BASE_PRICES[pair]?.decimals ?? 5)),
            spread: Number((ask - bid).toFixed(5)),
            timestamp: Math.floor(Date.now() / 1000),
          };
          this.liveTicks.set(pair, tick);
          this.tickListeners.forEach((cb) => cb(tick));
        } else if (msg.destination === 'ohlc.event' && msg.payload?.epic && typeof msg.payload.c === 'number') {
          const pair = fromCapitalEpic(msg.payload.epic);
          const existing = this.liveTicks.get(pair);
          const spread = existing?.spread ?? PAIR_BASE_PRICES[pair]?.spread ?? 0;
          const halfSpread = spread / 2;
          const tick: LiveTick = {
            pair,
            bid: Number((msg.payload.c - halfSpread).toFixed(PAIR_BASE_PRICES[pair]?.decimals ?? 5)),
            ask: Number((msg.payload.c + halfSpread).toFixed(PAIR_BASE_PRICES[pair]?.decimals ?? 5)),
            mid: msg.payload.c,
            spread,
            timestamp: msg.payload.t ? Math.floor(msg.payload.t / 1000) : Math.floor(Date.now() / 1000),
          };
          this.liveTicks.set(pair, tick);
          this.tickListeners.forEach((cb) => cb(tick));
        }
      } catch {
        // ignore non-json heartbeat frames
      }
    });

    ws.on('error', (err) => {
      writeLog('system', 'ERROR', 'Capital.com WS error', { message: err.message });
    });

    ws.on('close', () => {
      if (this.wsPingTimer) {
        clearInterval(this.wsPingTimer);
        this.wsPingTimer = null;
      }
      if (!this.wsManualStop && this.activeStreamArgs && this.isBrokerConfigured(this.activeStreamArgs.mode)) {
        if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
        const args = this.activeStreamArgs;
        this.wsReconnectTimer = setTimeout(() => {
          this.startStreaming(args.mode, args.epics, args.resolutions).catch(() => {
            // retry silently on next cycle if transient
          });
        }, 5000);
        this.wsReconnectTimer.unref();
      }
    });
  }

  private getActiveWsSession(): SessionTokens | undefined {
    if (!this.activeStreamArgs) return undefined;
    return this.sessions.get(this.activeStreamArgs.mode);
  }

  public wsPing(): void {
    const sess = this.getActiveWsSession();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !sess) return;
    this.ws.send(JSON.stringify({
      destination: 'ping',
      correlationId: `ping_${Date.now()}`,
      cst: sess.cst,
      securityToken: sess.securityToken,
    }));
  }

  public wsSubscribeMarketData(epics: string[]): void {
    const sess = this.getActiveWsSession();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !sess) return;
    this.ws.send(JSON.stringify({
      destination: 'marketData.subscribe',
      correlationId: `md_sub_${Date.now()}`,
      cst: sess.cst,
      securityToken: sess.securityToken,
      payload: { epics: epics.slice(0, 40).map(toCapitalEpic) },
    }));
  }

  public wsSubscribeOHLC(epics: string[], resolutions: string[]): void {
    const sess = this.getActiveWsSession();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !sess) return;
    this.ws.send(JSON.stringify({
      destination: 'OHLCMarketData.subscribe',
      correlationId: `ohlc_sub_${Date.now()}`,
      cst: sess.cst,
      securityToken: sess.securityToken,
      payload: { epics: epics.slice(0, 40).map(toCapitalEpic), resolutions },
    }));
  }

  public wsUnsubscribeOHLC(epics: string[], resolutions: string[]): void {
    const sess = this.getActiveWsSession();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !sess) return;
    this.ws.send(JSON.stringify({
      destination: 'OHLCMarketData.unsubscribe',
      correlationId: `ohlc_unsub_${Date.now()}`,
      cst: sess.cst,
      securityToken: sess.securityToken,
      payload: { epics: epics.slice(0, 40).map(toCapitalEpic), resolutions },
    }));
  }

  public wsUnsubscribeMarketData(epics: string[]): void {
    const sess = this.getActiveWsSession();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !sess) return;
    this.ws.send(JSON.stringify({
      destination: 'marketData.unsubscribe',
      correlationId: `md_unsub_${Date.now()}`,
      cst: sess.cst,
      securityToken: sess.securityToken,
      payload: { epics: epics.slice(0, 40).map(toCapitalEpic) },
    }));
  }

  public stopStreaming(): void {
    this.wsManualStop = true;
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private startRestKeepAlive(mode: CapitalMode): void {
    if (this.restKeepAliveTimer) clearInterval(this.restKeepAliveTimer);
    this.restKeepAliveTimer = setInterval(() => {
      this.ping(mode).catch(() => {
        this.sessions.delete(mode);
      });
    }, 4 * 60 * 1000);
    this.restKeepAliveTimer.unref();
  }

  // ===== Real Broker Data Helpers (No Fake/Synthetic Fallback) =====

  public onTick(cb: (tick: LiveTick) => void): () => void {
    this.tickListeners.add(cb);
    return () => this.tickListeners.delete(cb);
  }

  public getLiveTick(pair: AssetPair): LiveTick | null {
    return this.liveTicks.get(pair) || null;
  }

  public async fetchLiveTick(mode: CapitalMode, pair: AssetPair): Promise<LiveTick | null> {
    const cached = this.liveTicks.get(pair);
    if (cached && Date.now() / 1000 - cached.timestamp <= 30) {
      return cached;
    }
    if (!this.isBrokerConfigured(mode)) {
      return null;
    }
    await this.getResolvedMarketRules(mode, pair);
    return this.liveTicks.get(pair) || null;
  }

  public async getResolvedMarketRules(mode: CapitalMode, pair: AssetPair): Promise<ResolvedMarketRules> {
    const cacheKey = `${mode}:${pair}`;
    const cached = this.marketRulesCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
      return cached.rules;
    }

    const spec = PAIR_BASE_PRICES[pair];
    const fallback: ResolvedMarketRules = {
      epic: toCapitalEpic(pair),
      pair,
      minDealSize: pair === 'XAUUSD' ? 0.01 : pair === 'XAGUSD' ? 1 : pair === 'BTCUSD' ? 0.0001 : pair === 'ETHUSD' ? 0.001 : 100,
      minSizeIncrement: pair === 'XAUUSD' ? 0.01 : pair === 'XAGUSD' ? 0.1 : pair === 'BTCUSD' ? 0.0001 : pair === 'ETHUSD' ? 0.001 : 100,
      minStepDistance: Number((10 ** -spec.decimals).toFixed(spec.decimals)),
      minStopOrProfitDistance: 0.01,
      minStopOrProfitUnit: 'PERCENTAGE',
      lotSize: 1,
      currency: pair.endsWith('USD') ? 'USD' : pair.slice(3),
      marginFactor: 5,
      decimals: spec.decimals,
    };

    if (!this.isBrokerConfigured(mode)) {
      return fallback;
    }

    try {
      const details = await this.getMarketDetails(mode, pair);
      const minDealSize = details.dealingRules?.minDealSize?.value ?? details.instrument?.minDealSize ?? fallback.minDealSize;
      const minSizeIncrement = details.dealingRules?.minSizeIncrement?.value ?? minDealSize;
      const minStepDistance = details.dealingRules?.minStepDistance?.value ?? fallback.minStepDistance;
      const minStopOrProfitDistance = details.dealingRules?.minStopOrProfitDistance?.value ?? fallback.minStopOrProfitDistance;
      const minStopOrProfitUnit = details.dealingRules?.minStopOrProfitDistance?.unit === 'POINTS' ? 'POINTS' : 'PERCENTAGE';
      const decimals = details.snapshot?.decimalPlacesFactor ?? spec.decimals;
      const rules: ResolvedMarketRules = {
        epic: details.instrument?.epic || fallback.epic,
        pair,
        minDealSize,
        minSizeIncrement,
        minStepDistance,
        minStopOrProfitDistance,
        minStopOrProfitUnit,
        lotSize: details.instrument?.lotSize ?? 1,
        currency: details.instrument?.currency || fallback.currency,
        marginFactor: details.instrument?.marginFactor ?? 5,
        decimals,
      };
      this.marketRulesCache.set(cacheKey, { rules, fetchedAt: Date.now() });

      if (details.snapshot?.bid && details.snapshot?.offer) {
        const bid = details.snapshot.bid;
        const ask = details.snapshot.offer;
        const tick: LiveTick = {
          pair,
          bid,
          ask,
          mid: Number(((bid + ask) / 2).toFixed(decimals)),
          spread: Number((ask - bid).toFixed(5)),
          timestamp: Math.floor(Date.now() / 1000),
        };
        this.liveTicks.set(pair, tick);
      }
      return rules;
    } catch (err) {
      writeLog('system', 'WARN', `Failed to resolve Capital.com dealingRules for ${pair}; using spec fallback`, {
        error: (err as Error).message,
      });
      return fallback;
    }
  }

  public async getCandles(
    mode: CapitalMode,
    pair: AssetPair,
    tf: TimeframeLabel,
    count: number,
    beforeSec?: number
  ): Promise<{ candles: Candle[]; source: 'capital_api' | 'unavailable'; error?: string }> {
    if (!this.isBrokerConfigured(mode)) {
      return {
        candles: [],
        source: 'unavailable',
        error: `Capital.com ${mode} credentials are not configured in .env`,
      };
    }

    try {
      const toUtc = beforeSec ? formatCapitalUtc(beforeSec) : undefined;
      const res = await this.getPricesRaw(mode, pair, TF_TO_CAPITAL_RES[tf], count, toUtc);
      const prices = res.prices || [];
      const byTime = new Map<number, Candle>();
      for (const p of prices) {
        const time = parseCapitalUtcSec(p.snapshotTimeUTC);
        if (beforeSec && time >= beforeSec) continue;
        byTime.set(time, {
          time,
          open: (p.openPrice.bid + p.openPrice.ask) / 2,
          high: (p.highPrice.bid + p.highPrice.ask) / 2,
          low: (p.lowPrice.bid + p.lowPrice.ask) / 2,
          close: (p.closePrice.bid + p.closePrice.ask) / 2,
          volume: p.lastTradedVolume || 100,
        });
      }
      const candles = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

      if (!beforeSec && candles.length > 0 && prices.length > 0) {
        const lastRaw = prices[prices.length - 1];
        const bid = lastRaw.closePrice.bid;
        const ask = lastRaw.closePrice.ask;
        const existing = this.liveTicks.get(pair);
        const rawTs = parseCapitalUtcSec(lastRaw.snapshotTimeUTC);
        if (!existing || existing.timestamp <= rawTs) {
          this.liveTicks.set(pair, {
            pair,
            bid,
            ask,
            mid: Number(((bid + ask) / 2).toFixed(PAIR_BASE_PRICES[pair]?.decimals ?? 5)),
            spread: Number((ask - bid).toFixed(5)),
            timestamp: rawTs,
          });
        }
      }
      return { candles, source: 'capital_api' };
    } catch (err) {
      const msg = (err as Error).message;
      writeLog('system', 'ERROR', `Capital.com candle fetch failed for ${pair} ${tf}`, { error: msg });
      return {
        candles: [],
        source: 'unavailable',
        error: msg,
      };
    }
  }

  public async getAccountSummary(mode: CapitalMode): Promise<{
    balance: number;
    available: number;
    currency: string;
    brokerConnected: boolean;
    error?: string;
  }> {
    if (!this.isBrokerConfigured(mode)) {
      return {
        balance: 0,
        available: 0,
        currency: 'USD',
        brokerConnected: false,
        error: `Capital.com ${mode} credentials are not configured in .env`,
      };
    }

    try {
      const res = await this.getAccounts(mode);
      const acc = res.accounts?.[0];
      if (!acc) {
        return {
          balance: 0,
          available: 0,
          currency: 'USD',
          brokerConnected: false,
          error: 'No Capital.com account found.',
        };
      }
      return {
        balance: acc.balance.balance,
        available: acc.balance.available,
        currency: acc.currency || 'USD',
        brokerConnected: true,
      };
    } catch (err) {
      const msg = (err as Error).message;
      writeLog('system', 'WARN', 'Capital.com getAccounts failed', { error: msg });
      return {
        balance: 0,
        available: 0,
        currency: 'USD',
        brokerConnected: false,
        error: msg,
      };
    }
  }

  public getPairSpec(pair: AssetPair) {
    return PAIR_BASE_PRICES[pair];
  }
}

export const capitalClient = new CapitalClient();
