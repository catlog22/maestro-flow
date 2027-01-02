import { readFileSync } from 'node:fs';

const FULL_SEMVER_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const SHARED_FLAGS_WITH_VALUE = new Set([
  '--cache',
  '--userconfig',
  '--registry',
  '--prefix', '-C',
  '-w', '--workspace',
  '--shell',
  '--script-shell',
  '--node-options',
  '--bun-config',
  '--cwd',
]);
const RUNNER_FLAGS_WITH_VALUE = {
  npx: new Set(['-c', '--call', ...SHARED_FLAGS_WITH_VALUE]),
  bunx: SHARED_FLAGS_WITH_VALUE,
  pnpx: SHARED_FLAGS_WITH_VALUE,
};
const FLAGS_WITH_EQ_PREFIX = [
  '--call=',
  '--cache=',
  '--userconfig=',
  '--registry=',
  '--prefix=',
  '--workspace=',
  '--shell=',
  '--script-shell=',
  '--node-options=',
  '--cwd=',
];

function checkServerArgs(file, serverName, command, args) {
  const errors = [];
  const baseCmd = String(command || '').split(/[\\/]/).pop();
  if (!RUNNERS.has(baseCmd) || !Array.isArray(args)) return errors;

  const pkgSpecs = [];
  let positionalPkg = null;

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    // Explicit `--` terminates runner options; next token (if no --package was given) is the command/package
    if (arg === '--') {
      if (pkgSpecs.length === 0 && i + 1 < args.length) {
        positionalPkg = String(args[i + 1]);
      }
      break;
    }
    if (arg === '-p' || arg === '--package') {
      if (i + 1 < args.length) {
        pkgSpecs.push(String(args[++i]));
      } else {
        errors.push(`${file} [${serverName}]: "${arg}" is missing a package specifier`);
      }
      continue;
    }
    if (arg.startsWith('--package=')) {
      pkgSpecs.push(arg.slice('--package='.length));
      continue;
    }
    if (arg.startsWith('-p=')) {
      pkgSpecs.push(arg.slice('-p='.length));
      continue;
    }
    if (RUNNER_FLAGS_WITH_VALUE[baseCmd]?.has(arg)) {
      i++;
      continue;
    }
    if (FLAGS_WITH_EQ_PREFIX.some((pfx) => arg.startsWith(pfx))) {
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    // First positional token is the command boundary: stop parsing runner options so
    // arguments passed to the launched server (e.g. `["foo@1.2.3", "-p", "3000"]`) are not treated as npx flags.
    positionalPkg = arg;
    break;
  }

  if (pkgSpecs.length === 0 && positionalPkg !== null) {
    pkgSpecs.push(positionalPkg);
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

// Quote-aware TOML scanner supporting quoted keys (`[mcp_servers."demo.test"]`),
// inline tables (`x = { command = "pnpx", args = ["foo@latest"] }`), multiline arrays,
// and `#` characters inside basic/literal strings.
function tokenizeToml(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'nl' });
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if ('[]={},.'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = src.slice(i, i + 3) === ch.repeat(3);
      const quote = triple ? ch.repeat(3) : ch;
      const isBasic = ch === '"';
      i += quote.length;
      let val = '';
      while (i < n && src.slice(i, i + quote.length) !== quote) {
        if (isBasic && src[i] === '\\' && i + 1 < n) {
          const nxt = src[i + 1];
          const map = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
          val += map[nxt] ?? nxt;
          i += 2;
        } else {
          val += src[i++];
        }
      }
      i += quote.length;
      tokens.push({ type: 'string', value: val });
      continue;
    }
    let bare = '';
    while (i < n && !/[ \t\r\n#[\]={},.]/.test(src[i])) {
      bare += src[i++];
    }
    tokens.push({ type: 'bare', value: bare });
  }
  return tokens;
}

function parseTomlMcpServers(src) {
  const tokens = tokenizeToml(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const skipNl = () => { while (peek()?.type === 'nl') pos++; };

  function readKeyPath() {
    const parts = [];
    while (pos < tokens.length) {
      const t = peek();
      if (t?.type === 'bare' || t?.type === 'string') {
        parts.push(next().value);
        if (peek()?.type === 'punct' && peek().value === '.') {
          next();
          continue;
        }
      }
      break;
    }
    return parts;
  }

  function readValue() {
    skipNl();
    const t = peek();
    if (!t) return undefined;
    if (t.type === 'string') return next().value;
    if (t.type === 'bare') {
      const v = next().value;
      if (v === 'true') return true;
      if (v === 'false') return false;
      return v;
    }
    if (t.type === 'punct' && t.value === '[') {
      next();
      const arr = [];
      while (pos < tokens.length) {
        skipNl();
        if (peek()?.type === 'punct' && peek().value === ']') {
          next();
          break;
        }
        arr.push(readValue());
        skipNl();
        if (peek()?.type === 'punct' && peek().value === ',') next();
      }
      return arr;
    }
    if (t.type === 'punct' && t.value === '{') {
      next();
      const obj = {};
      while (pos < tokens.length) {
        skipNl();
        if (peek()?.type === 'punct' && peek().value === '}') {
          next();
          break;
        }
        const kp = readKeyPath();
        if (peek()?.type === 'punct' && peek().value === '=') next();
        const val = readValue();
        if (kp.length > 0) setPath(obj, kp, val);
        skipNl();
        if (peek()?.type === 'punct' && peek().value === ',') next();
      }
      return obj;
    }
    next();
    return undefined;
  }

  function setPath(root, pathParts, val) {
    let cur = root;
    for (let i = 0; i < pathParts.length - 1; i++) {
      const k = pathParts[i];
      if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
      cur = cur[k];
    }
    cur[pathParts[pathParts.length - 1]] = val;
  }

  const root = {};
  let currentTable = [];
  while (pos < tokens.length) {
    skipNl();
    const t = peek();
    if (!t) break;
    if (t.type === 'punct' && t.value === '[') {
      next();
      const isArrayTable = peek()?.type === 'punct' && peek().value === '[';
      if (isArrayTable) next();
      currentTable = readKeyPath();
      if (peek()?.type === 'punct' && peek().value === ']') next();
      if (isArrayTable && peek()?.type === 'punct' && peek().value === ']') next();
      continue;
    }
    const kp = readKeyPath();
    if (kp.length > 0 && peek()?.type === 'punct' && peek().value === '=') {
      next();
      const val = readValue();
      setPath(root, [...currentTable, ...kp], val);
    } else {
      next();
    }
  }
  return root.mcp_servers ?? root.mcpServers ?? {};
}

function checkTomlFile(path) {
  const servers = parseTomlMcpServers(readFileSync(path, 'utf8'));
  const errs = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
      errs.push(...checkServerArgs(path, name, cfg.command, cfg.args));
    }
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
