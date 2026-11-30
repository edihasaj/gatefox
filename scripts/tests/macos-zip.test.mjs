import assert from 'node:assert/strict';
import test from 'node:test';
import { ARCHIVE_TIMEOUT_MS, BUILD_STEP_TIMEOUT_MS, CODESIGN_TIMEOUT_MS, DEFAULT_STEP_TIMEOUT_MS, NOTARY_TIMEOUT_MS,
  SHORT_COMMAND_TIMEOUT_MS, SIGN_STEP_TIMEOUT_MS, appZipArguments, commandTimeout } from '../macos-zip.mjs';
import { defaultRun } from '../release-macos-app.mjs';

test('archive creation and extraction get the long timeout, short commands keep 30 seconds', () => {
  assert.equal(SHORT_COMMAND_TIMEOUT_MS, 30_000);
  assert.equal(ARCHIVE_TIMEOUT_MS, 15 * 60_000);
  assert.equal(commandTimeout('ditto', appZipArguments('/a/GateFox.app', '/a/out.zip')), ARCHIVE_TIMEOUT_MS);
  assert.equal(commandTimeout('/usr/bin/ditto', ['-c', '-k', '/a/GateFox.app', '/a/out.zip']), ARCHIVE_TIMEOUT_MS);
  assert.equal(commandTimeout('ditto', ['-x', '-k', '/a/out.zip', '/a/dir']), ARCHIVE_TIMEOUT_MS);
  assert.equal(commandTimeout('xcrun', ['notarytool', 'submit', '/a/upload.zip']), NOTARY_TIMEOUT_MS);
  assert.equal(commandTimeout('xcrun', ['stapler', 'staple', '/a/GateFox.app']), SHORT_COMMAND_TIMEOUT_MS);
  assert.equal(commandTimeout('spctl', ['--assess', '--type', 'execute', '/a/GateFox.app']), SHORT_COMMAND_TIMEOUT_MS);
  assert.equal(commandTimeout('security', ['find-identity']), SHORT_COMMAND_TIMEOUT_MS);
  assert.equal(commandTimeout('codesign', ['-dvv', '/a/GateFox.app']), SHORT_COMMAND_TIMEOUT_MS);
  assert.equal(commandTimeout('codesign', ['--verify', '--strict', '/a/GateFox.app/Contents/MacOS/GatewayApp']), SHORT_COMMAND_TIMEOUT_MS);
});

test('whole-bundle and signing codesign passes get a bounded longer timeout', () => {
  assert.equal(commandTimeout('codesign', ['--sign', 'ID', '--timestamp', '/a/GateFox.app']), CODESIGN_TIMEOUT_MS);
  assert.equal(commandTimeout('codesign', ['--verify', '--deep', '--strict', '/a/GateFox.app']), CODESIGN_TIMEOUT_MS);
  assert.equal(commandTimeout('codesign', ['--verify', '--strict', '/a/GateFox.app']), CODESIGN_TIMEOUT_MS);
  assert.ok(CODESIGN_TIMEOUT_MS > SHORT_COMMAND_TIMEOUT_MS && CODESIGN_TIMEOUT_MS < ARCHIVE_TIMEOUT_MS);
});

test('app ZIPs use the fast deflate level with the archive path last', () => {
  const args = appZipArguments('/a/GateFox.app', '/a/out.zip');
  assert.deepEqual(args, ['-c', '-k', '--sequesterRsrc', '--keepParent', '--zlibCompressionLevel', '1', '/a/GateFox.app', '/a/out.zip']);
});

test('the release script caps each step with a limit above its longest inner command', () => {
  assert.ok(BUILD_STEP_TIMEOUT_MS > ARCHIVE_TIMEOUT_MS && BUILD_STEP_TIMEOUT_MS > DEFAULT_STEP_TIMEOUT_MS);
  // Signing runs two archives, notarization and several codesign passes in sequence.
  assert.ok(SIGN_STEP_TIMEOUT_MS >= 2 * ARCHIVE_TIMEOUT_MS + NOTARY_TIMEOUT_MS);
});

test('defaultRun keeps its 20 minute default and forwards an explicit timeout', () => {
  const seen = [];
  const spawn = (command, args, options) => { seen.push(options.timeout); return { status: 0, stdout: '', stderr: '' }; };
  defaultRun('echo', [], { spawn });
  defaultRun('echo', [], { spawn, timeout: SIGN_STEP_TIMEOUT_MS });
  assert.deepEqual(seen, [DEFAULT_STEP_TIMEOUT_MS, SIGN_STEP_TIMEOUT_MS]);
  assert.equal(DEFAULT_STEP_TIMEOUT_MS, 20 * 60_000);
});
