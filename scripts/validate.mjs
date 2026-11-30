import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const runtimeRoot = join(repoRoot, 'dist');

function fail(message) {
  throw new Error(message);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function assertNoSymlinks(path) {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) fail(`plugin dist must not contain symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

const pkg = readJson(join(repoRoot, 'package.json'));
if (!pkg.keywords?.includes('botmux-plugin')) fail('package.json must include keywords: ["botmux-plugin"]');
if (!/^[a-z][a-z0-9._-]{0,63}$/.test(pkg.botmux?.id ?? '')) fail('package.json#botmux.id is invalid');
if (!Array.isArray(pkg.files) || pkg.files.length !== 1 || pkg.files[0] !== 'dist/') {
  fail('package.json#files must publish only dist/');
}
if (!existsSync(runtimeRoot)) fail('dist/ is missing; run npm run build');
if (pkg.botmux?.service && !existsSync(join(runtimeRoot, 'service', 'index.js'))) {
  fail('botmux.service is set, but dist/service/index.js does not exist');
}
assertNoSymlinks(runtimeRoot);

const commandsDecl = readJson(join(runtimeRoot, 'commands', 'index.json'));
if (commandsDecl.schemaVersion !== 1 || !Array.isArray(commandsDecl.commands) || commandsDecl.commands.length === 0) {
  fail('dist/commands/index.json is invalid');
}
const cardActionsDecl = readJson(join(runtimeRoot, 'card-actions', 'index.json'));
if (cardActionsDecl.schemaVersion !== 1 || !Array.isArray(cardActionsDecl.actionPrefixes) || cardActionsDecl.actionPrefixes.length === 0) {
  fail('dist/card-actions/index.json is invalid');
}
if (!existsSync(join(runtimeRoot, 'dashboard', 'index.js'))) {
  fail('dist/dashboard/index.js is missing');
}
if (!existsSync(join(runtimeRoot, 'skills', 'watchman', 'SKILL.md'))) {
  fail('dist/skills/watchman/SKILL.md is missing');
}

const cleanRoot = mkdtempSync(join(tmpdir(), 'botmux-plugin-watchman-dist-'));
try {
  cpSync(runtimeRoot, cleanRoot, { recursive: true });
  const cleanCli = join(cleanRoot, 'cli', 'index.js');
  const cleanCommands = readJson(join(cleanRoot, 'cli', 'commands.json')).commands ?? [];
  const mod = await import(pathToFileURL(cleanCli).href + `?t=${Date.now()}`);
  const handlers = mod.default ?? mod;
  for (const command of cleanCommands) {
    const handler = handlers?.[command.name];
    if (typeof handler !== 'function' && typeof handler?.run !== 'function') {
      fail(`dist/cli/commands.json declares ${command.name}, but dist/cli/index.js has no handler`);
    }
  }
  const svcMod = await import(pathToFileURL(join(cleanRoot, 'service', 'index.js')).href + `?t=${Date.now()}`);
  const svc = svcMod.default ?? svcMod;
  if (!Number.isInteger(svc?.port)) fail('dist/service/index.js must export an integer fixed port');
} finally {
  rmSync(cleanRoot, { recursive: true, force: true });
}

console.log('watchman plugin validation passed');
