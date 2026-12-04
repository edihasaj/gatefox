import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Every compiled module the package must carry: all of dist except the test suite. */
export function compiledModules(root = 'dist') {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (path !== join(root, 'tests')) walk(path); }
      else if (entry.name.endsWith('.js')) found.push(path);
    }
  };
  walk(root);
  return found;
}

/** A clean source checkout has no dist. Always compile before packing, and refuse an incomplete package. */
export function packReleasePackage(destination, { allowDirty = false, run = execFileSync, modules = compiledModules } = {}) {
  run('npm', ['run', 'build'], { stdio: 'inherit' });
  if (!allowDirty && run('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) {
    throw new Error('The release build changed tracked source; commit it before packaging');
  }
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', destination], { encoding: 'utf8' }))[0];
  const files = new Set(packed?.files?.map(file => file.path));
  for (const required of ['dist/cli.js', 'dist/cli-main.js', 'dist/token-command.js', 'dist/native-auth-compat.js', 'dist/config.js', 'dist/catalog.js', 'dist/server.js', 'dist/app-management.js']) {
    if (!files.has(required)) throw new Error(`Release package is missing ${required}`);
  }
  // A new dist folder that package.json `files` forgets would ship a service that cannot start (2.4.6 left out dist/account-watch).
  const missing = modules().filter(path => !files.has(path));
  if (missing.length) throw new Error(`Release package is missing compiled modules: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`);
  return packed;
}
