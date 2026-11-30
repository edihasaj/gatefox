/**
 * Time limits for the updater's child processes, in one place.
 *
 * A whole-bundle `codesign --verify --deep` and `spctl --assess` read every file of the app. On a loaded Mac they
 * are limited by disk wait, not CPU: on 30 November 2026 a correct signature took 45.6 s on Studio at load 77-90
 * and the old 30 s cap reported the app as "not signed". The release scripts already use these limits
 * (`scripts/macos-zip.mjs`: archive 15 min, whole-bundle codesign 5 min, short reads 30 s).
 * A limit only bounds the wait; it never relaxes a signature, team, identifier or Gatekeeper check.
 */
/** Short, single-file reads and checks: `codesign -d`, per-binary `codesign --verify`, helper commands. */
export const SHORT_COMMAND_TIMEOUT_MS = 30_000;
/** Whole-bundle `codesign --verify --deep` and the Gatekeeper `spctl --assess` of an app bundle. */
export const BUNDLE_VERIFY_TIMEOUT_MS = 5 * 60_000;
/** Extracting a downloaded app ZIP or backend archive. */
export const ARCHIVE_EXTRACT_TIMEOUT_MS = 15 * 60_000;
/** The canonical installer script run by the update transaction. */
export const INSTALLER_TIMEOUT_MS = 180_000;
/** `runCommand` exits with this code when it stopped the child (time limit or output limit). */
export const STOPPED_EXIT_CODE = 124;
