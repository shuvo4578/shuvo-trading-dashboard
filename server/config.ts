import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import type { EnvStatus } from '../shared/types.ts';

export interface OpenAIEndpointConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface CapitalCredentials {
  apiKey: string;
  identifier: string;
  password: string;
}

export function loadEnvFromDisk(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: true });
  } else {
    dotenv.config();
  }
}

loadEnvFromDisk();

export function getEnvConfig() {
  const assistant: OpenAIEndpointConfig = {
    baseUrl: (process.env.ASSISTANT_API_BASE_URL || '').trim().replace(/\/+$/, ''),
    apiKey: (process.env.ASSISTANT_API_KEY || '').trim(),
    model: (process.env.ASSISTANT_MODEL || '').trim(),
  };

  const workers: OpenAIEndpointConfig = {
    baseUrl: (process.env.WORKERS_API_BASE_URL || '').trim().replace(/\/+$/, ''),
    apiKey: (process.env.WORKERS_API_KEY || '').trim(),
    model: (process.env.WORKERS_MODEL || '').trim(),
  };

  const memory: OpenAIEndpointConfig = {
    baseUrl: (process.env.MEMORY_API_BASE_URL || '').trim().replace(/\/+$/, ''),
    apiKey: (process.env.MEMORY_API_KEY || '').trim(),
    model: (process.env.MEMORY_MODEL || '').trim(),
  };

  const embedding: OpenAIEndpointConfig = {
    baseUrl: (process.env.EMBEDDING_API_BASE_URL || '').trim().replace(/\/+$/, ''),
    apiKey: (process.env.EMBEDDING_API_KEY || '').trim(),
    model: (process.env.EMBEDDING_MODEL || '').trim(),
  };

  const capitalDemo: CapitalCredentials = {
    apiKey: (process.env.CAPITAL_DEMO_API_KEY || '').trim(),
    identifier: (process.env.CAPITAL_DEMO_IDENTIFIER || '').trim(),
    password: (process.env.CAPITAL_DEMO_PASSWORD || '').trim(),
  };

  const capitalLive: CapitalCredentials = {
    apiKey: (process.env.CAPITAL_LIVE_API_KEY || '').trim(),
    identifier: (process.env.CAPITAL_LIVE_IDENTIFIER || '').trim(),
    password: (process.env.CAPITAL_LIVE_PASSWORD || '').trim(),
  };

  return {
    port: Number(process.env.PORT || 3000),
    capitalMode: (process.env.CAPITAL_MODE === 'live' ? 'live' : 'demo') as 'demo' | 'live',
    assistant,
    workers,
    memory,
    embedding,
    capitalDemo,
    capitalLive,
    allowTermuxShell: process.env.ALLOW_TERMUX_SHELL === 'true',
    isTermuxEnv: Boolean(process.env.TERMUX_VERSION || fs.existsSync('/data/data/com.termux')),
  };
}

export function getPublicEnvStatus(): EnvStatus {
  const cfg = getEnvConfig();
  return {
    assistant: {
      configured: Boolean(cfg.assistant.baseUrl && cfg.assistant.apiKey && cfg.assistant.model),
      baseUrlSet: Boolean(cfg.assistant.baseUrl),
      apiKeySet: Boolean(cfg.assistant.apiKey),
      model: cfg.assistant.model || 'Not set in .env',
    },
    workers: {
      configured: Boolean(cfg.workers.baseUrl && cfg.workers.apiKey && cfg.workers.model),
      baseUrlSet: Boolean(cfg.workers.baseUrl),
      apiKeySet: Boolean(cfg.workers.apiKey),
      model: cfg.workers.model || 'Not set in .env',
    },
    memory: {
      configured: Boolean(cfg.memory.baseUrl && cfg.memory.apiKey && cfg.memory.model),
      baseUrlSet: Boolean(cfg.memory.baseUrl),
      apiKeySet: Boolean(cfg.memory.apiKey),
      model: cfg.memory.model || 'Not set in .env',
    },
    embedding: {
      configured: Boolean(cfg.embedding.baseUrl && cfg.embedding.apiKey && cfg.embedding.model),
      baseUrlSet: Boolean(cfg.embedding.baseUrl),
      apiKeySet: Boolean(cfg.embedding.apiKey),
      model: cfg.embedding.model || 'Not set in .env',
    },
    capitalDemoConfigured: Boolean(
      cfg.capitalDemo.apiKey && cfg.capitalDemo.identifier && cfg.capitalDemo.password
    ),
    capitalLiveConfigured: Boolean(
      cfg.capitalLive.apiKey && cfg.capitalLive.identifier && cfg.capitalLive.password
    ),
    allowTermuxShell: cfg.allowTermuxShell,
    isTermuxEnv: cfg.isTermuxEnv,
  };
}
