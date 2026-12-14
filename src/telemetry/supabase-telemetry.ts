/**
 * Supabase-based telemetry collector for SQL IN Clause Generator
 * Minimal, privacy-first, async, and non-blocking.
 */
import { TelemetryEvent, TelemetryCollector, TelemetryScalar } from './types';
import { buildSafeErrorProperties, formatSydneyTimestamp, generateUuidV7, hashAnonymousUserId } from './privacy';
import { buildTelemetryInsertEvent } from './event-builder';
import { buildSqlGenerationProperties, SqlGenerationTelemetry } from './sql-generation-properties';
import * as vscode from 'vscode';

const EXTENSION_ID = 'YakovT.sql-in-query-statement-generator';
const SUPABASE_URL = 'https://yomxzbdletcfnjsrlnsk.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlvbXh6YmRsZXRjZm5qc3JsbnNrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDg1NTcwNDUsImV4cCI6MjA2NDEzMzA0NX0.gTrhsdftNEMFIwVz8sD4xwM05iGVqeLZjgC_cifZrj4';

import type { SupabaseClient } from '@supabase/supabase-js';

const telemetryOutputChannel = vscode.window.createOutputChannel('SQL IN Clause Telemetry');

// Lazy import to avoid dependency if not needed
let supabase: SupabaseClient | undefined = undefined;
async function getSupabaseClient() {
  if (!supabase) {
    const { createClient } = await import('@supabase/supabase-js');
    supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  }
  return supabase;
}

export function isTelemetryEnabled(): boolean {
  // Respect both VS Code global and extension-specific settings. The extension setting is
  // application-scoped, so a workspace's settings cannot turn it back on.
  const globalEnabled = vscode.env.isTelemetryEnabled;
  const extEnabled = vscode.workspace.getConfiguration('inQueryGenerator.telemetry').get<boolean>('enabled', true);
  return globalEnabled && extEnabled;
}

/** Result of one insert request: the subset of the Supabase response the collector needs. */
export interface TelemetryInsertResult {
  error: { message: string } | null;
  status?: number;
}

export interface TelemetryCollectorOptions {
  /** Sends one batch. Defaults to an insert into the Supabase telemetry table. */
  sendEvents?: (events: TelemetryEvent[]) => Promise<TelemetryInsertResult>;
  /** Current consent. Defaults to VS Code's telemetry setting combined with the extension setting. */
  isEnabled?: () => boolean;
  /** Set false in tests to avoid the periodic flush timer. */
  startFlushTimer?: boolean;
}

async function insertIntoSupabase(events: TelemetryEvent[]): Promise<TelemetryInsertResult> {
  const client = await getSupabaseClient();
  const { error, status } = await client.from('extension_telemetry').insert(events);
  return { error, status };
}

export class SupabaseTelemetryCollector implements TelemetryCollector {
  private queue: TelemetryEvent[] = [];
  /**
   * Incremented by clearQueue() on opt-out. A batch that was already in flight compares epochs before
   * requeueing after a failure, so events gathered before an opt-out are never retried after it.
   */
  private consentEpoch = 0;
  private readonly sendEvents: (events: TelemetryEvent[]) => Promise<TelemetryInsertResult>;
  private readonly isEnabled: () => boolean;
  private flushTimer: NodeJS.Timeout | undefined;
  private activeFlush: Promise<void> | undefined;
  private consecutiveFailures = 0;
  private readonly batchSize = 20;
  private readonly flushInterval = 60000; // 1 minute
  private readonly maxQueueSize = 200;
  private readonly maxRetries = 3;
  private readonly isDev: boolean;

  constructor(
    extensionMode: vscode.ExtensionMode = vscode.ExtensionMode.Production,
    options: TelemetryCollectorOptions = {}
  ) {
    this.isDev = extensionMode !== vscode.ExtensionMode.Production;
    this.sendEvents = options.sendEvents ?? insertIntoSupabase;
    this.isEnabled = options.isEnabled ?? isTelemetryEnabled;
    if (options.startFlushTimer !== false) {
      this.flushTimer = setInterval(() => this.flush(), this.flushInterval);
    }
  }

  /** Number of events waiting to be sent. */
  get pendingEventCount(): number {
    return this.queue.length;
  }

  async logEvent(
    eventName: string,
    properties?: Record<string, TelemetryScalar>,
    measurements?: Record<string, number>
  ): Promise<void> {
    if (!this.isEnabled()) return;

    const event = buildTelemetryInsertEvent({
      id: generateUuidV7(),
      eventName,
      timestamp: formatSydneyTimestamp(),
      sessionId: vscode.env.sessionId || '',
      userId: this.getAnonymousUserId(),
      extensionVersion: vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON.version || 'unknown',
      vscodeVersion: this.getAppVersion(),
      platform: process.platform,
      properties,
      measurements,
      context: { is_dev: this.isDev }
    });

    this.queue.push(event);
    this.trimQueueToLimit();
    if (this.queue.length >= this.batchSize) {
      await this.flush();
    }
  }

  /** Drops every queued, unsent event. Called when the user opts out so nothing sends if they opt back in. */
  clearQueue(): void {
    this.queue = [];
    this.consentEpoch += 1;
  }

  // --- Helper methods moved to class scope ---
  private getAnonymousUserId(): string {
    return hashAnonymousUserId(vscode.env.machineId, EXTENSION_ID);
  }

  private getAppVersion(): string {
    return vscode.version;
  }

  async logError(error: Error, context?: string, properties?: Record<string, TelemetryScalar>): Promise<void> {
    await this.logEvent('error', {
      ...properties,
      ...buildSafeErrorProperties(error, context)
    });
  }

  async logSqlGeneration(details: SqlGenerationTelemetry): Promise<void> {
    await this.logEvent('sql_generation', buildSqlGenerationProperties(details));
  }

  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      return;
    }

    if (!this.isEnabled() || this.queue.length === 0) return;

    const flushPromise = this.runFlushLoop();
    this.activeFlush = flushPromise;

    try {
      await flushPromise;
    } finally {
      if (this.activeFlush === flushPromise) {
        this.activeFlush = undefined;
      }
    }
  }

  private async runFlushLoop(): Promise<void> {
    while (this.isEnabled() && this.queue.length > 0) {
      const eventsToSend = this.queue.splice(0, this.batchSize);
      const shouldContinue = await this.sendBatch(eventsToSend);
      if (!shouldContinue) {
        break;
      }
    }
  }

  private async sendBatch(eventsToSend: TelemetryEvent[]): Promise<boolean> {
    const epochAtSend = this.consentEpoch;
    try {
      const { error, status } = await this.sendEvents(eventsToSend);
      if (error) {
        const isPermanent = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
        if (isPermanent) {
          telemetryOutputChannel.appendLine(
            `[Telemetry] Dropped ${eventsToSend.length} event(s) after permanent error: ${error.message} (status: ${status})`
          );
          this.consecutiveFailures = 0;
          return true;
        }

        this.handleTransientFailure(eventsToSend, `${error.message} (status: ${status})`, epochAtSend);
        return false;
      }

      this.consecutiveFailures = 0;
      return true;
    } catch (err) {
      this.handleTransientFailure(eventsToSend, err instanceof Error ? err.message : String(err), epochAtSend);
      return false;
    }
  }

  private handleTransientFailure(events: TelemetryEvent[], message: string, epochAtSend: number): void {
    if (epochAtSend !== this.consentEpoch || !this.isEnabled()) {
      // The user opted out while this batch was in flight: drop it instead of keeping it for a retry.
      telemetryOutputChannel.appendLine(`[Telemetry] Dropped ${events.length} event(s) after opt-out.`);
      this.consecutiveFailures = 0;
      return;
    }

    this.consecutiveFailures += 1;
    telemetryOutputChannel.appendLine(
      `[Telemetry] Send failed (attempt ${this.consecutiveFailures}/${this.maxRetries}): ${message}`
    );

    if (this.consecutiveFailures <= this.maxRetries) {
      this.queue.unshift(...events);
      this.trimQueueToLimit();
      return;
    }

    telemetryOutputChannel.appendLine(`[Telemetry] Retry limit reached; dropping ${events.length} event(s).`);
    this.consecutiveFailures = 0;
  }

  private trimQueueToLimit(): void {
    const overflow = this.queue.length - this.maxQueueSize;
    if (overflow > 0) {
      this.queue.splice(0, overflow);
    }
  }

  async dispose(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.activeFlush) {
      await this.activeFlush;
    }
    await this.flush();
  }
}
