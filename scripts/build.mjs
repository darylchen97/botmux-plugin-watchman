import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scriptsDir);
const sourceRoot = join(repoRoot, 'src');
const outputRoot = join(repoRoot, 'dist');
const CODE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);

function assertNoSymlinks(path) {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

function copyStaticFiles(source, target) {
  if (!existsSync(source)) return;
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks: ${source}`);
  if (stat.isFile()) {
    if (CODE_EXTENSIONS.has(extname(source))) return;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
    return;
  }
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) copyStaticFiles(join(source, name), join(target, name));
}

async function bundleNode(source, output) {
  if (!existsSync(source)) return;
  mkdirSync(dirname(output), { recursive: true });
  await build({
    entryPoints: [source],
    outfile: output,
    bundle: true,
    treeShaking: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'bundle',
    logLevel: 'silent',
  });
}

async function bundleBrowser(source, output) {
  if (!existsSync(source)) return;
  mkdirSync(dirname(output), { recursive: true });
  await build({
    entryPoints: [source],
    outfile: output,
    bundle: true,
    treeShaking: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    packages: 'bundle',
    logLevel: 'silent',
  });
}

async function generateCliCommandIndex() {
  const cliEntry = join(sourceRoot, 'cli', 'index.js');
  if (!existsSync(cliEntry)) return;
  const mod = await import(pathToFileURL(cliEntry).href + `?t=${Date.now()}`);
  const handlers = mod.default ?? mod;
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new Error('src/cli/index.js must default-export a command handler object');
  }
  const commands = Object.entries(handlers).map(([name, handler]) => {
    if (!/^[a-z][a-z0-9._:-]{0,63}$/.test(name)) throw new Error(`invalid plugin command name: ${name}`);
    if (typeof handler !== 'function' && typeof handler?.run !== 'function') {
      throw new Error(`command handler must be a function or { run() }: ${name}`);
    }
    const description = typeof handler?.description === 'string' && handler.description.trim()
      ? handler.description.trim()
      : undefined;
    return { name, ...(description ? { description } : {}) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  mkdirSync(join(outputRoot, 'cli'), { recursive: true });
  writeFileSync(join(outputRoot, 'cli', 'commands.json'), JSON.stringify({ schemaVersion: 1, commands }, null, 2) + '\n');
}

rmSync(outputRoot, { recursive: true, force: true });
mkdirSync(outputRoot, { recursive: true });
writeFileSync(join(outputRoot, 'package.json'), JSON.stringify({ private: true, type: 'module' }, null, 2) + '\n');

await Promise.all([
  bundleNode(join(sourceRoot, 'cli', 'index.js'), join(outputRoot, 'cli', 'index.js')),
  bundleNode(join(sourceRoot, 'service', 'index.js'), join(outputRoot, 'service', 'index.js')),
  bundleNode(join(sourceRoot, 'service', 'server.js'), join(outputRoot, 'service', 'server.js')),
  bundleBrowser(join(sourceRoot, 'dashboard', 'index.js'), join(outputRoot, 'dashboard', 'index.js')),
]);

for (const surface of ['cli', 'service', 'dashboard', 'commands', 'card-actions']) {
  copyStaticFiles(join(sourceRoot, surface), join(outputRoot, surface));
}
copyStaticFiles(join(repoRoot, 'skills'), join(outputRoot, 'skills'));
await generateCliCommandIndex();
assertNoSymlinks(outputRoot);
