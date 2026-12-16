#!/usr/bin/env node
// =============================================================================
// Staging verification through the real Supabase Data API.
//
// Run against a STAGING project that has the replica table plus migrations 1
// and 2 applied. Never production: the production project ref is refused.
//
//   STAGING_URL=https://<ref>.supabase.co STAGING_ANON_KEY=<anon or publishable key> \
//     node supabase/tests/staging_api_check.mjs
//
//   node supabase/tests/staging_api_check.mjs --build-only   (bundle check, no network)
//
// Checks
//   1. The real v0.15.0 telemetry collector, taken from git tag v0.15.0 and run
//      with a stub vscode module, sends a legacy batch (including an error with
//      message and stack) and stays quiet: no output-panel show() calls, no
//      requeued events, over several flush cycles.
//   2. A 0.16.5-shaped mixed batch of 20 is accepted.
//   3. anon cannot supply created_at (even null) or request returned rows.
//   4. An unknown event is rejected (validation is active).
// Stored-row checks need read access: run staging_verify.sql in the staging
// SQL editor with the run ID this script prints.
// =============================================================================
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

const PRODUCTION_REF = 'yomxzbdletcfnjsrlnsk';
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const buildOnly = process.argv.includes('--build-only');

const url = process.env.STAGING_URL ?? 'https://staging.invalid';
const key = process.env.STAGING_ANON_KEY ?? 'build-only';
if (!buildOnly) {
  if (!process.env.STAGING_URL || !process.env.STAGING_ANON_KEY) {
    console.error('Set STAGING_URL and STAGING_ANON_KEY.');
    process.exit(2);
  }
  if (url.includes(PRODUCTION_REF)) {
    console.error('Refusing to run against the production project.');
    process.exit(2);
  }
}

const runId = `staging${Date.now()}`;           // session_id for every row of this run
const results = [];
const record = (name, passed, detail = '') => {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

// -----------------------------------------------------------------------------
// 1. Build the real v0.15.0 collector against a stub vscode module.
// -----------------------------------------------------------------------------
async function buildLegacyCollector() {
  const work = mkdtempSync(path.join(tmpdir(), 'legacy-collector-'));
  const show = (file) => execFileSync('git', ['show', `v0.15.0:${file}`], { cwd: repoRoot, encoding: 'utf8' });

  let collector = show('src/telemetry/supabase-telemetry.ts');
  const urlLine = /const SUPABASE_URL = '[^']*';/;
  const keyLine = /const SUPABASE_ANON_KEY = '[^']*';/;
  if (!urlLine.test(collector) || !keyLine.test(collector)) {
    throw new Error('v0.15.0 collector no longer has the expected URL and key constants.');
  }
  collector = collector
    .replace(urlLine, `const SUPABASE_URL = ${JSON.stringify(url)};`)
    .replace(keyLine, `const SUPABASE_ANON_KEY = ${JSON.stringify(key)};`);

  writeFileSync(path.join(work, 'supabase-telemetry.ts'), collector);
  writeFileSync(path.join(work, 'types.ts'), show('src/telemetry/types.ts'));
  writeFileSync(path.join(work, 'vscode-stub.cjs'), `
    const state = globalThis.__legacyVscodeState = { shows: 0, lines: [] };
    module.exports = {
      env: { isTelemetryEnabled: true, sessionId: ${JSON.stringify(runId)}, machineId: 'staging-machine-id', appName: 'Visual Studio Code' },
      version: '1.97.2',
      workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
      extensions: { getExtension: () => ({ packageJSON: { version: '0.15.0' } }) },
      window: { createOutputChannel: () => ({ appendLine: line => state.lines.push(line), show: () => { state.shows += 1; } }) }
    };
  `);

  const esbuild = require('esbuild');
  const outfile = path.join(work, 'collector.cjs');
  await esbuild.build({
    entryPoints: [path.join(work, 'supabase-telemetry.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'error',
    alias: { vscode: path.join(work, 'vscode-stub.cjs') },
    nodePaths: [path.join(repoRoot, 'node_modules')]
  });

  return { module: require(outfile), cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

async function checkLegacyCollector() {
  const { module: legacy, cleanup } = await buildLegacyCollector();
  if (buildOnly) {
    record('v0.15.0 collector builds against the vscode stub', typeof legacy.SupabaseTelemetryCollector === 'function');
    cleanup();
    return;
  }

  const collector = new legacy.SupabaseTelemetryCollector();
  try {
    await collector.logEvent('extension_activated', { first_activation: true, workspace_type: 'workspace' });
    await collector.logEvent('paste_special_option', {
      option: 'paste_in_statement', deduplication: 'distinct', data_type_mode: 'auto', trigger: 'context_menu_or_command'
    });
    const error = new Error("ENOENT: no such file or directory, open 'C:\\Users\\someone\\secret.sql'");
    error.stack = `${error.message}\n${'    at processSelection (c:\\Users\\someone\\.vscode\\extensions\\out\\extension.js:1:1)\n'.repeat(60)}`;
    await collector.logError(error, 'processSelection');
    await collector.logEvent('session_sql_utilization', {
      session_id: randomUUID(), start_time: new Date(Date.now() - 1800000).toISOString(), end_time: new Date().toISOString(),
      total_sql_generations: 3, by_command: JSON.stringify({ pasteAsInStatementDirect: 2, copyAsInStatement: 1 }),
      by_clause_type: JSON.stringify({ IN: 3 }), deduped_count: 1, duplicates_removed_total: 4, error_count: 1
    });
    await collector.logEvent('extension_deactivated');

    // Three flush cycles stand in for three one-minute timer ticks.
    for (let tick = 0; tick < 3; tick++) {
      await collector.flush();
    }

    const state = globalThis.__legacyVscodeState;
    record('v0.15.0 collector: legacy batch accepted, no output-panel show() calls', state.shows === 0,
      state.lines.length ? state.lines.join(' | ') : 'no output-channel lines');
    record('v0.15.0 collector: nothing left queued for retry', collector.queue.length === 0, `${collector.queue.length} queued`);
  } finally {
    clearInterval(collector.flushTimer);
    cleanup();
  }
}

// -----------------------------------------------------------------------------
// 2 to 4. Direct Data API checks with the current client library.
// -----------------------------------------------------------------------------
function modernRow(eventName, properties, extra = {}) {
  return {
    id: randomUUID(),
    event_name: eventName,
    timestamp: new Date().toISOString(),
    session_id: runId,
    user_id: createHash('sha256').update('staging-check').digest('hex'),
    extension_version: '0.16.5',
    vscode_version: '1.127.0',
    platform: process.platform,
    properties,
    context: { is_dev: true },
    ...extra
  };
}

async function checkDataApi() {
  const { createClient } = require('@supabase/supabase-js');
  const client = createClient(url, key, { auth: { persistSession: false } });
  const table = () => client.from('extension_telemetry');

  const batch = Array.from({ length: 20 }, (_, index) => {
    switch (index % 4) {
      case 0: return modernRow('sql_generation', {
        command: 'pasteAsInStatementDirect', clause_type: 'IN', data_type_mode: 'auto', used_distinct: true,
        duplicates_removed: 1, value_count_bucket: '11-100', dialect_family: 'generic_sql', origin: 'direct', source: 'parsed_text'
      });
      case 1: return modernRow('paste_special_funnel', { stage_reached: 3, completed: true, flow_version: 2, used_distinct: false });
      case 2: return modernRow('error', { error_name: 'Error', error_context: 'processColumnPaste', error_code: 'ENOENT' });
      default: return modernRow('session_clause_breakdown', { clause_IN: 2, 'clause_NOT IN': 1 });
    }
  });
  const accepted = await table().insert(batch);
  record('0.16.5 mixed batch of 20 accepted', !accepted.error, accepted.error ? `${accepted.status} ${accepted.error.code} ${accepted.error.message}` : `HTTP ${accepted.status}`);

  const withCreatedAt = await table().insert([modernRow('sql_generation', {}, { created_at: '2000-01-01T00:00:00Z' })]);
  record('created_at is refused', withCreatedAt.error?.code === '42501', `${withCreatedAt.status} ${withCreatedAt.error?.code ?? 'no error'}`);

  const withNullCreatedAt = await table().insert([modernRow('sql_generation', {}, { created_at: null })]);
  record('created_at: null is refused', withNullCreatedAt.error?.code === '42501', `${withNullCreatedAt.status} ${withNullCreatedAt.error?.code ?? 'no error'}`);

  const returning = await table().insert([modernRow('sql_generation', {})]).select();
  record('Returned rows (return=representation) are refused', returning.error?.code === '42501', `${returning.status} ${returning.error?.code ?? 'no error'}`);

  const unknown = await table().insert([modernRow('custom_event', {})]);
  record('Unknown event is rejected by validation', unknown.error?.code === '23514', `${unknown.status} ${unknown.error?.code ?? 'no error'}`);

  const read = await table().select('id').limit(1);
  record('anon cannot read rows', Boolean(read.error), `${read.status} ${read.error?.code ?? 'no error'}`);
}

// -----------------------------------------------------------------------------
console.log(`Run ID (session_id for this run): ${runId}`);
await checkLegacyCollector();
if (!buildOnly) {
  await checkDataApi();
  console.log(`\nNext: run supabase/tests/staging_verify.sql in the staging SQL editor with run_id = '${runId}'.`);
}

const failed = results.filter(result => !result.passed);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
