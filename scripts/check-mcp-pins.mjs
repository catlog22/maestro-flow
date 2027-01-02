import { readFileSync } from 'node:fs';

const FULL_SEMVER_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const FLAGS_WITH_VALUE = new Set(['-c', '--call', '--cache', '--userconfig', '--registry']);

function checkServerArgs(file, serverName, command, args) {
  const errors = [];
  const baseCmd = String(command || '').split(/[\\/]/).pop();
  if (!RUNNERS.has(baseCmd) || !Array.isArray(args)) return errors;

  const pkgSpecs = [];
  let sawPositional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '-p' || arg === '--package') {
      if (i + 1 < args.length) pkgSpecs.push(String(args[++i]));
      continue;
    }
    if (arg.startsWith('--package=')) {
      pkgSpecs.push(arg.slice('--package='.length));
      continue;
    }
    if ( arg.startsWith('-p=') ) {
      pkgSpecs.push(arg.slice('-p='.length));
      continue;
    }
    if (FLAGS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (!sawPositional) {
      sawPositional = true;
      if (pkgSpecs.length === 0) pkgSpecs.push(arg);
    }
  }

  for (const spec of pkgSpecs) {
    if (!FULL_SEMVER_PKG_RE.test(spec)) {
      errors.push(`${file} [${serverName}]: package specifier "${spec}" must be pinned to an exact x.y.z version`);
    }
  }
  return errors;
}

function checkJsonFile(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const servers = raw.mcpServers ?? raw.servers ?? {};
  const errs = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg && typeof cfg === 'object') {
      errs.push(...checkServerArgs(path, name, cfg.command, cfg.args));
    }
  }
  return errs;
}

function checkTomlFile(path) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const servers = new Map();
  let cur = null;
  let inArgs = false;
  let argsBuf = '';

  for (const line of lines) {
    const trimmed = line.replace(/#.*$/, '').trim();
    if (!trimmed) continue;
    const sec = trimmed.match(/^\[mcp_servers\.([^.\]]+)\]$/);
    if (sec) {
      cur = sec[1];
      servers.set(cur, { command: '', args: [] });
      inArgs = false;
      continue;
    }
    if (trimmed.startsWith('[')) {
      cur = null;
      inArgs = false;
      continue;
    }
    if (!cur) continue;
    const entry = servers.get(cur);
    if (inArgs) {
      argsBuf += ' ' + trimmed;
      if (trimmed.includes(']')) {
        inArgs = false;
        const inner = argsBuf.slice(argsBuf.indexOf('[') + 1, argsBuf.lastIndexOf(']'));
        entry.args = Array.from(inner.matchAll(/"([^"]*)"|'([^']*)'/g), (m) => m[1] ?? m[2]);
      }
      continue;
    }
    const cmdMatch = trimmed.match(/^command\s*=\s*["']([^"']+)["']/);
    if (cmdMatch) {
      entry.command = cmdMatch[1];
      continue;
    }
    if (/^args\s*=\s*\[/.test(trimmed)) {
      argsBuf = trimmed;
      if (trimmed.includes(']')) {
        const inner = argsBuf.slice(argsBuf.indexOf('[') + 1, argsBuf.lastIndexOf(']'));
        entry.args = Array.from(inner.matchAll(/"([^"]*)"|'([^']*)'/g), (m) => m[1] ?? m[2]);
      } else {
        inArgs = true;
      }
    }
  }

  const errs = [];
  for (const [name, cfg] of servers.entries()) {
    errs.push(...checkServerArgs(path, name, cfg.command, cfg.args));
  }
  return errs;
}

const targets = process.argv.slice(2);
const files = targets.length > 0 ? targets : ['.mcp.json', '.codex/config.toml'];
const allErrors = [];
for (const f of files) {
  if (f.endsWith('.toml')) allErrors.push(...checkTomlFile(f));
  else allErrors.push(...checkJsonFile(f));
}
if (allErrors.length > 0) {
  for (const e of allErrors) console.error(e);
  process.exit(1);
}
