// llm-audit stack: which AI-stack products a project runs, and which ASI Index
// notices apply to the versions it runs.
//
// Reads the project's own package files (npm and PyPI; lockfiles first, since
// they hold the exact version), matches the names against the ASI Index
// registry (asi.iberiatechsolutions.com/stack.json, public), and checks each
// installed version against the notices' version ranges. Nothing about the
// project is sent anywhere: the registry is downloaded, the matching is local.
//
// Pure functions here; the command (fetch, print, open) lives in cli.mjs.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_ASI_URL = "https://asi.iberiatechsolutions.com";
export const REGISTRY_FORMAT = "asi-index-stack/1";

// PyPI names compare case-insensitively with runs of - _ . folded (PEP 503).
export const normPypi = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");

function read(dir, file) {
  const p = join(dir, file);
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

// A version spec that names one version ("1.2.3", "==1.2.3", "=1.2.3").
function pinned(spec) {
  const m = /^\s*(?:==|=)?\s*v?(\d+(?:\.\d+)*(?:[-.+]?[0-9A-Za-z.]+)?)\s*$/.exec(String(spec ?? ""));
  return m ? m[1] : null;
}

/**
 * Every npm and PyPI package the project declares or has locked, as
 * { ecosystem, name, version (exact or null), direct, source }. A lockfile
 * version wins over a manifest spec; a manifest spec counts only when it pins.
 */
export function readDependencies(dir) {
  const found = new Map(); // ecosystem:name -> dep
  const add = (ecosystem, rawName, version, direct, source) => {
    const name = ecosystem === "pypi" ? normPypi(rawName) : rawName;
    const key = `${ecosystem}:${name}`;
    const prev = found.get(key);
    if (!prev) {
      found.set(key, { ecosystem, name, version: version ?? null, direct, source });
      return;
    }
    if (!prev.version && version) {
      prev.version = version;
      prev.source = source;
    }
    prev.direct = prev.direct || direct;
  };
  const sources = [];

  // ── npm ──
  const pkgText = read(dir, "package.json");
  const directNpm = new Set();
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
          directNpm.add(name);
          add("npm", name, pinned(spec), true, "package.json");
        }
      }
      sources.push("package.json");
    } catch {
      // An unreadable manifest is skipped; the lockfiles may still read.
    }
  }
  const npmLock = read(dir, "package-lock.json") ?? read(dir, "npm-shrinkwrap.json");
  if (npmLock) {
    try {
      const lock = JSON.parse(npmLock);
      for (const [path, meta] of Object.entries(lock.packages ?? {})) {
        const i = path.lastIndexOf("node_modules/");
        if (i < 0 || !meta?.version || meta.link) continue;
        const name = path.slice(i + "node_modules/".length);
        add("npm", name, meta.version, directNpm.has(name), "package-lock.json");
      }
      for (const [name, meta] of Object.entries(lock.dependencies ?? {})) {
        if (meta?.version) add("npm", name, meta.version, directNpm.has(name), "package-lock.json");
      }
      sources.push("package-lock.json");
    } catch {}
  }
  const pnpmLock = read(dir, "pnpm-lock.yaml");
  if (pnpmLock) {
    // v6: "  /name@1.2.3:" or "  /@scope/name@1.2.3(peer):"; v9: "  name@1.2.3:".
    const re = /^ {2}['"]?\/?((?:@[^@/\s'"]+\/)?[^@/\s'"(]+)@(\d[^:('"\s]*)/gm;
    for (const m of pnpmLock.matchAll(re)) add("npm", m[1], m[2], directNpm.has(m[1]), "pnpm-lock.yaml");
    sources.push("pnpm-lock.yaml");
  }
  const yarnLock = read(dir, "yarn.lock");
  if (yarnLock) {
    // A block header ("name@^1", "@scope/name@npm:^1":) then an indented version line.
    const re = /^"?((?:@[^@/\s"]+\/)?[^@\s",]+)@[^\n]*:\n(?:[ \t]+[^\n]*\n)*?[ \t]+version:? "?([^"\s]+)"?/gm;
    for (const m of yarnLock.matchAll(re)) add("npm", m[1], m[2], directNpm.has(m[1]), "yarn.lock");
    sources.push("yarn.lock");
  }

  // ── PyPI ──
  const directPy = new Set();
  const reqLine = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:==\s*([0-9][^\s;,#]*))?/;
  for (const file of ["requirements.txt", "requirements-dev.txt", "requirements.in"]) {
    const text = read(dir, file);
    if (!text) continue;
    for (const line of text.split("\n")) {
      if (/^\s*(#|-|$)/.test(line)) continue;
      const m = reqLine.exec(line);
      if (!m) continue;
      directPy.add(normPypi(m[1]));
      add("pypi", m[1], m[2] ?? null, true, file);
    }
    sources.push(file);
  }
  const pyproject = read(dir, "pyproject.toml");
  if (pyproject) {
    // PEP 621 dependencies = [ "litellm>=1.40", ... ] (and optional-dependency groups).
    for (const block of pyproject.matchAll(/^\s*(?:dependencies|[A-Za-z0-9_-]+)\s*=\s*\[([\s\S]*?)\]/gm)) {
      for (const s of block[1].matchAll(/["']([^"']+)["']/g)) {
        const m = reqLine.exec(s[1]);
        if (!m || !/^[A-Za-z]/.test(m[1])) continue;
        directPy.add(normPypi(m[1]));
        add("pypi", m[1], m[2] ?? null, true, "pyproject.toml");
      }
    }
    // Poetry: [tool.poetry.dependencies] name = "^1.2" or { version = "1.2" }.
    const poetry = /\[tool\.poetry\.(?:group\.[^\]]+\.)?dependencies\]([\s\S]*?)(?=\n\[|$)/g;
    for (const sec of pyproject.matchAll(poetry)) {
      for (const m of sec[1].matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/gm)) {
        if (m[1].toLowerCase() === "python") continue;
        directPy.add(normPypi(m[1]));
        add("pypi", m[1], pinned(m[2] ?? m[3]), true, "pyproject.toml");
      }
    }
    sources.push("pyproject.toml");
  }
  for (const file of ["uv.lock", "poetry.lock", "pdm.lock"]) {
    const text = read(dir, file);
    if (!text) continue;
    for (const m of text.matchAll(/\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/g)) {
      add("pypi", m[1], m[2], directPy.has(normPypi(m[1])), file);
    }
    sources.push(file);
  }
  const pipfileLock = read(dir, "Pipfile.lock");
  if (pipfileLock) {
    try {
      const lock = JSON.parse(pipfileLock);
      for (const group of ["default", "develop"]) {
        for (const [name, meta] of Object.entries(lock[group] ?? {})) add("pypi", name, pinned(meta?.version), true, "Pipfile.lock");
      }
      sources.push("Pipfile.lock");
    } catch {}
  }

  return { deps: [...found.values()], sources };
}

// ── Versions, as ASI Index notices print their ranges ──

export function compareVersions(a, b) {
  const split = (v) => {
    const m = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(String(v).trim());
    return m ? { nums: m[1].split(".").map(Number), tail: m[2].replace(/^[-.+]/, "") } : { nums: [0], tail: String(v) };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.tail === y.tail) return 0;
  if (!x.tail) return 1;
  if (!y.tail) return -1;
  return x.tail < y.tail ? -1 : 1;
}

function holds(c, v) {
  const d = compareVersions(v, c.version);
  return c.op === "<" ? d < 0 : c.op === "<=" ? d <= 0 : c.op === ">" ? d > 0 : c.op === ">=" ? d >= 0 : d === 0;
}

/**
 * true or false when the notice's ranges read; null when they do not, when no
 * version is known, or when every range names a different package.
 */
export function affects(ranges, pkg, version) {
  if (!ranges || !version) return null;
  const mine = ranges.filter((r) => r.package === null || normPypi(r.package) === normPypi(pkg));
  if (mine.length === 0) return null;
  return mine.some((r) => r.all.every((c) => holds(c, version)));
}

const SEVERITY_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };

/**
 * The products the project runs, each with the notices that apply:
 * affected (the version is in a range) or unknown (no version, or a range
 * this cannot read: check it). Notices the version is clear of are counted.
 */
export function matchStack(registry, deps) {
  const byKey = new Map();
  for (const p of registry.products) {
    for (const k of p.packages ?? []) {
      const name = k.ecosystem === "pypi" ? normPypi(k.name) : k.name;
      byKey.set(`${k.ecosystem}:${name}`, p);
    }
  }
  const noticesBy = new Map();
  for (const n of registry.notices) {
    if (!noticesBy.has(n.product)) noticesBy.set(n.product, []);
    noticesBy.get(n.product).push(n);
  }
  const out = new Map();
  for (const d of deps) {
    const p = byKey.get(`${d.ecosystem}:${d.name}`);
    if (!p) continue;
    // A product reached through several packages keeps the direct one, then the versioned one.
    const prev = out.get(p.slug);
    if (prev && (prev.dep.direct || !d.direct) && (prev.dep.version || !d.version)) continue;
    out.set(p.slug, { product: p, dep: d });
  }
  const rank = (n) => (n.kev ? 10 : 0) + (SEVERITY_RANK[n.severity] ?? 0);
  return [...out.values()]
    .map(({ product, dep }) => {
      const notices = noticesBy.get(product.slug) ?? [];
      const affected = [];
      const unknown = [];
      let clear = 0;
      for (const n of notices) {
        const a = affects(n.affected, dep.name, dep.version);
        if (a === true) affected.push(n);
        else if (a === null) unknown.push(n);
        else clear++;
      }
      const order = (x, y) => rank(y) - rank(x) || (y.cvss ?? 0) - (x.cvss ?? 0) || y.number - x.number;
      return { product, dep, affected: affected.sort(order), unknown: unknown.sort(order), clear };
    })
    .sort((a, b) => b.affected.length - a.affected.length || a.product.name.localeCompare(b.product.name));
}

/** The /stack page and the app link for the matched products. */
export function stackLinks(site, matched) {
  const p = matched.map((m) => (m.dep.version ? `${m.product.slug}@${m.dep.version}` : m.product.slug)).join(",");
  return {
    web: `${site.replace(/\/$/, "")}/stack?p=${encodeURIComponent(p).replace(/%2C/g, ",").replace(/%40/g, "@")}`,
    app: `asiindex://stack?p=${matched.map((m) => m.product.slug).join(",")}`,
  };
}
