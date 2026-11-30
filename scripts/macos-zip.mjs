// Shared ZIP arguments and command time limits for the macOS app release scripts.
// A ~700 MB app zips in a few seconds on an idle Mac but took 190 s at load 100, so
// archive work gets its own long, bounded limit instead of the short default.

export const SHORT_COMMAND_TIMEOUT_MS = 30_000;
// Signing hashes the code it seals and contacts the timestamp server, and verifying a
// whole .app (or --deep) re-hashes every sealed resource, ~674 MB for the backend, so
// these scale with bytes, disk load and the network exactly like an archive does.
export const CODESIGN_TIMEOUT_MS = 5 * 60_000;
export const ARCHIVE_TIMEOUT_MS = 15 * 60_000;
export const NOTARY_TIMEOUT_MS = 20 * 60_000;
// Whole-script caps used by release-macos-app.mjs.
export const DEFAULT_STEP_TIMEOUT_MS = 20 * 60_000;
export const BUILD_STEP_TIMEOUT_MS = 45 * 60_000;
// Two archives (notary upload and final ZIP), notarization and every codesign pass.
export const SIGN_STEP_TIMEOUT_MS = 90 * 60_000;

/**
 * Level 1 keeps the ZIP a valid deflate archive (the updater accepts methods 0 and 8, and
 * notarization does not read the compression level) while cutting CPU time sharply.
 */
export function appZipArguments(app, archive) {
  return ['-c', '-k', '--sequesterRsrc', '--keepParent', '--zlibCompressionLevel', '1', app, archive];
}

export function isArchiveCommand(binary, args) {
  return /(?:^|\/)ditto$/.test(binary) && (args[0] === '-c' || args[0] === '-x');
}

export function commandTimeout(binary, args) {
  if (binary === 'xcrun' && args[0] === 'notarytool') return NOTARY_TIMEOUT_MS;
  if (isArchiveCommand(binary, args)) return ARCHIVE_TIMEOUT_MS;
  // `codesign -dvv` and a single-binary `--verify` read one small signature, so they stay short.
  if (binary === 'codesign' && !args.includes('-dvv') && (args.includes('--sign') || args.includes('--deep') || String(args.at(-1)).endsWith('.app'))) {
    return CODESIGN_TIMEOUT_MS;
  }
  return SHORT_COMMAND_TIMEOUT_MS;
}
