import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import {
  assertNotSymlink,
  credentialsPath,
  hallpassDir,
  helperScriptPath,
  readStoredCredentials,
  storeCredential,
  removeCredential,
  purgeHallpassDir,
  writePrivateFile,
} from "./secrets.js";

export const SUPPORTED_AGENTS = [
  "claude-code",
  "codex",
  "opencode",
  "copilot",
  "cursor",
  "cline",
];

const TOML_HEADER_RE = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;

function backupOnce(filePath, { secret = false } = {}) {
  if (!fs.existsSync(filePath)) return null;
  assertNotSymlink(filePath);
  const bak = `${filePath}.hallpass.bak`;
  if (!fs.existsSync(bak)) {
    assertNotSymlink(bak);
    const stat = fs.statSync(filePath);
    const mode = secret ? 0o600 : stat.mode & 0o777 || 0o600;
    const raw = fs.readFileSync(filePath);
    writePrivateFile(bak, raw, mode);
  }
  return bak;
}

export function stripJsonc(raw) {
  let noComments = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      noComments += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      noComments += c;
    } else if (c === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) noComments += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
    } else {
      noComments += c;
    }
  }
  // Strip trailing commas ONLY outside string literals.
  let out = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  assertNotSymlink(filePath);
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(stripJsonc(raw));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function previousStatePath(homeDir = os.homedir()) {
  return path.join(hallpassDir(homeDir), "previous-state.json");
}

function readPreviousState(homeDir = os.homedir()) {
  try {
    return readJsonSafe(previousStatePath(homeDir));
  } catch {
    return {};
  }
}

function savePreviousAgentState(agent, patch, homeDir = os.homedir()) {
  const cur = readPreviousState(homeDir);
  if (!cur[agent]) {
    cur[agent] = patch;
    writePrivateFile(
      previousStatePath(homeDir),
      JSON.stringify(cur, null, 2) + "\n",
      0o600,
    );
  }
}

function clearPreviousAgentState(agent, homeDir = os.homedir()) {
  const fp = previousStatePath(homeDir);
  if (!fs.existsSync(fp)) return;
  const cur = readPreviousState(homeDir);
  if (agent === "all") {
    assertNotSymlink(fp);
    fs.unlinkSync(fp);
    return;
  }
  delete cur[agent];
  if (Object.keys(cur).length === 0) {
    assertNotSymlink(fp);
    fs.unlinkSync(fp);
  } else {
    writePrivateFile(fp, JSON.stringify(cur, null, 2) + "\n", 0o600);
  }
}

function resolveCodexDir(homeDir = os.homedir(), env = process.env) {
  const useEnv = homeDir === os.homedir();
  if (useEnv && env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME)) {
    return path.resolve(env.CODEX_HOME);
  }
  return path.join(path.resolve(homeDir), ".codex");
}

function resolveClineDir(homeDir, env = process.env) {
  if (homeDir === os.homedir() && env.CLINE_DIR && path.isAbsolute(env.CLINE_DIR)) {
    return path.resolve(env.CLINE_DIR);
  }
  return path.join(path.resolve(homeDir), ".cline");
}

function resolveOpencodeDirs(homeDir, env = process.env) {
  const useEnvXdg = homeDir === os.homedir();
  const configDir =
    useEnvXdg && env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? path.join(path.resolve(env.XDG_CONFIG_HOME), "opencode")
      : path.join(path.resolve(homeDir), ".config", "opencode");
  const dataDir =
    useEnvXdg && env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? path.join(path.resolve(env.XDG_DATA_HOME), "opencode")
      : path.join(path.resolve(homeDir), ".local", "share", "opencode");
  return { configDir, dataDir };
}

export function detectInstalledAgents(homeDir = os.homedir(), env = process.env, { fallback = true } = {}) {
  const found = [];
  const hasCmd = (cmd) => {
    const res = spawnSync(
      process.platform === "win32" ? "where" : "which",
      [cmd],
      { stdio: "ignore", env, timeout: 3000 },
    );
    return res.status === 0;
  };
  if (fs.existsSync(path.join(homeDir, ".claude")) || hasCmd("claude"))
    found.push("claude-code");
  if (fs.existsSync(path.join(homeDir, ".codex")) || hasCmd("codex"))
    found.push("codex");
  if (
    fs.existsSync(resolveOpencodeDirs(homeDir, env).configDir) ||
    fs.existsSync(path.join(homeDir, ".config", "opencode")) ||
    hasCmd("opencode")
  )
    found.push("opencode");
  if (hasCmd("copilot")) found.push("copilot");
  if (
    fs.existsSync(resolveClineDir(homeDir, env)) ||
    fs.existsSync(path.join(homeDir, ".cline")) ||
    hasCmd("cline")
  )
    found.push("cline");
  return found.length || !fallback ? found : ["claude-code"];
}

export function detectExistingSubscription(agent, homeDir = os.homedir()) {
  try {
    if (agent === "claude-code") {
      const credsFile = path.join(homeDir, ".claude", ".credentials.json");
      if (fs.existsSync(credsFile)) {
        const j = readJsonSafe(credsFile);
        if (Object.keys(j).length > 0) {
          return { detected: true, label: "Claude login" };
        }
      }
      const rootClaude = path.join(homeDir, ".claude.json");
      if (fs.existsSync(rootClaude)) {
        const j = readJsonSafe(rootClaude);
        if (j?.oauthAccount || j?.primaryApiKey) {
          return { detected: true, label: "Claude login" };
        }
      }
    } else if (agent === "codex") {
      const authFile = path.join(resolveCodexDir(homeDir), "auth.json");
      if (fs.existsSync(authFile)) {
        const j = readJsonSafe(authFile);
        if (j?.tokens || j?.OPENAI_API_KEY) {
          return { detected: true, label: "Codex / ChatGPT login" };
        }
      }
    } else if (agent === "opencode") {
      const { dataDir } = resolveOpencodeDirs(homeDir);
      const authFile = path.join(dataDir, "auth.json");
      if (fs.existsSync(authFile)) {
        const j = readJsonSafe(authFile);
        if (Object.keys(j).some((k) => k !== "hallpass")) {
          return { detected: true, label: "OpenCode provider login" };
        }
      }
    } else if (agent === "copilot") {
      const ghHosts = path.join(homeDir, ".config", "github-copilot", "hosts.json");
      const cpCfg = path.join(homeDir, ".copilot", "config.json");
      if (fs.existsSync(ghHosts) || fs.existsSync(cpCfg)) {
        return { detected: true, label: "GitHub Copilot login" };
      }
    } else if (agent === "cline") {
      const providersPath = path.join(
        resolveClineDir(homeDir),
        "data",
        "settings",
        "providers.json",
      );
      if (fs.existsSync(providersPath)) {
        const j = readJsonSafe(providersPath);
        const curOpenAi = j?.providers?.["openai-compatible"]?.settings;
        const isHallpass =
          typeof curOpenAi?.baseUrl === "string" &&
          /hallpassai\.com/i.test(curOpenAi.baseUrl);
        if (
          (j?.lastUsedProvider && j.lastUsedProvider !== "openai-compatible") ||
          (curOpenAi?.apiKey && !isHallpass)
        ) {
          return { detected: true, label: "Cline provider login" };
        }
      }
    }
  } catch {}
  return { detected: false, label: "" };
}

// Claude dispatches these session commands before its regular option parser.
// A preceding --settings turns e.g. "logs ID" into an interactive prompt.
const claudeSessionCommands = ["attach", "logs", "respawn", "rm", "stop", "kill"];

export function resolveRealBinary(cmd, env = process.env, homeDir = os.homedir()) {
  const shimDir = path.resolve(path.join(hallpassDir(homeDir), "bin"));
  const pathSep = process.platform === "win32" ? ";" : ":";
  const dirs = String(env.PATH || "")
    .split(pathSep)
    .filter(Boolean);
  const candidates = [];
  for (const d of dirs) {
    // Reject relative PATH entries (e.g. `.` or `node_modules/.bin`) to prevent CWD binary hijacking.
    if (!path.isAbsolute(d)) continue;
    const resolvedDir = path.resolve(d);
    if (resolvedDir === shimDir) continue;
    const full = path.join(resolvedDir, process.platform === "win32" ? `${cmd}.cmd` : cmd);
    const plain = path.join(resolvedDir, cmd);
    for (const p of process.platform === "win32" ? [full, plain] : [plain]) {
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) candidates.push(path.resolve(p));
      } catch {}
    }
  }
  // Prefer native binary if an earlier ~/.local/bin entry is a codex-wallet wrapper script
  if (cmd === "codex" && candidates.length > 1) {
    const nonWallet = candidates.find((p) => {
      try {
        const target = fs.realpathSync(p);
        return !target.includes("wallet-shim");
      } catch {
        return true;
      }
    });
    if (nonWallet) return nonWallet;
  }
  if (!candidates.length && cmd === "cursor" && process.platform === "darwin") {
    const editor = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
    if (fs.existsSync(editor)) return editor;
  }
  return candidates[0] || cmd;
}

function writeShimScript(homeDir, shimName, lines) {
  const shimsDir = path.join(hallpassDir(homeDir), "bin");
  const shimPath = path.join(shimsDir, shimName);
  const content = ["#!/bin/sh", ...lines, ""].join("\n");
  writePrivateFile(shimPath, content, 0o700);
  return shimPath;
}

function tomlBasicString(val) {
  const s = String(val);
  if (s.includes("\u0000")) {
    throw new Error("NUL byte not allowed in TOML string.");
  }
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new Error(
        `Disallowed character U+${cp.toString(16).toUpperCase()} in TOML value.`,
      );
    } else {
      out += ch;
    }
  }
  return out + '"';
}

const CODEX_HALLPASS_PROFILES = new Set([
  "profiles.fast",
  "profiles.balanced",
  "profiles.deep",
]);
const CODEX_SUBSCRIPTION_ENDPOINT = "https://chatgpt.com/backend-api/codex";

export const VALID_REASONING_LEVELS = new Set([
  "auto",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "max",
  "xhigh",
  "ultra",
]);

function supportsReasoningId(id = "") {
  const s = String(id).toLowerCase();
  return (
    /^claude-(?:opus|sonnet|fable)/.test(s) ||
    /^claude-(?:3-7|4|5)/.test(s) ||
    /^(?:gpt-[56]|openai-gpt-oss|o[134]|codex)/.test(s) ||
    /^(?:deepseek-(?:r1|v3\.2|v4)|qwen-?3|qwq|kimi-k[23]|gemini-(?:2\.5|3|4)|grok-[34]|glm-[45]|minimax-m[23])/.test(
      s,
    )
  );
}

// Older default installations replaced the user's root search setting and saved its original line.
function restoreLegacyCodexSearch(toml, previous) {
  if (!previous || !Object.hasOwn(previous, "webSearchLine")) return toml;
  const lines = toml.split("\n");
  const section = lines.findIndex(line => TOML_HEADER_RE.test(line));
  const root = lines.slice(0, section === -1 ? lines.length : section);
  if (!root.some(line => /^\s*model_provider\s*=\s*"hallpass"\s*(?:#.*)?$/.test(line))) return toml;
  const index = root.indexOf('web_search = "disabled"');
  if (index !== -1) lines.splice(index, 1, ...(previous.webSearchLine ? [previous.webSearchLine] : []));
  return lines.join("\n");
}

function retireLegacyCodexSearch(homeDir) {
  const state = readPreviousState(homeDir);
  if (!state.codex || !Object.hasOwn(state.codex, "webSearchLine")) return;
  delete state.codex.webSearchLine;
  writePrivateFile(previousStatePath(homeDir), JSON.stringify(state, null, 2) + "\n", 0o600);
}

function stripHallpassFromCodexToml(existingToml, { removeTopLevelProvider = false } = {}) {
  const lines = existingToml
    ? existingToml.replace(/\r\n/g, "\n").split("\n")
    : [];
  const hadAnyHallpass = lines.some(
    (l) =>
      /^\s*model_provider\s*=\s*"hallpass"\s*(?:#.*)?$/.test(l) ||
      /^\s*\[\s*model_providers\.hallpass(?:\.[^\]]+)?\s*\]\s*(?:#.*)?$/.test(l),
  );
  const kept = [];
  let skippingHallpass = false;
  for (const line of lines) {
    const header = line.match(TOML_HEADER_RE);
    if (header) {
      const name = header[2].trim();
      skippingHallpass =
        name === "model_providers.hallpass" ||
        name.startsWith("model_providers.hallpass.") ||
        (hadAnyHallpass && CODEX_HALLPASS_PROFILES.has(name));
    }
    if (!skippingHallpass) kept.push(line);
  }
  if (removeTopLevelProvider) {
    const firstHeaderIdx = kept.findIndex((l) => TOML_HEADER_RE.test(l));
    const limit = firstHeaderIdx === -1 ? kept.length : firstHeaderIdx;
    const hadHallpassProvider = kept
      .slice(0, limit)
      .some((l) => /^\s*model_provider\s*=\s*"hallpass"\s*(?:#.*)?$/.test(l));
    const filtered = [];
    for (let i = 0; i < kept.length; i++) {
      if (
        i < limit &&
        (/^\s*model_provider\s*=\s*"hallpass"\s*(?:#.*)?$/.test(kept[i]) ||
          (hadHallpassProvider && /^\s*model\s*=/.test(kept[i])) ||
          (hadHallpassProvider && /^\s*model_reasoning_effort\s*=/.test(kept[i])))
      ) {
        continue;
      }
      filtered.push(kept[i]);
    }
    while (filtered.length && filtered[filtered.length - 1].trim() === "")
      filtered.pop();
    return filtered.length ? filtered.join("\n") + "\n" : "";
  }
  return kept;
}

function codexCatalogSetting(apiBase) {
  return `model_catalog_url = ${tomlBasicString(apiBase.replace(/\/$/, "") + "/models")}`;
}

export function upsertCodexToml(
  existingToml,
  {
    model,
    apiBase,
    nodePath,
    helperPath,
    reasoningEffort = null,
    providerOnly = false,
  },
) {
  const kept = stripHallpassFromCodexToml(existingToml);
  const codexEff =
    reasoningEffort &&
    ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(
      reasoningEffort,
    )
      ? reasoningEffort
      : null;

  if (!providerOnly) {
    // Update or insert top-level `model`, `model_provider`, and optional `model_reasoning_effort` BEFORE the first `[section]` / `[[array]]`.
    const firstSectionIdx = kept.findIndex((l) => TOML_HEADER_RE.test(l));
    let limit = firstSectionIdx === -1 ? kept.length : firstSectionIdx;
    let sawModel = false;
    let sawProvider = false;
    let sawReasoning = false;
    for (let i = 0; i < limit; i++) {
      if (/^\s*model\s*=/.test(kept[i])) {
        kept[i] = `model = ${tomlBasicString(model)}`;
        sawModel = true;
      } else if (/^\s*model_provider\s*=/.test(kept[i])) {
        kept[i] = `model_provider = "hallpass"`;
        sawProvider = true;
      } else if (/^\s*model_reasoning_effort\s*=/.test(kept[i])) {
        if (codexEff) {
          kept[i] = `model_reasoning_effort = ${tomlBasicString(codexEff)}`;
          sawReasoning = true;
        } else {
          kept.splice(i, 1);
          i--;
          limit--;
        }
      }
    }
    const topInserts = [];
    if (!sawModel) topInserts.push(`model = ${tomlBasicString(model)}`);
    if (!sawProvider) topInserts.push(`model_provider = "hallpass"`);
    if (codexEff && !sawReasoning) {
      topInserts.push(`model_reasoning_effort = ${tomlBasicString(codexEff)}`);
    }
    if (topInserts.length) {
      kept.splice(
        0,
        0,
        ...topInserts,
        ...(kept.length && kept[0] !== "" ? [""] : []),
      );
    }
  }

  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  const block = [
    ...(kept.length ? [""] : []),
    "[model_providers.hallpass]",
    `name = "HallPass"`,
    `base_url = ${tomlBasicString(apiBase)}`,
    codexCatalogSetting(apiBase),
    `wire_api = "responses"`,
    `supports_websockets = false`,
    `requires_openai_auth = false`,
    "",
    "[model_providers.hallpass.auth]",
    `command = ${tomlBasicString(nodePath)}`,
    `args = [${tomlBasicString(helperPath)}, "codex"]`,
    `timeout_ms = 6000`,
    "",
  ];
  return [...kept, ...block].join("\n");
}

function buildCodexProfileToml({ model, reasoningEffort = null }) {
  const codexEff =
    reasoningEffort &&
    ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(
      reasoningEffort,
    )
      ? reasoningEffort
      : null;
  return (
    [
      `model_provider = "hallpass"`,
      `model = ${tomlBasicString(model)}`,
      ...(codexEff ? [`model_reasoning_effort = ${tomlBasicString(codexEff)}`] : []),
    ].join("\n") + "\n"
  );
}

const SHELL_START = "# >>> hallpass >>>";
const SHELL_END = "# <<< hallpass <<<";

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function shSingleQuote(value) {
  const str = String(value);
  if (hasControlChars(str)) {
    throw new Error(
      "Refusing to write control characters into shell configuration.",
    );
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function fishSingleQuote(value) {
  const str = String(value);
  if (hasControlChars(str)) {
    throw new Error(
      "Refusing to write control characters into fish configuration.",
    );
  }
  return `'${str.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export function upsertShellBlock(existingContent, envFilePath, isFish = false) {
  const stripped = (existingContent || "")
    .replace(new RegExp(`\\n?${SHELL_START}[\\s\\S]*?${SHELL_END}\\n?`, "g"), "\n")
    .trimEnd();
  const qPath = isFish
    ? fishSingleQuote(envFilePath)
    : shSingleQuote(envFilePath);
  const sourceLine = isFish
    ? `test -f ${qPath}; and source ${qPath} 2>/dev/null`
    : `[ -f ${qPath} ] && . ${qPath}`;
  const block = `${SHELL_START}\n${sourceLine}\n${SHELL_END}\n`;
  return stripped ? `${stripped}\n\n${block}` : block;
}

export function copyToClipboard(text) {
  const cmds =
    process.platform === "darwin"
      ? [["/usr/bin/pbcopy", []]]
      : process.platform === "win32"
        ? [
            [
              path.join(
                process.env.SystemRoot || "C:\\Windows",
                "System32",
                "clip.exe",
              ),
              [],
            ],
          ]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];
  for (const [cmd, args] of cmds) {
    const res = spawnSync(cmd, args, {
      input: text,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 3000,
    });
    if (res.status === 0) return true;
  }
  return false;
}

function buildClaudeModelPickerOptions(chosenClaude, models = [], existingOptions = []) {
  const seen = new Set();
  const options = [];
  const pushOption = (mObj) => {
    if (!mObj?.id || seen.has(mObj.id)) return;
    seen.add(mObj.id);
    const isClaude = mObj.provider === "Anthropic" || /^claude[-_]/i.test(mObj.id);
    options.push({
      model: mObj.id,
      label: `${mObj.name || mObj.id} (HallPass)`,
      description: isClaude
        ? "Anthropic model via HallPass"
        : `${mObj.provider || "Frontier"} model via HallPass`,
      ...(!isClaude ? { behavesAs: "claude-sonnet-4-6" } : {}),
    });
  };
  for (const prev of existingOptions) {
    if (prev && typeof prev.model === "string" && !seen.has(prev.model)) {
      seen.add(prev.model);
      options.push(prev);
    }
  }
  const msgModels = models.filter((m) => m.protocols?.includes("messages"));
  const chosenObj =
    msgModels.find((m) => m.id === chosenClaude) || { id: chosenClaude, name: chosenClaude };
  pushOption(chosenObj);
  for (const m of msgModels.slice(0, 6)) {
    if (options.length >= 6) break;
    pushOption(m);
  }
  return options;
}

const OPENCODE_MAX_INPUT_TOKENS = 250000;
const OPENCODE_DEFAULT_COMPACTION = Object.freeze({
  auto: true,
  background: true,
  buffer: "20%",
});
const OPENCODE_DEFAULT_MEDIA_IMAGE = Object.freeze({
  auto_resize: true,
  max_width: 1280,
  max_height: 1280,
  max_base64_bytes: 196608,
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isDefaultOpencodeCompaction(val) {
  if (!isPlainObject(val)) return false;
  const keys = Object.keys(val);
  return (
    keys.length === 3 &&
    val.auto === OPENCODE_DEFAULT_COMPACTION.auto &&
    val.background === OPENCODE_DEFAULT_COMPACTION.background &&
    val.buffer === OPENCODE_DEFAULT_COMPACTION.buffer
  );
}

function isDefaultOpencodeMedia(val) {
  if (!isPlainObject(val)) return false;
  const keys = Object.keys(val);
  if (keys.length !== 1 || keys[0] !== "image" || !isPlainObject(val.image)) {
    return false;
  }
  const img = val.image;
  const imgKeys = Object.keys(img);
  return (
    imgKeys.length === 4 &&
    img.auto_resize === OPENCODE_DEFAULT_MEDIA_IMAGE.auto_resize &&
    img.max_width === OPENCODE_DEFAULT_MEDIA_IMAGE.max_width &&
    img.max_height === OPENCODE_DEFAULT_MEDIA_IMAGE.max_height &&
    img.max_base64_bytes === OPENCODE_DEFAULT_MEDIA_IMAGE.max_base64_bytes
  );
}

function mergeOpencodeSafetyConfig(currentCfg = {}) {
  const curCompaction = isPlainObject(currentCfg?.compaction)
    ? currentCfg.compaction
    : null;
  const hasCustomBuffer =
    curCompaction &&
    (curCompaction.buffer !== undefined || curCompaction.reserved !== undefined);
  const compaction = {
    auto: OPENCODE_DEFAULT_COMPACTION.auto,
    background: OPENCODE_DEFAULT_COMPACTION.background,
    ...(hasCustomBuffer ? {} : { buffer: OPENCODE_DEFAULT_COMPACTION.buffer }),
    ...curCompaction,
  };
  const curMedia = isPlainObject(currentCfg?.media) ? currentCfg.media : null;
  const curImage = isPlainObject(curMedia?.image) ? curMedia.image : null;
  const media = {
    ...curMedia,
    image: {
      ...OPENCODE_DEFAULT_MEDIA_IMAGE,
      ...curImage,
    },
  };
  return { compaction, media };
}

function buildOpencodeModelEntry(m, { chosenModel, ocEffort, prevEntry = null } = {}) {
  const canReason = Boolean(m.reasoning || supportsReasoningId(m.id));
  const ctxLimit =
    Number.isInteger(m.contextLength) && m.contextLength > 0
      ? m.contextLength
      : Number.isInteger(prevEntry?.limit?.context) && prevEntry.limit.context > 0
        ? prevEntry.limit.context
        : 128000;
  const prevInput =
    Number.isInteger(prevEntry?.limit?.input) &&
    prevEntry.limit.input > 0 &&
    prevEntry.limit.input <= ctxLimit
      ? prevEntry.limit.input
      : null;
  const inputLimit =
    ctxLimit > OPENCODE_MAX_INPUT_TOKENS
      ? Math.min(prevInput ?? OPENCODE_MAX_INPUT_TOKENS, OPENCODE_MAX_INPUT_TOKENS)
      : prevInput;
  const hasCost =
    typeof m.inputPerMillion === "number" &&
    typeof m.outputPerMillion === "number";
  const costBlock = hasCost
    ? {
        input: m.inputPerMillion,
        output: m.outputPerMillion,
        ...(typeof m.cacheReadPerMillion === "number"
          ? { cache_read: m.cacheReadPerMillion }
          : {}),
        ...(typeof m.cacheWritePerMillion === "number"
          ? { cache_write: m.cacheWritePerMillion }
          : {}),
      }
    : prevEntry?.cost && typeof prevEntry.cost === "object"
      ? prevEntry.cost
      : null;
  return {
    name: m.name || prevEntry?.name || m.id,
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    ...(canReason ? { reasoning: true } : {}),
    limit: {
      context: ctxLimit,
      ...(inputLimit ? { input: inputLimit } : {}),
      output: 16384,
    },
    ...(costBlock ? { cost: costBlock } : {}),
    ...(canReason && ocEffort && m.id === chosenModel
      ? { options: { reasoningEffort: ocEffort } }
      : {}),
    ...(canReason
      ? {
          variants: {
            low: { reasoningEffort: "low" },
            medium: { reasoningEffort: "medium" },
            high: { reasoningEffort: "high" },
          },
        }
      : {}),
  };
}

function resolveShellRcTarget(homeDir, shell = "/bin/zsh") {
  const isFish = shell.includes("fish");
  if (isFish) {
    return {
      rcPath: path.join(homeDir, ".config", "fish", "config.fish"),
      isFish: true,
    };
  }
  if (shell.includes("bash")) {
    const bashrc = path.join(homeDir, ".bashrc");
    return { rcPath: bashrc, isFish: false };
  }
  return { rcPath: path.join(homeDir, ".zshrc"), isFish: false };
}

// Existing configuration can contain secrets under arbitrary fields, even in
// comments or provider URLs. Never serialize merged files into preview output.
function setupPreview(model) {
  return JSON.stringify({ exampleModel: model, credential: "hp_live_••••••••" }, null, 2);
}

export function configureAgent(
  agent,
  payload,
  {
    homeDir = os.homedir(),
    dryRun = false,
    nodePath = process.execPath,
    shell = process.env.SHELL || "/bin/zsh",
    reasoningEffort = null,
    mode = "default",
  } = {},
) {
  const effectiveMode = mode === "coexist" ? "coexist" : "default";
  const { token, apiBase, model, models = [] } = payload;
  const effectiveToken = dryRun ? "hp_live_••••••••" : token;
  const anthropicBase = apiBase.replace(/\/v1\/?$/, "");
  const rawEffort =
    typeof reasoningEffort === "string" &&
    VALID_REASONING_LEVELS.has(reasoningEffort.toLowerCase())
      ? reasoningEffort.toLowerCase()
      : null;
  const normEffort =
    rawEffort && rawEffort !== "auto" && rawEffort !== "none" ? rawEffort : null;

  if (agent === "claude-code") {
    const claudeModels = models.filter(
      (m) =>
        m.protocols?.includes("messages") &&
        (m.provider === "Anthropic" || /^claude[-_]/i.test(m.id)),
    );
    const chosenClaude =
      models.find((m) => m.id === model && m.protocols?.includes("messages"))
        ?.id ||
      claudeModels.find((m) => m.id === model)?.id ||
      claudeModels[0]?.id ||
      models.find((m) => m.protocols?.includes("messages"))?.id ||
      model;
    const defaultOpus = claudeModels.find((m) => /opus/i.test(m.id))?.id;
    const defaultSonnet = claudeModels.find((m) => /sonnet/i.test(m.id))?.id;
    const defaultHaiku = claudeModels.find((m) => /haiku/i.test(m.id))?.id;
    const mappedClaudeEffort =
      normEffort === "xhigh" || normEffort === "ultra"
        ? "max"
        : normEffort === "minimal"
          ? "low"
          : normEffort;
    const claudeEffort =
      mappedClaudeEffort &&
      ["low", "medium", "high", "max"].includes(mappedClaudeEffort) &&
      supportsReasoningId(chosenClaude)
        ? mappedClaudeEffort
        : null;

    const chosenClaudeObj =
      models.find((m) => m.id === chosenClaude) ||
      claudeModels.find((m) => m.id === chosenClaude) ||
      null;
    const claudeMaxOut = String(
      Number.isInteger(chosenClaudeObj?.maxOutputTokens) &&
        chosenClaudeObj.maxOutputTokens > 0
        ? Math.min(chosenClaudeObj.maxOutputTokens, 32768)
        : 8192,
    );

    const buildClaudeSettingsJson = (baseObj = {}) => {
      const nextEnv = {
        ...(baseObj.env && typeof baseObj.env === "object" ? baseObj.env : {}),
        ANTHROPIC_BASE_URL: anthropicBase,
        ANTHROPIC_AUTH_TOKEN: effectiveToken,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_MODEL: chosenClaude,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: claudeMaxOut,
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        ...(defaultOpus ? { ANTHROPIC_DEFAULT_OPUS_MODEL: defaultOpus } : {}),
        ...(defaultSonnet ? { ANTHROPIC_DEFAULT_SONNET_MODEL: defaultSonnet } : {}),
        ...(defaultHaiku ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: defaultHaiku } : {}),
      };
      delete nextEnv.CLAUDE_CODE_EFFORT_LEVEL;
      const pickerOpts =
        models.length > 2
          ? buildClaudeModelPickerOptions(
              chosenClaude,
              models,
              baseObj.modelPicker?.options || [],
            )
          : null;
      const next = {
        ...baseObj,
        ...(claudeEffort ? { effortLevel: claudeEffort } : {}),
        ...(pickerOpts
          ? {
              modelPicker: {
                replaceBuiltInOptions: false,
                options: pickerOpts,
              },
            }
          : {}),
        env: nextEnv,
      };
      if (!claudeEffort && Object.hasOwn(next, "effortLevel")) {
        delete next.effortLevel;
      }
      return JSON.stringify(next, null, 2) + "\n";
    };

    if (effectiveMode === "coexist") {
      const sideSettingsPath = path.join(
        hallpassDir(homeDir),
        "claude-settings.json",
      );
      const existingSide = readJsonSafe(sideSettingsPath);
      const content = buildClaudeSettingsJson(existingSide);
      if (!dryRun) {
        storeCredential(
          "claude-code",
          { token, apiBase, model: chosenClaude, reasoning: claudeEffort, mode: "coexist" },
          { homeDir },
        );
        writePrivateFile(sideSettingsPath, content, 0o600);
        const realClaude = resolveRealBinary("claude", process.env, homeDir);
        const shimPath = writeShimScript(homeDir, "claude-hp", [
          `case "\${1:-}" in ${claudeSessionCommands.join("|")}) exec ${shSingleQuote(realClaude)} "$@" ;; esac`,
          `case "\${1:-}:\${2:-}" in --bg:--exec|--background:--exec) exec ${shSingleQuote(realClaude)} "$@" ;; esac`,
          `exec ${shSingleQuote(realClaude)} --settings ${shSingleQuote(sideSettingsPath)} "$@"`,
        ]);
        const displayShimPath =
          shimPath ===
          path.join(path.resolve(homeDir), ".config", "hallpass", "bin", "claude-hp")
            ? "~/.config/hallpass/bin/claude-hp"
            : shimPath;
        return {
          agent,
          mode: "coexist",
          appliedModel: chosenClaude,
          appliedReasoning: claudeEffort,
          files: [sideSettingsPath, shimPath],
          backup: null,
          launchCommand: `${shSingleQuote(shimPath)}`,
          nextStep: [
            `Resume an interrupted session right away: \`npx hallpassai run claude --continue\``,
            `Launch a HallPass Claude session anytime: \`${displayShimPath}\` (or \`npx hallpassai run claude\`)`,
            `Plain \`claude\` stays on your existing subscription (\`~/.claude/settings.json\` untouched).`,
          ].join("\n  "),
        };
      }
      return {
        agent,
        mode: "coexist",
        appliedModel: chosenClaude,
        appliedReasoning: claudeEffort,
        files: [sideSettingsPath],
        preview: setupPreview(chosenClaude),
      };
    }

    const settingsPath = path.join(homeDir, ".claude", "settings.json");
    const current = readJsonSafe(settingsPath);
    const wasManagedByHallpass = Boolean(
      current?.env?.ANTHROPIC_BASE_URL && current?.env?.ANTHROPIC_AUTH_TOKEN,
    );
    const hasNonHallpassClaudeKeys = (() => {
      const probe = structuredClone(current);
      if (wasManagedByHallpass) {
        delete probe.effortLevel;
        delete probe.modelPicker;
      }
      if (probe.env && typeof probe.env === "object") {
        delete probe.env.ANTHROPIC_BASE_URL;
        delete probe.env.ANTHROPIC_AUTH_TOKEN;
        delete probe.env.ANTHROPIC_MODEL;
        delete probe.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
        delete probe.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
        delete probe.env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
        delete probe.env.CLAUDE_CODE_EFFORT_LEVEL;
        if (probe.env.ANTHROPIC_API_KEY === "") delete probe.env.ANTHROPIC_API_KEY;
        delete probe.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
        delete probe.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
        if (!Object.keys(probe.env).length) delete probe.env;
      }
      return Object.keys(probe).length > 0;
    })();
    const content = buildClaudeSettingsJson(current);
    if (!dryRun) {
      if (!wasManagedByHallpass) {
        savePreviousAgentState(
          "claude-code",
          {
            existed: fs.existsSync(settingsPath),
            hadEffortLevel: Object.hasOwn(current, "effortLevel"),
            effortLevel: current.effortLevel ?? null,
            hadModelPicker: Object.hasOwn(current, "modelPicker"),
            modelPicker: current.modelPicker ?? null,
            envKeys: {
              ANTHROPIC_BASE_URL: current?.env?.ANTHROPIC_BASE_URL ?? null,
              ANTHROPIC_AUTH_TOKEN: current?.env?.ANTHROPIC_AUTH_TOKEN ?? null,
              ANTHROPIC_API_KEY: current?.env?.ANTHROPIC_API_KEY ?? null,
              ANTHROPIC_MODEL: current?.env?.ANTHROPIC_MODEL ?? null,
              ANTHROPIC_DEFAULT_OPUS_MODEL:
                current?.env?.ANTHROPIC_DEFAULT_OPUS_MODEL ?? null,
              ANTHROPIC_DEFAULT_SONNET_MODEL:
                current?.env?.ANTHROPIC_DEFAULT_SONNET_MODEL ?? null,
              ANTHROPIC_DEFAULT_HAIKU_MODEL:
                current?.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? null,
              CLAUDE_CODE_EFFORT_LEVEL:
                current?.env?.CLAUDE_CODE_EFFORT_LEVEL ?? null,
              CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY:
                current?.env?.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ?? null,
              CLAUDE_CODE_MAX_OUTPUT_TOKENS:
                current?.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null,
            },
          },
          homeDir,
        );
      }
      storeCredential(
        "claude-code",
        { token, apiBase, model: chosenClaude, reasoning: claudeEffort, mode: "default" },
        { homeDir },
      );
      const backup = hasNonHallpassClaudeKeys
        ? backupOnce(settingsPath, { secret: true })
        : null;
      writePrivateFile(settingsPath, content, 0o600);
      // Clean up any stale coexist sidecar/shim from an earlier install so old keys never linger.
      const staleSide = path.join(hallpassDir(homeDir), "claude-settings.json");
      const staleShim = path.join(hallpassDir(homeDir), "bin", "claude-hp");
      for (const stale of [staleSide, staleShim]) {
        if (fs.existsSync(stale)) {
          try {
            assertNotSymlink(stale);
            fs.unlinkSync(stale);
          } catch {}
        }
      }
      return {
        agent,
        mode: "default",
        appliedModel: chosenClaude,
        appliedReasoning: claudeEffort,
        files: [settingsPath],
        backup,
        launchCommand: "claude",
        nextStep:
          "Run `claude` in this terminal (switch models & effort anytime with `/model` and `/effort`).",
      };
    }
    return {
      agent,
      mode: "default",
      appliedModel: chosenClaude,
      appliedReasoning: claudeEffort,
      files: [settingsPath],
      preview: setupPreview(chosenClaude),
    };
  }

  if (agent === "codex") {
    const codexDir = resolveCodexDir(homeDir);
    const configPath = path.join(codexDir, "config.toml");
    assertNotSymlink(configPath);
    const existing = fs.existsSync(configPath)
      ? restoreLegacyCodexSearch(fs.readFileSync(configPath, "utf8"), readPreviousState(homeDir).codex)
      : "";
    const helperPath = helperScriptPath(homeDir);
    const openAiResponses = models.filter(
      (m) =>
        m.protocols?.includes("responses") &&
        (m.provider === "OpenAI" || /^(?:gpt-|openai-gpt-|o[134]|codex)/i.test(m.id)),
    );
    const compatible =
      models.find((m) => m.id === model && m.protocols?.includes("responses"))
        ?.id ||
      openAiResponses[0]?.id ||
      models.find((m) => m.protocols?.includes("responses"))?.id ||
      model;
    const isGpt6 = /^gpt-6/i.test(compatible);
    const rawCodexEff =
      rawEffort === "none"
        ? "none"
        : normEffort && ["minimal", "low", "medium", "high", "xhigh"].includes(normEffort)
          ? normEffort
          : normEffort === "max" || normEffort === "ultra"
            ? isGpt6
              ? normEffort
              : "xhigh"
            : null;
    const codexEffort =
      rawCodexEff && supportsReasoningId(compatible) ? rawCodexEff : null;

    if (effectiveMode === "coexist") {
      const profilePath = path.join(codexDir, "hallpass.config.toml");
      const content = upsertCodexToml(existing, {
        model: compatible,
        apiBase,
        nodePath,
        helperPath,
        reasoningEffort: codexEffort,
        providerOnly: true,
      });
      const profileContent = buildCodexProfileToml({
        model: compatible,
        reasoningEffort: codexEffort,
      });
      if (!dryRun) {
        storeCredential(
          "codex",
          { token, apiBase, model: compatible, reasoning: codexEffort, mode: "coexist" },
          { homeDir },
        );
        writePrivateFile(configPath, content, 0o600);
        writePrivateFile(profilePath, profileContent, 0o600);
        retireLegacyCodexSearch(homeDir);
        const realCodex = resolveRealBinary("codex", process.env, homeDir);
        const shimPath = writeShimScript(homeDir, "codex-hp", [
          `exec ${shSingleQuote(realCodex)} -p hallpass "$@"`,
        ]);
        return {
          agent,
          mode: "coexist",
          appliedModel: compatible,
          appliedReasoning: codexEffort,
          files: [configPath, profilePath, helperPath, shimPath],
          backup: null,
          launchCommand: "codex -p hallpass",
          nextStep:
            "Run `codex -p hallpass` (plain `codex` keeps your existing OpenAI/ChatGPT login).",
        };
      }
      return {
        agent,
        mode: "coexist",
        appliedModel: compatible,
        appliedReasoning: codexEffort,
        files: [configPath, profilePath],
        preview: setupPreview(compatible),
      };
    }

    const content = upsertCodexToml(existing, {
      model: compatible,
      apiBase,
      nodePath,
      helperPath,
      reasoningEffort: codexEffort,
      providerOnly: false,
    });
    if (!dryRun) {
      const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
      const firstHeader = lines.findIndex((l) => TOML_HEADER_RE.test(l));
      const rootLines = lines.slice(0, firstHeader === -1 ? lines.length : firstHeader);
      const hadHallpass = rootLines.some((l) =>
        /^\s*model_provider\s*=\s*"hallpass"/.test(l),
      );
      if (!hadHallpass) {
        const findRoot = (re) => rootLines.find((l) => re.test(l)) ?? null;
        savePreviousAgentState(
          "codex",
          {
            existed: fs.existsSync(configPath),
            modelLine: findRoot(/^\s*model\s*=/),
            providerLine: findRoot(/^\s*model_provider\s*=/),
            reasoningLine: findRoot(/^\s*model_reasoning_effort\s*=/),
          },
          homeDir,
        );
      }
      storeCredential(
        "codex",
        { token, apiBase, model: compatible, reasoning: codexEffort, mode: "default" },
        { homeDir },
      );
      const nonHallpassToml = existing
        ? stripHallpassFromCodexToml(existing, { removeTopLevelProvider: true }).trim()
        : "";
      const backup = nonHallpassToml
        ? backupOnce(configPath, { secret: true })
        : null;
      writePrivateFile(configPath, content, 0o600);
      retireLegacyCodexSearch(homeDir);
      return {
        agent,
        mode: "default",
        appliedModel: compatible,
        appliedReasoning: codexEffort,
        files: [configPath, helperPath],
        backup,
        launchCommand: "codex",
        nextStep:
          'Run `codex` (switch models with `/model` or override reasoning with `codex -c model_reasoning_effort="high"`).',
      };
    }
    return {
      agent,
      mode: "default",
      appliedModel: compatible,
      appliedReasoning: codexEffort,
      files: [configPath],
      preview: setupPreview(compatible),
    };
  }

  if (agent === "opencode") {
    const { configDir, dataDir } = resolveOpencodeDirs(homeDir);
    const configPath = path.join(configDir, "opencode.json");
    const authPath = path.join(dataDir, "auth.json");
    const currentCfg = readJsonSafe(configPath);
    const existingModels =
      currentCfg.provider?.hallpass?.models &&
      typeof currentCfg.provider.hallpass.models === "object"
        ? currentCfg.provider.hallpass.models
        : {};

    const chatModels = models.filter((m) =>
      m.protocols?.includes("chat/completions"),
    );
    const chosenModel =
      chatModels.find((m) => m.id === model)?.id ||
      chatModels[0]?.id ||
      model;
    const mappedOcEff =
      normEffort && ["low", "medium", "high"].includes(normEffort)
        ? normEffort
        : normEffort === "max" || normEffort === "xhigh" || normEffort === "ultra"
          ? "high"
          : normEffort === "minimal"
            ? "low"
            : null;
    const chosenSupportsReasoning = Boolean(
      chatModels.find((m) => m.id === chosenModel)?.reasoning ||
        supportsReasoningId(chosenModel),
    );
    const ocEffort = chosenSupportsReasoning ? mappedOcEff : null;
    const modelEntries = Object.create(null);
    if (chatModels.length <= 1) {
      for (const [k, v] of Object.entries(existingModels)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        if (v && typeof v === "object") {
          const clone = { ...v };
          delete clone.options;
          modelEntries[k] = clone;
        }
      }
    }
    for (const m of chatModels.length
      ? chatModels
      : [{ id: chosenModel, name: chosenModel }]) {
      if (
        m.id === "__proto__" ||
        m.id === "constructor" ||
        m.id === "prototype"
      )
        continue;
      modelEntries[m.id] = buildOpencodeModelEntry(m, {
        chosenModel,
        ocEffort,
        prevEntry: modelEntries[m.id],
      });
    }

    const preserveExistingRootModel =
      effectiveMode === "coexist" &&
      typeof currentCfg.model === "string" &&
      !currentCfg.model.startsWith("hallpass/");

    const { compaction, media } = mergeOpencodeSafetyConfig(currentCfg);
    const nextCfg = {
      $schema: currentCfg.$schema || "https://opencode.ai/config.json",
      ...currentCfg,
      compaction,
      media,
      ...(effectiveMode === "default"
        ? { model: `hallpass/${chosenModel}` }
        : preserveExistingRootModel
          ? { model: currentCfg.model }
          : {}),
      provider: {
        ...(currentCfg.provider && typeof currentCfg.provider === "object"
          ? currentCfg.provider
          : {}),
        hallpass: {
          npm: "@ai-sdk/openai-compatible",
          name: "HallPass",
          options: {
            baseURL: apiBase,
            timeout: 300000,
          },
          models: modelEntries,
        },
      },
    };
    if (effectiveMode === "coexist" && !preserveExistingRootModel) {
      delete nextCfg.model;
    }
    const cfgContent = JSON.stringify(nextCfg, null, 2) + "\n";

    const currentAuth = readJsonSafe(authPath);
    const nextAuth = {
      ...currentAuth,
      hallpass: {
        type: "api",
        key: effectiveToken,
      },
    };
    const authContent = JSON.stringify(nextAuth, null, 2) + "\n";

    if (!dryRun) {
      savePreviousAgentState(
        "opencode",
        {
          existed: fs.existsSync(configPath),
          previousModel:
            typeof currentCfg.model === "string" &&
            !currentCfg.model.startsWith("hallpass/")
              ? currentCfg.model
              : null,
          hadCompaction: Object.hasOwn(currentCfg, "compaction"),
          previousCompaction: currentCfg.compaction ?? null,
          hadMedia: Object.hasOwn(currentCfg, "media"),
          previousMedia: currentCfg.media ?? null,
        },
        homeDir,
      );
      storeCredential(
        "opencode",
        { token, apiBase, model: chosenModel, reasoning: ocEffort, mode: effectiveMode },
        { homeDir },
      );
      const hasOtherProvider = Boolean(
        Object.keys(currentCfg).some((k) => {
          if (["$schema", "model", "provider"].includes(k)) return false;
          if (k === "compaction" && isDefaultOpencodeCompaction(currentCfg.compaction)) {
            return false;
          }
          if (k === "media" && isDefaultOpencodeMedia(currentCfg.media)) {
            return false;
          }
          return true;
        }) ||
          Object.keys(currentCfg.provider || {}).some((p) => p !== "hallpass") ||
          (typeof currentCfg.model === "string" && !currentCfg.model.startsWith("hallpass/")),
      );
      const hasOtherAuth = Object.keys(currentAuth).some((k) => k !== "hallpass");
      const backup = hasOtherProvider ? backupOnce(configPath, { secret: true }) : null;
      if (hasOtherAuth) backupOnce(authPath, { secret: true });
      writePrivateFile(configPath, cfgContent, 0o600);
      writePrivateFile(authPath, authContent, 0o600);
      return {
        agent,
        mode: effectiveMode,
        appliedModel: chosenModel,
        appliedReasoning: ocEffort,
        files: [configPath, authPath],
        backup,
        launchCommand:
          effectiveMode === "coexist"
            ? `opencode -m hallpass/${chosenModel}`
            : "opencode",
        nextStep:
          effectiveMode === "coexist"
            ? `Run \`opencode -m hallpass/${chosenModel}\` or pick any HallPass model in \`/models\`.`
            : "Run `opencode` in this terminal (switch models with `/models` or variant with `Ctrl+T`).",
      };
    }
    return {
      agent,
      mode: effectiveMode,
      appliedModel: chosenModel,
      appliedReasoning: ocEffort,
      files: [configPath, authPath],
      preview: setupPreview(chosenModel),
    };
  }

  if (agent === "copilot") {
    const dir = hallpassDir(homeDir);
    const envPath = path.join(dir, "copilot.env");
    const chosenObj =
      models.find(
        (m) =>
          m.id === model &&
          (m.protocols?.includes("responses") ||
            m.protocols?.includes("chat/completions")),
      ) ||
      models.find((m) => m.protocols?.includes("chat/completions")) ||
      models.find((m) => m.protocols?.includes("responses")) ||
      null;
    const chosenModel = chosenObj?.id || model;
    const useResponsesWire = copilotResponses(chosenObj);
    const copilotMaxOut = String(
      Number.isInteger(chosenObj?.maxOutputTokens) &&
        chosenObj.maxOutputTokens > 0
        ? Math.min(chosenObj.maxOutputTokens, 32768)
        : 8192,
    );
    const { rcPath, isFish } = resolveShellRcTarget(homeDir, shell);
    let envContent = [
      `# HallPass configuration for GitHub Copilot CLI`,
      `export COPILOT_OFFLINE='true'`,
      `export COPILOT_PROVIDER_TYPE='openai'`,
      `export COPILOT_PROVIDER_WIRE_API=${shSingleQuote(useResponsesWire ? "responses" : "completions")}`,
      `export COPILOT_PROVIDER_BASE_URL=${shSingleQuote(apiBase)}`,
      `export COPILOT_PROVIDER_API_KEY=${shSingleQuote(effectiveToken)}`,
      `export COPILOT_MODEL=${shSingleQuote(chosenModel)}`,
      `export COPILOT_PROVIDER_MAX_OUTPUT_TOKENS=${shSingleQuote(copilotMaxOut)}`,
      `export COPILOT_PROVIDER_VISION='true'`,
      `export COPILOT_PROVIDER_HEADERS='X-Client-Name: copilot'`,
      "",
    ].join("\n");
    const fishEnvPath = path.join(dir, "copilot.fish");
    let fishEnvContent = [
      `# HallPass configuration for GitHub Copilot CLI (fish)`,
      `set -gx COPILOT_OFFLINE 'true'`,
      `set -gx COPILOT_PROVIDER_TYPE 'openai'`,
      `set -gx COPILOT_PROVIDER_WIRE_API ${fishSingleQuote(useResponsesWire ? "responses" : "completions")}`,
      `set -gx COPILOT_PROVIDER_BASE_URL ${fishSingleQuote(apiBase)}`,
      `set -gx COPILOT_PROVIDER_API_KEY ${fishSingleQuote(effectiveToken)}`,
      `set -gx COPILOT_MODEL ${fishSingleQuote(chosenModel)}`,
      `set -gx COPILOT_PROVIDER_MAX_OUTPUT_TOKENS ${fishSingleQuote(copilotMaxOut)}`,
      `set -gx COPILOT_PROVIDER_VISION 'true'`,
      `set -gx COPILOT_PROVIDER_HEADERS 'X-Client-Name: copilot'`,
      "",
    ].join("\n");

    const catalogFile = copilotCatalogPath(homeDir);
    if (!dryRun && fs.existsSync(catalogFile)) {
      const rows = updateCopilotCatalog(catalogFile, { token, apiBase }, [chosenObj || { id: chosenModel }]);
      const selected = rows.find((m) => m.id === chosenModel);
      envContent = copilotPickerEnv(envContent, catalogFile, selected, false);
      fishEnvContent = copilotPickerEnv(fishEnvContent, catalogFile, selected, true);
    }

    if (effectiveMode === "coexist") {
      if (!dryRun) {
        storeCredential(
          "copilot",
          { token, apiBase, model: chosenModel, mode: "coexist" },
          { homeDir },
        );
        writePrivateFile(envPath, envContent, 0o600);
        const realCopilot = resolveRealBinary("copilot", process.env, homeDir);
        const shimPath = writeShimScript(homeDir, "copilot-hp", [
          `. ${shSingleQuote(envPath)}`,
          `exec ${shSingleQuote(realCopilot)} "$@"`,
        ]);
        return {
          agent,
          mode: "coexist",
          appliedModel: chosenModel,
          appliedReasoning: null,
          files: [envPath, shimPath],
          backup: null,
          launchCommand: `${shSingleQuote(shimPath)}`,
          nextStep: `Run \`${shimPath}\` or \`npx hallpassai run copilot\` (plain \`copilot\` keeps your GitHub Copilot login).`,
        };
      }
      return {
        agent,
        mode: "coexist",
        appliedModel: chosenModel,
        appliedReasoning: null,
        files: [envPath],
        preview: setupPreview(chosenModel),
      };
    }

    assertNotSymlink(rcPath);
    const existingRc = fs.existsSync(rcPath)
      ? fs.readFileSync(rcPath, "utf8")
      : "";
    const activeEnvPath = isFish ? fishEnvPath : envPath;
    const nextRc = upsertShellBlock(existingRc, activeEnvPath, isFish);

    if (!dryRun) {
      storeCredential(
        "copilot",
        { token, apiBase, model: chosenModel, mode: "default" },
        { homeDir },
      );
      writePrivateFile(envPath, envContent, 0o600);
      if (isFish) writePrivateFile(fishEnvPath, fishEnvContent, 0o600);
      const nonHallpassRc = existingRc
        .replace(new RegExp(`\\n?${SHELL_START}[\\s\\S]*?${SHELL_END}\\n?`, "g"), "")
        .trim();
      const backup = nonHallpassRc ? backupOnce(rcPath) : null;
      const rcMode = fs.existsSync(rcPath)
        ? fs.statSync(rcPath).mode & 0o777 || 0o644
        : 0o644;
      writePrivateFile(rcPath, nextRc, rcMode);
      const extraFiles = isFish ? [fishEnvPath] : [];
      if (process.platform === "darwin" && shell.includes("bash")) {
        const bp = path.join(homeDir, ".bash_profile");
        if (fs.existsSync(bp)) {
          assertNotSymlink(bp);
          const rawBp = fs.readFileSync(bp, "utf8");
          writePrivateFile(bp, upsertShellBlock(rawBp, envPath, false), 0o644);
          extraFiles.push(bp);
        }
      }
      return {
        agent,
        mode: "default",
        appliedModel: chosenModel,
        appliedReasoning: null,
        files: [envPath, rcPath, ...extraFiles],
        backup,
        launchCommand: isFish
          ? `source ${fishSingleQuote(fishEnvPath)}; and copilot`
          : `source ${shSingleQuote(envPath)} && copilot`,
        nextStep: isFish
          ? `Run \`source ${fishSingleQuote(fishEnvPath)}; and copilot\` in this terminal (new terminals load it automatically).`
          : `Run \`source ${shSingleQuote(envPath)} && copilot\` in this terminal (new terminals load it automatically).`,
      };
    }
    return {
      agent,
      mode: "default",
      appliedModel: chosenModel,
      appliedReasoning: null,
      files: [envPath, rcPath],
      preview: setupPreview(chosenModel),
    };
  }

  if (agent === "cline") {
    const clineDir = resolveClineDir(homeDir);
    const providersPath = path.join(clineDir, "data", "settings", "providers.json");
    const chosenObj =
      models.find((m) => m.id === model && m.protocols?.includes("chat/completions")) ||
      models.find((m) => m.protocols?.includes("chat/completions")) ||
      null;
    const chosenModel = chosenObj?.id || model;
    const clineThinking =
      reasoningEffort && ["none", "low", "medium", "high", "xhigh"].includes(reasoningEffort)
        ? reasoningEffort
        : reasoningEffort === "max" || reasoningEffort === "ultra"
          ? "xhigh"
          : reasoningEffort === "minimal"
            ? "low"
            : null;
    const currentCfg = readJsonSafe(providersPath);
    const curOpenAi = currentCfg?.providers?.["openai-compatible"];
    const wasHallpass =
      typeof curOpenAi?.settings?.baseUrl === "string" &&
      /hallpassai\.com/i.test(curOpenAi.settings.baseUrl);
    const nextCfg = {
      ...currentCfg,
      version: currentCfg.version || 1,
      lastUsedProvider: "openai-compatible",
      modes:
        currentCfg.modes && typeof currentCfg.modes === "object"
          ? currentCfg.modes
          : {},
      providers: {
        ...(currentCfg.providers && typeof currentCfg.providers === "object"
          ? currentCfg.providers
          : {}),
        "openai-compatible": {
          ...(curOpenAi && typeof curOpenAi === "object" ? curOpenAi : {}),
          settings: {
            ...(curOpenAi?.settings && typeof curOpenAi.settings === "object"
              ? curOpenAi.settings
              : {}),
            provider: "openai-compatible",
            apiKey: effectiveToken,
            model: chosenModel,
            baseUrl: apiBase,
          },
          updatedAt: new Date().toISOString(),
          tokenSource: "manual",
        },
      },
    };
    const cfgContent = JSON.stringify(nextCfg, null, 2) + "\n";

    if (!dryRun) {
      if (effectiveMode === "default" && !wasHallpass) {
        savePreviousAgentState(
          "cline",
          {
            existed: fs.existsSync(providersPath),
            previousLastUsedProvider: currentCfg.lastUsedProvider ?? null,
            previousOpenAiCompatible: curOpenAi ?? null,
          },
          homeDir,
        );
      }
      storeCredential(
        "cline",
        {
          token,
          apiBase,
          model: chosenModel,
          reasoning: clineThinking,
          mode: effectiveMode,
        },
        { homeDir },
      );
      const hasOtherConfig = Boolean(
        fs.existsSync(providersPath) &&
          ((currentCfg.lastUsedProvider &&
            currentCfg.lastUsedProvider !== "openai-compatible") ||
            (curOpenAi?.settings?.apiKey && !wasHallpass)),
      );
      const backup = hasOtherConfig ? backupOnce(providersPath, { secret: true }) : null;
      writePrivateFile(providersPath, cfgContent, 0o600);
      return {
        agent,
        mode: effectiveMode,
        appliedModel: chosenModel,
        appliedReasoning: clineThinking,
        files: [providersPath],
        backup,
        launchCommand: clineThinking ? `cline --thinking ${clineThinking}` : "cline",
        nextStep: clineThinking
          ? `Run \`cline --thinking ${clineThinking}\` in this terminal (or \`npx hallpassai run cline ${chosenModel}\`).`
          : `Run \`cline\` in this terminal (or \`npx hallpassai run cline ${chosenModel}\`).`,
      };
    }
    return {
      agent,
      mode: effectiveMode,
      appliedModel: chosenModel,
      appliedReasoning: clineThinking,
      files: [providersPath],
      preview: setupPreview(chosenModel),
    };
  }

  if (agent === "cursor") {
    const chosenModel =
      models.find(
        (m) => m.id === model && m.protocols?.includes("chat/completions"),
      )?.id ||
      models.find((m) => m.protocols?.includes("chat/completions"))?.id ||
      model;
    if (!dryRun) {
      storeCredential(
        "cursor",
        { token, apiBase, model: chosenModel, mode: "default" },
        { homeDir },
      );
    }
    return {
      agent,
      mode: "default",
      appliedModel: chosenModel,
      appliedReasoning: null,
      files: [],
      cursorValues: {
        apiKey: effectiveToken,
        baseUrl: apiBase,
        model: chosenModel,
      },
      nextStep:
        "In Cursor → Settings → Models, save the HallPass base URL first, then enable the OpenAI API key and select the model in chat.",
    };
  }

  throw new Error(`Unsupported agent: ${agent}`);
}

function claudePickerSettingsPath(entry, homeDir) {
  return entry?.mode === "coexist"
    ? path.join(hallpassDir(homeDir), "claude-settings.json")
    : path.join(homeDir, ".claude", "settings.json");
}

function copilotResponses(model) {
  const protocols = model?.protocols || [];
  if (protocols.length && !protocols.includes("responses")) return false;
  if (protocols.length && !protocols.includes("chat/completions")) return true;
  return model?.provider === "OpenAI" || /^(?:gpt-[56]|o[134]|codex)/i.test(model?.id || "");
}

function copilotCatalogPath(homeDir) {
  return path.join(hallpassDir(homeDir), "copilot-providers.json");
}

// Copilot gives an explicitly selected providers file precedence over legacy BYOK env vars.
// Scope it to HallPass sessions so a coexist install keeps its native GitHub login.
function updateCopilotCatalog(file, entry, models) {
  const catalog = readJsonSafe(file);
  catalog.models ||= [];
  const hallpassProviders = ["hallpass", "hallpass-responses"];
  const saved = catalog.models.filter((m) => hallpassProviders.includes(m.provider));
  for (const model of models) {
    const existing = saved.find((m) => m.id === model.id);
    const row = existing || { id: model.id };
    if (!existing || model.protocols?.length) {
      row.provider = copilotResponses(model) ? "hallpass-responses" : "hallpass";
    }
    row.name = model.name || row.name || model.id;
    if (model.contextLength) row.maxContextWindowTokens = model.contextLength;
    if (model.maxOutputTokens) row.maxOutputTokens = model.maxOutputTokens;
    row.capabilities ||= { supports: { vision: true } };
    if (!existing) {
      catalog.models.push(row);
      saved.push(row);
    }
  }
  catalog.providers = (catalog.providers || []).filter((p) => !hallpassProviders.includes(p.name));
  for (const name of new Set(saved.map((m) => m.provider))) {
    catalog.providers.push({
      name, type: "openai", baseUrl: entry.apiBase, apiKey: entry.token,
      wireApi: name === "hallpass-responses" ? "responses" : "completions",
      headers: { "X-Client-Name": "copilot" },
    });
  }
  writePrivateFile(file, JSON.stringify(catalog, null, 2) + "\n", 0o600);
  return saved;
}

function copilotPickerEnv(content, file, model, fish) {
  const quote = fish ? fishSingleQuote : shSingleQuote;
  const prefix = fish ? "set -gx " : "export ";
  const sep = fish ? " " : "=";
  const lines = content.trimEnd().split("\n").filter((line) =>
    !line.startsWith(prefix + "COPILOT_PROVIDERS_CONFIG" + sep) &&
    !line.startsWith(prefix + "COPILOT_MODEL" + sep));
  return [...lines, prefix + "COPILOT_PROVIDERS_CONFIG" + sep + quote(file),
    prefix + "COPILOT_MODEL" + sep + quote(model.provider + "/" + model.id), ""].join("\n");
}

export function addModelToAgent(
  agent,
  modelId,
  { homeDir = os.homedir(), catalogModels = [] } = {},
) {
  const creds = readStoredCredentials(homeDir);
  const entry = creds.keys?.[agent];
  if (!entry?.token || !entry?.apiBase) {
    throw new Error(
      `${agent} is not configured yet. Pair it first at https://app.hallpassai.com/start.html#connect`,
    );
  }
  const mObj = catalogModels.find((m) => m.id === modelId) || {
    id: modelId,
    name: modelId,
    provider: "HallPass",
    protocols: ["messages", "responses", "chat/completions"],
    reasoning: supportsReasoningId(modelId),
  };

  if (entry.paused) {
    throw new Error(`${agent} is paused. Run \`npx hallpassai resume ${agent}\` first.`);
  }

  if (agent === "claude-code") {
    const targetPath = claudePickerSettingsPath(entry, homeDir);
    const cur = readJsonSafe(targetPath);
    const existingOpts = Array.isArray(cur.modelPicker?.options)
      ? cur.modelPicker.options.filter((o) => o?.model !== modelId)
      : [];
    const isClaude = mObj.provider === "Anthropic" || /^claude[-_]/i.test(modelId);
    const nextOpts = [
      ...existingOpts,
      {
        model: modelId,
        label: `${mObj.name || modelId} (HallPass)`,
        description: isClaude
          ? "Anthropic model via HallPass"
          : `${mObj.provider || "Frontier"} model via HallPass`,
        ...(!isClaude ? { behavesAs: "claude-sonnet-4-6" } : {}),
      },
    ];
    cur.modelPicker = {
      replaceBuiltInOptions: Boolean(cur.modelPicker?.replaceBuiltInOptions),
      options: nextOpts,
    };
    writePrivateFile(targetPath, JSON.stringify(cur, null, 2) + "\n", 0o600);
    return {
      agent, model: modelId, files: [targetPath],
      hint: `Choose ${mObj.name || modelId} (HallPass) in /model.\n          To start a new session with this model, run\n          npx hallpassai run claude ${modelId}`,
    };
  }

  if (agent === "opencode") {
    const { configDir } = resolveOpencodeDirs(homeDir);
    const cfgPath = path.join(configDir, "opencode.json");
    const cur = readJsonSafe(cfgPath);
    cur.provider ||= {};
    cur.provider.hallpass ||= {
      npm: "@ai-sdk/openai-compatible",
      name: "HallPass",
      options: { baseURL: entry.apiBase },
      models: {},
    };
    cur.provider.hallpass.models ||= {};
    cur.provider.hallpass.models[modelId] = buildOpencodeModelEntry(mObj, {
      chosenModel: entry.model,
      ocEffort: entry.reasoning || null,
      prevEntry: cur.provider.hallpass.models[modelId],
    });
    writePrivateFile(cfgPath, JSON.stringify(cur, null, 2) + "\n", 0o600);
    return { agent, model: modelId, files: [cfgPath], hint: `Run \`opencode -m hallpass/${modelId}\` or select in \`/models\`.` };
  }

  if (agent === "codex") {
    const file = path.join(resolveCodexDir(homeDir), "config.toml");
    assertNotSymlink(file);
    const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const lines = raw.split(/\r?\n/);
    const start = lines.findIndex((line) => line.match(TOML_HEADER_RE)?.[2].trim() === "model_providers.hallpass");
    if (start < 0) throw new Error("Run `npx hallpassai setup codex` to restore the HallPass provider.");
    let end = start + 1;
    while (end < lines.length && !TOML_HEADER_RE.test(lines[end])) end++;
    const setting = codexCatalogSetting(entry.apiBase);
    const idx = lines.slice(start + 1, end).findIndex((line) => /^\s*model_catalog_url\s*=/.test(line));
    const files = [];
    if (idx < 0 || lines[start + 1 + idx] !== setting) {
      if (idx < 0) lines.splice(start + 1, 0, setting);
      else lines[start + 1 + idx] = setting;
      writePrivateFile(file, lines.join(raw.includes("\r\n") ? "\r\n" : "\n"), 0o600);
      files.push(file);
    }
    const launch = entry.mode === "coexist" ? "codex -p hallpass" : "codex";
    return { agent, model: modelId, files, hint: `Start \`${launch}\` and choose the model in \`/model\`.` };
  }

  if (agent === "copilot") {
    const file = copilotCatalogPath(homeDir);
    const envFiles = ["copilot.env", "copilot.fish"].map((name) => path.join(hallpassDir(homeDir), name))
      .filter((name) => fs.existsSync(name));
    if (!envFiles.length) throw new Error("Run `npx hallpassai setup copilot` to restore the HallPass configuration.");
    const current = catalogModels.find((m) => m.id === entry.model) || { id: entry.model };
    const models = updateCopilotCatalog(file, entry, [current, mObj]);
    const selected = models.find((m) => m.id === entry.model);
    for (const envFile of envFiles) {
      assertNotSymlink(envFile);
      const raw = fs.readFileSync(envFile, "utf8");
      writePrivateFile(envFile, copilotPickerEnv(raw, file, selected, envFile.endsWith(".fish")), 0o600);
    }
    return { agent, model: modelId, files: [file, ...envFiles],
      hint: "Start `npx hallpassai run copilot` and choose the model in `/model`." };
  }

  if (agent === "cursor") {
    return { agent, model: modelId, files: [], manual: true,
      hint: `In Cursor Settings → Models, choose Add Custom Model, enter ${modelId}, and press Enter.` };
  }

  if (agent === "cline") {
    return { agent, model: modelId, files: [],
      hint: `Run \`npx hallpassai use ${modelId} --harness cline\` or \`npx hallpassai run cline ${modelId}\`.` };
  }
  throw new Error(`Unsupported agent: ${agent}`);
}

export function timeHookScriptPath(homeDir = os.homedir()) {
  return path.join(hallpassDir(homeDir), "time-hook.mjs");
}

export function ensureTimeHookScript(homeDir = os.homedir()) {
  const hookPath = timeHookScriptPath(homeDir);
  const credsFile = path.join(hallpassDir(homeDir), "credentials.json");
  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const HARNESS = process.argv[2] || "claude-code";
const CREDS_PATH = ${JSON.stringify(credsFile)};
const USAGE = "Use /time [5s-3m | off | status] [floor 0-99.99]";

function parseDuration(raw) {
  const t = String(raw || "").trim().toLowerCase();
  if (!t || ["off", "none", "instant", "0", "0s"].includes(t)) return null;
  let sec = 0;
  const compound = /^(\\d{1,2})m(\\d{1,2})s$/.exec(t);
  if (compound) sec = Number(compound[1]) * 60 + Number(compound[2]);
  else {
    const simple = /^(\\d{1,3})([sm])?$/.exec(t);
    if (!simple) throw new Error(USAGE);
    sec = Number(simple[1]) * (simple[2] === "m" ? 60 : 1);
  }
  if (!Number.isInteger(sec) || sec < 5 || sec > 180) throw new Error(USAGE);
  return sec;
}

function blockResponse(message) {
  if (HARNESS === "cline") {
    return JSON.stringify({ cancel: true, errorMessage: message });
  }
  return JSON.stringify({ decision: "block", reason: message });
}

async function main() {
  const raw = fs.readFileSync(0, "utf8");
  let payload = {};
  try { payload = JSON.parse(raw || "{}"); } catch {}
  const prompt = String(
    payload.prompt ?? payload.user_prompt ?? payload.lastUserInput ?? payload.message ?? ""
  ).trim();
  if (!/^\\/time(?:[ \\t]+[^\\r\\n]*)?$/i.test(prompt)) {
    process.stdout.write("{}");
    return;
  }
  const parts = prompt.split(/[ \\t]+/).slice(1);
  let creds = {};
  try { creds = JSON.parse(fs.readFileSync(CREDS_PATH, "utf8")); } catch {}
  const entry = creds?.keys?.[HARNESS] || Object.values(creds?.keys || {})[0];
  if (!entry?.token || !entry?.apiBase) {
    process.stdout.write(blockResponse("HallPass is not paired yet. Run: npx hallpassai auth"));
    return;
  }
  const origin = new URL(entry.apiBase).origin;
  const headers = { Authorization: "Bearer " + entry.token };
  if (parts.length === 0 || parts[0].toLowerCase() === "status") {
    const res = await fetch(origin + "/api/core/cli/time", {
      method: "GET", headers, signal: AbortSignal.timeout(4000), redirect: "error",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) throw new Error("Could not read HallPass timed mode.");
    const t = data.timed;
    const msg = t.enabled
      ? \`HallPass timed mode (\${HARNESS}): \${t.duration} · Saver -\${t.burnDiscountPct}%\${t.minDiscountPct != null ? \` · floor \${t.minDiscountPct}%\` : ""}\`
      : \`HallPass timed mode (\${HARNESS}): off (instant)\`;
    process.stdout.write(blockResponse(msg));
    return;
  }
  const waitSeconds = parseDuration(parts[0]);
  const body = { waitSeconds };
  if (parts[1] && parts[1].toLowerCase() === "floor" && parts[2]) {
    body.minDiscountPct = parts[2].replace(/%$/, "");
  } else if (parts.length > 1) {
    throw new Error(USAGE);
  }
  const res = await fetch(origin + "/api/core/cli/time", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
    redirect: "error",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error?.message || "Could not update HallPass timed mode.");
  }
  const t = data.timed;
  const msg = t.enabled
    ? \`HallPass timed mode (\${HARNESS}) set to \${t.duration} (Saver -\${t.burnDiscountPct}% on next request)\`
    : \`HallPass timed mode (\${HARNESS}) disabled (instant mode on next request)\`;
  process.stdout.write(blockResponse(msg));
}

main().catch((err) => {
  process.stdout.write(blockResponse(err?.message || USAGE));
});
`;
  writePrivateFile(hookPath, script, 0o700);
  return hookPath;
}

export function installTimeHookForAgent(
  agent,
  { homeDir = os.homedir(), env = process.env } = {},
) {
  const hookPath = ensureTimeHookScript(homeDir);
  const cmd = `${shSingleQuote(process.execPath)} ${shSingleQuote(hookPath)} ${agent}`;
  const isHallPassTimeHook = (entry) =>
    typeof entry?.command === "string" && entry.command.includes("time-hook.mjs");

  if (agent === "claude-code") {
    const creds = readStoredCredentials(homeDir);
    const entry = creds.keys?.["claude-code"];
    const targetPath =
      entry?.mode === "coexist"
        ? path.join(hallpassDir(homeDir), "claude-settings.json")
        : path.join(homeDir, ".claude", "settings.json");
    const cfg = readJsonSafe(targetPath);
    const hooks = cfg.hooks && typeof cfg.hooks === "object" ? { ...cfg.hooks } : {};
    const existing = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
    const filtered = existing.filter(
      (g) => !(Array.isArray(g?.hooks) && g.hooks.some(isHallPassTimeHook)),
    );
    hooks.UserPromptSubmit = [
      ...filtered,
      { hooks: [{ type: "command", command: cmd, timeout: 5 }] },
    ];
    writePrivateFile(targetPath, JSON.stringify({ ...cfg, hooks }, null, 2) + "\n", 0o600);
    return { installed: true, files: [hookPath, targetPath] };
  }

  if (agent === "codex") {
    const codexHooksPath = path.join(resolveCodexDir(homeDir, env), "hooks.json");
    const cfg = readJsonSafe(codexHooksPath);
    const hooks = cfg.hooks && typeof cfg.hooks === "object" ? { ...cfg.hooks } : {};
    const existing = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
    const filtered = existing.filter(
      (g) => !(Array.isArray(g?.hooks) && g.hooks.some(isHallPassTimeHook)),
    );
    hooks.UserPromptSubmit = [
      ...filtered,
      { hooks: [{ type: "command", command: cmd, timeout: 5 }] },
    ];
    writePrivateFile(codexHooksPath, JSON.stringify({ ...cfg, hooks }, null, 2) + "\n", 0o600);
    return { installed: true, files: [hookPath, codexHooksPath] };
  }

  if (agent === "copilot") {
    const copilotHookPath = path.join(homeDir, ".copilot", "hooks", "hallpass-time.json");
    const payload = {
      version: 1,
      hooks: {
        userPromptSubmitted: [
          { type: "command", bash: cmd, timeoutSec: 5 },
        ],
      },
    };
    writePrivateFile(copilotHookPath, JSON.stringify(payload, null, 2) + "\n", 0o600);
    return { installed: true, files: [hookPath, copilotHookPath] };
  }

  if (agent === "cline") {
    const clineHookDir = path.join(hallpassDir(homeDir), "cline-hooks");
    const clineHook = path.join(clineHookDir, "UserPromptSubmit");
    writePrivateFile(clineHook, `#!/bin/sh\nexec ${cmd}\n`, 0o700);
    return { installed: true, files: [hookPath, clineHook], hooksDir: clineHookDir };
  }

  return { installed: false, files: [hookPath] };
}

export function buildEphemeralLaunchSpec(
  agent,
  {
    token,
    apiBase,
    model,
    reasoning = null,
    timeSeconds = null,
    minDiscountPct = null,
    catalogModels = [],
    extraArgs = [],
    env = process.env,
    homeDir = os.homedir(),
  },
) {
  const anthropicBase = apiBase.replace(/\/v1\/?$/, "");
  const cleanEnv = { ...env };
  const timedWaitStr =
    Number.isInteger(timeSeconds) && timeSeconds >= 5 && timeSeconds <= 180
      ? String(timeSeconds)
      : null;
  const timedFloorStr =
    minDiscountPct != null && String(minDiscountPct).trim() !== ""
      ? String(minDiscountPct).trim()
      : null;
  if (agent === "claude-code") {
    const claudeBin = resolveRealBinary("claude", cleanEnv, homeDir);
    const claudeModels = catalogModels.filter(
      (m) =>
        m.protocols?.includes("messages") &&
        (m.provider === "Anthropic" || /^claude[-_]/i.test(m.id)),
    );
    const defaultOpus = claudeModels.find((m) => /opus/i.test(m.id))?.id;
    const defaultSonnet = claudeModels.find((m) => /sonnet/i.test(m.id))?.id;
    const defaultHaiku = claudeModels.find((m) => /haiku/i.test(m.id))?.id;
    const mappedEffort =
      reasoning === "xhigh" || reasoning === "ultra"
        ? "max"
        : reasoning === "minimal"
          ? "low"
          : ["low", "medium", "high", "max"].includes(reasoning)
            ? reasoning
            : null;
    const claudeEffort =
      mappedEffort && supportsReasoningId(model) ? mappedEffort : null;
    const entry = readStoredCredentials(homeDir).keys?.["claude-code"];
    const picker = entry ? readJsonSafe(claudePickerSettingsPath(entry, homeDir)).modelPicker : null;
    const hookPath = ensureTimeHookScript(homeDir);
    const hookCmd = `${shSingleQuote(process.execPath)} ${shSingleQuote(hookPath)} claude-code`;
    const inlineSettings = {
      ...(claudeEffort ? { effortLevel: claudeEffort } : {}),
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: hookCmd, timeout: 5 }] },
        ],
      },
      modelPicker: {
        replaceBuiltInOptions: Boolean(picker?.replaceBuiltInOptions),
        options: buildClaudeModelPickerOptions(model, catalogModels, picker?.options || []),
      },
    };
    const customHeaders = [
      ...(cleanEnv.ANTHROPIC_CUSTOM_HEADERS ? [cleanEnv.ANTHROPIC_CUSTOM_HEADERS.trim()] : []),
      ...(timedWaitStr ? [`X-HallPass-Wait-Seconds: ${timedWaitStr}`] : []),
      ...(timedFloorStr ? [`X-HallPass-Min-Discount: ${timedFloorStr}`] : []),
    ].filter(Boolean);
    return {
      command: claudeBin,
      args: claudeSessionCommands.includes(extraArgs[0]) ||
        (["--bg", "--background"].includes(extraArgs[0]) && extraArgs[1] === "--exec")
        ? [...extraArgs]
        : ["--settings", JSON.stringify(inlineSettings), ...extraArgs],
      env: {
        ...cleanEnv,
        ANTHROPIC_BASE_URL: anthropicBase,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_MODEL: model,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16384",
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        ...(customHeaders.length ? { ANTHROPIC_CUSTOM_HEADERS: customHeaders.join("\n") } : {}),
        ...(defaultOpus ? { ANTHROPIC_DEFAULT_OPUS_MODEL: defaultOpus } : {}),
        ...(defaultSonnet ? { ANTHROPIC_DEFAULT_SONNET_MODEL: defaultSonnet } : {}),
        ...(defaultHaiku ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: defaultHaiku } : {}),
      },
    };
  }

  if (agent === "codex") {
    const codexBin = resolveRealBinary("codex", cleanEnv, homeDir);
    const configPath = path.join(resolveCodexDir(homeDir, cleanEnv), "config.toml");
    const existingConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    const hasAuthCommand = existingConfig.split("\n").some(
      (line) => line.match(TOML_HEADER_RE)?.[2].trim() === "model_providers.hallpass.auth",
    );
    // Codex merges the override into the saved provider and rejects auth combined with env_key.
    const auth = hasAuthCommand
      ? `auth={command=${tomlBasicString(process.execPath)},args=["-e", "process.stdout.write(process.env.HALLPASS_API_KEY || '')"],timeout_ms=6000}`
      : 'env_key="HALLPASS_API_KEY"';
    // Codex also sends live search implicitly in full-access mode. Mark an explicit user request
    // so an unavailable model can report it while ordinary Codex sessions still run.
    const separator = extraArgs.indexOf("--");
    const requireSearch = (separator < 0 ? extraArgs : extraArgs.slice(0, separator)).includes("--search");
    const headerEntries = [];
    if (requireSearch) headerEntries.push('"X-HallPass-Require-Web-Search"="1"');
    if (timedWaitStr) headerEntries.push(`"X-HallPass-Wait-Seconds"=${tomlBasicString(timedWaitStr)}`);
    if (timedFloorStr) headerEntries.push(`"X-HallPass-Min-Discount"=${tomlBasicString(timedFloorStr)}`);
    const httpHeadersPart = headerEntries.length ? `,http_headers={${headerEntries.join(",")}}` : "";
    const providerInline = `model_providers.hallpass={name="HallPass",base_url=${tomlBasicString(apiBase)},${codexCatalogSetting(apiBase)},wire_api="responses",supports_websockets=false,requires_openai_auth=false,${auth}${httpHeadersPart}}`;
    const isGpt6 = /^gpt-6/i.test(model);
    const rawEff =
      reasoning === "none"
        ? "none"
        : reasoning && ["minimal", "low", "medium", "high", "xhigh"].includes(reasoning)
          ? reasoning
          : reasoning === "max" || reasoning === "ultra"
            ? isGpt6
              ? reasoning
              : "xhigh"
            : null;
    const eff = rawEff && supportsReasoningId(model) ? rawEff : null;
    return {
      command: codexBin,
      args: [
        "-c",
        providerInline,
        "-c",
        'model_provider="hallpass"',
        "-c",
        `model=${tomlBasicString(model)}`,
        ...(requireSearch ? ["-c", 'web_search="live"'] : []),
        ...(eff ? ["-c", `model_reasoning_effort=${tomlBasicString(eff)}`] : []),
        ...extraArgs,
      ],
      env: {
        ...cleanEnv,
        HALLPASS_API_KEY: token,
      },
    };
  }

  if (agent === "opencode") {
    const ocBin = resolveRealBinary("opencode", cleanEnv, homeDir);
    const bareModel = String(model || "").replace(/^hallpass(?:-(?:responses|messages|chat))?\//i, "");
    const mObj = catalogModels.find((m) => m.id === bareModel) || {
      id: bareModel,
      name: bareModel,
      protocols: ["chat/completions"],
      reasoning: supportsReasoningId(bareModel),
    };
    const mappedOcEff =
      reasoning && ["low", "medium", "high"].includes(reasoning)
        ? reasoning
        : reasoning === "max" || reasoning === "xhigh" || reasoning === "ultra"
          ? "high"
          : reasoning === "minimal"
            ? "low"
            : null;
    const eff =
      mappedOcEff && (mObj.reasoning || supportsReasoningId(bareModel))
        ? mappedOcEff
        : null;
    const entries = {};
    for (const m of catalogModels.length ? catalogModels.filter((x) => x.protocols?.includes("chat/completions")) : [mObj]) {
      entries[m.id] = buildOpencodeModelEntry(m, { chosenModel: bareModel, ocEffort: eff });
    }
    if (!entries[bareModel]) {
      entries[bareModel] = buildOpencodeModelEntry(mObj, { chosenModel: bareModel, ocEffort: eff });
    }
    const ocHeaders = {
      ...(timedWaitStr ? { "X-HallPass-Wait-Seconds": timedWaitStr } : {}),
      ...(timedFloorStr ? { "X-HallPass-Min-Discount": timedFloorStr } : {}),
    };
    const inlineCfg = {
      $schema: "https://opencode.ai/config.json",
      model: `hallpass/${bareModel}`,
      compaction: { ...OPENCODE_DEFAULT_COMPACTION },
      media: { image: { ...OPENCODE_DEFAULT_MEDIA_IMAGE } },
      provider: {
        hallpass: {
          npm: "@ai-sdk/openai-compatible",
          name: "HallPass",
          options: {
            baseURL: apiBase,
            apiKey: "{env:HALLPASS_API_KEY}",
            timeout: 300000,
            ...(Object.keys(ocHeaders).length ? { headers: ocHeaders } : {}),
          },
          models: entries,
        },
      },
    };
    return {
      command: ocBin,
      args: [...extraArgs],
      env: {
        ...cleanEnv,
        HALLPASS_API_KEY: token,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(inlineCfg),
      },
    };
  }

  if (agent === "copilot") {
    const cpBin = resolveRealBinary("copilot", cleanEnv, homeDir);
    // Copilot selects the CLI model itself, but its BYOK transport is fixed by
    // the environment before launch. Match the transport to a native override.
    let requested;
    for (let i = 0; i < extraArgs.length && extraArgs[i] !== "--"; i++) {
      if (extraArgs[i] === "--model") {
        if (extraArgs[i + 1] === "--") break;
        requested = extraArgs[++i];
      } else if (extraArgs[i].startsWith("--model=")) requested = extraArgs[i].slice("--model=".length);
    }
    const requestedId = requested?.replace(/^hallpass(?:-responses)?\//, "");
    const file = copilotCatalogPath(homeDir);
    const saved = readJsonSafe(file).models?.filter(m => ["hallpass", "hallpass-responses"].includes(m.provider)) || [];
    const selectedModel = requestedId && requestedId !== "auto" ? requestedId : model;
    const selected = saved.find(m => m.id === selectedModel);
    const useResponsesWire = selected ? selected.provider === "hallpass-responses" :
      copilotResponses(catalogModels.find(m => m.id === selectedModel) || {id: selectedModel});
    // An explicit one-off model can still use legacy BYOK when it isn't in the saved picker.
    if (cleanEnv.COPILOT_PROVIDERS_CONFIG === file) delete cleanEnv.COPILOT_PROVIDERS_CONFIG;
    return {
      command: cpBin,
      args: [...extraArgs],
      env: {
        ...cleanEnv,
        COPILOT_OFFLINE: "true",
        COPILOT_PROVIDER_TYPE: "openai",
        COPILOT_PROVIDER_WIRE_API: useResponsesWire ? "responses" : "completions",
        COPILOT_PROVIDER_BASE_URL: apiBase,
        COPILOT_PROVIDER_API_KEY: token,
        ...(selected ? { COPILOT_PROVIDERS_CONFIG: file } : {}),
        COPILOT_MODEL: selected ? `${selected.provider}/${selectedModel}` : selectedModel,
        COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "16384",
        COPILOT_PROVIDER_VISION: "true",
        COPILOT_PROVIDER_HEADERS: [
          "X-Client-Name: copilot",
          ...(timedWaitStr ? [`X-HallPass-Wait-Seconds: ${timedWaitStr}`] : []),
          ...(timedFloorStr ? [`X-HallPass-Min-Discount: ${timedFloorStr}`] : []),
        ].join("\n"),
      },
    };
  }

  if (agent === "cline") {
    const clineBin = resolveRealBinary("cline", cleanEnv, homeDir);
    const runDir = path.join(hallpassDir(homeDir), "cline-run");
    const providersPath = path.join(runDir, "data", "settings", "providers.json");
    const clineBaseUrl = timedWaitStr
      ? `${apiBase.replace(/\/+$/, "")}/time/${timedWaitStr}`
      : apiBase;
    const providersPayload = {
      version: 1,
      lastUsedProvider: "openai-compatible",
      modes: {},
      providers: {
        "openai-compatible": {
          settings: {
            provider: "openai-compatible",
            apiKey: token,
            model,
            baseUrl: clineBaseUrl,
          },
          updatedAt: new Date().toISOString(),
          tokenSource: "manual",
        },
      },
    };
    writePrivateFile(providersPath, JSON.stringify(providersPayload, null, 2) + "\n", 0o600);
    const hasHooksFlag = extraArgs.some(
      (a) => a === "--hooks-dir" || a.startsWith("--hooks-dir="),
    );
    const clineHookInstall =
      timedWaitStr && !hasHooksFlag ? installTimeHookForAgent("cline", { homeDir, env: cleanEnv }) : null;
    const hasThinkingFlag = extraArgs.some(
      (a) => a === "--thinking" || a.startsWith("--thinking="),
    );
    const mappedThinking =
      reasoning && ["none", "low", "medium", "high", "xhigh"].includes(reasoning)
        ? reasoning
        : reasoning === "max" || reasoning === "ultra"
          ? "xhigh"
          : reasoning === "minimal"
            ? "low"
            : null;
    return {
      command: clineBin,
      args: [
        ...(clineHookInstall?.hooksDir ? ["--hooks-dir", clineHookInstall.hooksDir] : []),
        ...(mappedThinking && !hasThinkingFlag ? ["--thinking", mappedThinking] : []),
        ...extraArgs,
      ],
      env: {
        ...cleanEnv,
        CLINE_DIR: runDir,
      },
    };
  }

  throw new Error(`Ephemeral launch is not supported for ${agent}.`);
}

function mergeCodexRestoredRootLines(restoredRootLines, cleanedToml) {
  if (!restoredRootLines.length) return cleanedToml;
  const restoredKeys = new Set(
    restoredRootLines
      .map((l) => l.match(/^\s*([A-Za-z0-9_]+)\s*=/)?.[1])
      .filter(Boolean),
  );
  const lines = cleanedToml ? cleanedToml.replace(/\r\n/g, "\n").split("\n") : [];
  const firstHeaderIdx = lines.findIndex((l) => TOML_HEADER_RE.test(l));
  const limit = firstHeaderIdx === -1 ? lines.length : firstHeaderIdx;
  const deduped = lines.filter((line, idx) => {
    if (idx >= limit) return true;
    const key = line.match(/^\s*([A-Za-z0-9_]+)\s*=/)?.[1];
    return !key || !restoredKeys.has(key);
  });
  while (deduped.length && deduped[0].trim() === "") deduped.shift();
  const body = deduped.join("\n").trimEnd();
  return body
    ? `${restoredRootLines.join("\n")}\n\n${body}\n`
    : `${restoredRootLines.join("\n")}\n`;
}

function codexSubscriptionLogin(homeDir) {
  const command = resolveRealBinary("codex", process.env, homeDir);
  const env = { ...process.env, CODEX_HOME: resolveCodexDir(homeDir) };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  delete env.HALLPASS_API_KEY;
  const query = (args) => spawnSync(command, args, { env, encoding: "utf8", timeout: 5000 });
  const login = query(["login", "status"]);
  return {
    command, env, query,
    installed: login.error?.code !== "ENOENT",
    chatgpt: login.status === 0 && /logged in using chatgpt/i.test(`${login.stdout}\n${login.stderr}`),
  };
}

export function prepareCodexSubscriptionResume({ homeDir = os.homedir(), model } = {}) {
  const { command, env, query, installed, chatgpt } = codexSubscriptionLogin(homeDir);
  if (!installed) throw new Error("Install Codex to continue a thread.");
  if (!chatgpt) {
    throw new Error("Sign in to ChatGPT with `codex login`, then retry `hallpassai pause codex --continue`.");
  }
  if (!model) {
    const fp = path.join(resolveCodexDir(homeDir), "config.toml");
    const raw = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : "";
    const root = raw.split(/^\s*\[/m, 1)[0];
    const prior = readPreviousState(homeDir).codex;
    const providerPattern = /^\s*model_provider\s*=\s*["']([^"']+)["']/m;
    const nativeConfig = root.match(providerPattern)?.[1] === "hallpass"
      ? [prior?.modelLine, prior?.providerLine].join("\n")
      : root;
    if ((nativeConfig.match(providerPattern)?.[1] ?? "openai") === "openai") {
      model = nativeConfig.match(/^\s*model\s*=\s*["']([a-zA-Z0-9._-]+)["']/m)?.[1];
    }
  }
  if (!model) {
    const catalog = query(["debug", "models", "--bundled"]);
    if (catalog.status === 0) {
      try {
        model = JSON.parse(catalog.stdout).models
          .filter((item) => item.visibility === "list")
          .sort((first, second) => first.priority - second.priority)[0]?.slug;
      } catch {}
    }
    if (!model) throw new Error("Could not resolve your Codex model. Retry with `--model <model>`.");
  }
  return {
    command,
    env,
    args: [
      "resume", "--no-daemon", "--all", "--include-non-interactive", "-m", model,
      "-c", 'forced_login_method="chatgpt"',
      "-c", 'model_provider="hallpass"',
      "-c", 'model_providers.hallpass.requires_openai_auth=true',
      "-c", `model_providers.hallpass.base_url=${tomlBasicString(CODEX_SUBSCRIPTION_ENDPOINT)}`,
    ],
  };
}

function surgicallyRestoreGlobalConfig(
  a,
  {
    homeDir = os.homedir(),
    shell = process.env.SHELL || "/bin/zsh",
    keepAdditive = false,
    savedEntry = null,
    codexSubscription = false,
  } = {},
) {
  const touched = [];
  const prev = readPreviousState(homeDir)[a] || null;
  const unlinkBak = (fp) => {
    const bak = `${fp}.hallpass.bak`;
    if (fs.existsSync(bak)) {
      assertNotSymlink(bak);
      fs.unlinkSync(bak);
    }
  };
  const removeIfEmptyDir = (dirPath) => {
    try {
      if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
        fs.rmdirSync(dirPath);
      }
    } catch {}
  };

  if (a === "claude-code") {
    const fp = path.join(homeDir, ".claude", "settings.json");
    if (fs.existsSync(fp) && savedEntry?.mode !== "coexist") {
      const cur = readJsonSafe(fp);
      const isHallpassManaged =
        Boolean(prev) ||
        savedEntry?.mode === "default" ||
        (typeof cur?.env?.ANTHROPIC_AUTH_TOKEN === "string" &&
          cur.env.ANTHROPIC_AUTH_TOKEN.startsWith("hp_live_")) ||
        (typeof cur?.env?.ANTHROPIC_BASE_URL === "string" &&
          /hallpassai\.com/i.test(cur.env.ANTHROPIC_BASE_URL));
      if (isHallpassManaged) {
        if (prev) {
          if (prev.hadEffortLevel) cur.effortLevel = prev.effortLevel;
          else delete cur.effortLevel;
          if (prev.hadModelPicker) cur.modelPicker = prev.modelPicker;
          else delete cur.modelPicker;
        } else {
          delete cur.effortLevel;
          delete cur.modelPicker;
        }
        if (cur.env && typeof cur.env === "object") {
          const managedKeys = [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_EFFORT_LEVEL",
            "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
          ];
          for (const k of managedKeys) {
            const prevVal = prev?.envKeys?.[k];
            if (prevVal !== null && prevVal !== undefined) cur.env[k] = prevVal;
            else if (k !== "ANTHROPIC_API_KEY" || cur.env.ANTHROPIC_API_KEY === "") {
              delete cur.env[k];
            }
          }
          if (Object.keys(cur.env).length === 0) delete cur.env;
        }
        if (!keepAdditive) unlinkBak(fp);
        if (Object.keys(cur).length === 0 && (!prev || !prev.existed)) {
          assertNotSymlink(fp);
          fs.unlinkSync(fp);
        } else {
          writePrivateFile(fp, JSON.stringify(cur, null, 2) + "\n", 0o600);
        }
        touched.push(fp);
      }
    }
    if (!keepAdditive) {
      const side = path.join(hallpassDir(homeDir), "claude-settings.json");
      const shim = path.join(hallpassDir(homeDir), "bin", "claude-hp");
      for (const p of [side, shim]) {
        if (fs.existsSync(p)) {
          assertNotSymlink(p);
          fs.unlinkSync(p);
          touched.push(p);
        }
      }
      removeIfEmptyDir(path.join(hallpassDir(homeDir), "bin"));
      removeIfEmptyDir(path.join(homeDir, ".claude"));
    }
  } else if (a === "codex") {
    const codexDir = resolveCodexDir(homeDir);
    const fp = path.join(codexDir, "config.toml");
    if (fs.existsSync(fp) || codexSubscription) {
      assertNotSymlink(fp);
      const raw = fs.existsSync(fp) ? restoreLegacyCodexSearch(fs.readFileSync(fp, "utf8"), prev) : "";
      if (keepAdditive) {
        const strippedRoot = stripHallpassFromCodexToml(raw, {
          removeTopLevelProvider: true,
        });
        const helperPath = helperScriptPath(homeDir);
        const restoredRootLines = [
          prev?.modelLine,
          prev?.providerLine,
          prev?.reasoningLine,
        ].filter(Boolean);
        const baseToml = mergeCodexRestoredRootLines(restoredRootLines, strippedRoot).trim();
        const hallpassProvider = {
          model: "gpt-6.1-sol",
          apiBase:
            savedEntry?.apiBase ||
            readStoredCredentials(homeDir).keys?.codex?.apiBase ||
            "https://api.hallpassai.com/v1",
          nodePath: process.execPath,
          helperPath,
          providerOnly: true,
        };
        if (codexSubscription) {
          if (savedEntry?.mode === "coexist") {
            const profilePath = path.join(codexDir, "hallpass.config.toml");
            assertNotSymlink(profilePath);
            const profile = fs.existsSync(profilePath)
              ? fs.readFileSync(profilePath, "utf8")
              : buildCodexProfileToml({ model: savedEntry.model, reasoningEffort: savedEntry.reasoning });
            writePrivateFile(profilePath, upsertCodexToml(profile, hallpassProvider), 0o600);
            touched.push(profilePath);
          }
          const subscriptionProvider = [
            "[model_providers.hallpass]",
            'name = "OpenAI"',
            `base_url = ${tomlBasicString(CODEX_SUBSCRIPTION_ENDPOINT)}`,
            'wire_api = "responses"',
            "supports_websockets = false",
            "requires_openai_auth = true",
          ].join("\n");
          writePrivateFile(fp, `${baseToml ? `${baseToml}\n\n` : ""}${subscriptionProvider}\n`, 0o600);
        } else {
          writePrivateFile(fp, upsertCodexToml(baseToml, hallpassProvider), 0o600);
        }
      } else {
        const cleaned = stripHallpassFromCodexToml(raw, {
          removeTopLevelProvider: true,
        });
        const restoredRootLines = [
          prev?.modelLine,
          prev?.providerLine,
          prev?.reasoningLine,
        ].filter(Boolean);
        const merged = mergeCodexRestoredRootLines(restoredRootLines, cleaned);
        unlinkBak(fp);
        if (!merged.trim() && (!prev || !prev.existed)) {
          fs.unlinkSync(fp);
        } else {
          writePrivateFile(fp, merged, 0o600);
        }
      }
      if (keepAdditive) retireLegacyCodexSearch(homeDir);
      touched.push(fp);
    }
    if (!keepAdditive) {
      const prof = path.join(codexDir, "hallpass.config.toml");
      const shim = path.join(hallpassDir(homeDir), "bin", "codex-hp");
      for (const p of [prof, shim]) {
        if (fs.existsSync(p)) {
          assertNotSymlink(p);
          fs.unlinkSync(p);
          touched.push(p);
        }
      }
      removeIfEmptyDir(path.join(hallpassDir(homeDir), "bin"));
      removeIfEmptyDir(codexDir);
    }
  } else if (a === "opencode") {
    const { configDir: cfgDir, dataDir } = resolveOpencodeDirs(homeDir);
    const cfgPath = path.join(cfgDir, "opencode.json");
    const authPath = path.join(dataDir, "auth.json");
    if (fs.existsSync(cfgPath)) {
      const cur = readJsonSafe(cfgPath);
      if (prev?.previousModel) cur.model = prev.previousModel;
      else if (typeof cur.model === "string" && cur.model.startsWith("hallpass/")) {
        delete cur.model;
      }
      if (!keepAdditive) {
        if (cur.provider && typeof cur.provider === "object") {
          delete cur.provider.hallpass;
          if (Object.keys(cur.provider).length === 0) delete cur.provider;
        }
        if (prev?.hadCompaction) {
          cur.compaction = prev.previousCompaction;
        } else if (isDefaultOpencodeCompaction(cur.compaction)) {
          delete cur.compaction;
        }
        if (prev?.hadMedia) {
          cur.media = prev.previousMedia;
        } else if (isDefaultOpencodeMedia(cur.media)) {
          delete cur.media;
        }
        unlinkBak(cfgPath);
      }
      const meaningfulKeys = Object.keys(cur).filter((k) => k !== "$schema");
      if (!keepAdditive && meaningfulKeys.length === 0 && (!prev || !prev.existed)) {
        assertNotSymlink(cfgPath);
        fs.unlinkSync(cfgPath);
      } else {
        writePrivateFile(cfgPath, JSON.stringify(cur, null, 2) + "\n", 0o600);
      }
      touched.push(cfgPath);
    }
    if (!keepAdditive && fs.existsSync(authPath)) {
      const curAuth = readJsonSafe(authPath);
      delete curAuth.hallpass;
      unlinkBak(authPath);
      if (Object.keys(curAuth).length === 0) {
        assertNotSymlink(authPath);
        fs.unlinkSync(authPath);
      } else {
        writePrivateFile(authPath, JSON.stringify(curAuth, null, 2) + "\n", 0o600);
      }
      touched.push(authPath);
    }
    if (!keepAdditive) {
      removeIfEmptyDir(cfgDir);
      removeIfEmptyDir(dataDir);
    }
  } else if (a === "copilot") {
    const envPath = path.join(hallpassDir(homeDir), "copilot.env");
    const fishEnvPath = path.join(hallpassDir(homeDir), "copilot.fish");
    if (!keepAdditive) {
      for (const p of [envPath, fishEnvPath, copilotCatalogPath(homeDir)]) {
        if (fs.existsSync(p)) {
          assertNotSymlink(p);
          fs.unlinkSync(p);
          touched.push(p);
        }
      }
    }
    if (!keepAdditive) {
      const shim = path.join(hallpassDir(homeDir), "bin", "copilot-hp");
      if (fs.existsSync(shim)) {
        assertNotSymlink(shim);
        fs.unlinkSync(shim);
        touched.push(shim);
      }
      removeIfEmptyDir(path.join(hallpassDir(homeDir), "bin"));
    }
    const { rcPath: primaryRc } = resolveShellRcTarget(homeDir, shell);
    const candidateRcs = Array.from(
      new Set([
        primaryRc,
        path.join(homeDir, ".zshrc"),
        path.join(homeDir, ".bashrc"),
        path.join(homeDir, ".bash_profile"),
        path.join(homeDir, ".config", "fish", "config.fish"),
      ]),
    );
    for (const rcPath of candidateRcs) {
      if (fs.existsSync(rcPath)) {
        assertNotSymlink(rcPath);
        const raw = fs.readFileSync(rcPath, "utf8");
        if (raw.includes(SHELL_START)) {
          const cleaned = raw
            .replace(
              new RegExp(`\\n?${SHELL_START}[\\s\\S]*?${SHELL_END}\\n?`, "g"),
              "\n",
            )
            .trimEnd();
          const rcMode = fs.statSync(rcPath).mode & 0o777 || 0o600;
          if (!keepAdditive) unlinkBak(rcPath);
          if (!cleaned) {
            fs.unlinkSync(rcPath);
          } else {
            writePrivateFile(rcPath, cleaned + "\n", rcMode);
          }
          touched.push(rcPath);
        }
      }
    }
  } else if (a === "cline") {
    const clineDir = resolveClineDir(homeDir);
    const settingsDir = path.join(clineDir, "data", "settings");
    const dataDir = path.join(clineDir, "data");
    const providersPath = path.join(settingsDir, "providers.json");
    if (fs.existsSync(providersPath)) {
      const cur = readJsonSafe(providersPath);
      if (prev?.previousOpenAiCompatible) {
        cur.providers ||= {};
        cur.providers["openai-compatible"] = prev.previousOpenAiCompatible;
      } else if (cur.providers && typeof cur.providers === "object") {
        delete cur.providers["openai-compatible"];
      }
      if (prev?.previousLastUsedProvider) {
        cur.lastUsedProvider = prev.previousLastUsedProvider;
      } else if (cur.lastUsedProvider === "openai-compatible" && !cur.providers?.["openai-compatible"]) {
        const remaining = Object.keys(cur.providers || {});
        if (remaining.length) cur.lastUsedProvider = remaining[0];
        else delete cur.lastUsedProvider;
      }
      if (!keepAdditive) unlinkBak(providersPath);
      const remainingProviders = Object.keys(cur.providers || {});
      if (!keepAdditive && remainingProviders.length === 0 && (!prev || !prev.existed)) {
        assertNotSymlink(providersPath);
        fs.unlinkSync(providersPath);
      } else {
        writePrivateFile(providersPath, JSON.stringify(cur, null, 2) + "\n", 0o600);
      }
      touched.push(providersPath);
    }
    if (!keepAdditive) {
      const runDir = path.join(hallpassDir(homeDir), "cline-run");
      if (fs.existsSync(runDir)) {
        fs.rmSync(runDir, { recursive: true, force: true });
        touched.push(runDir);
      }
      removeIfEmptyDir(settingsDir);
      removeIfEmptyDir(dataDir);
      removeIfEmptyDir(clineDir);
    }
  }
  return touched;
}

export function pauseAgent(
  agent = "all",
  { homeDir = os.homedir(), shell = process.env.SHELL || "/bin/zsh", codexSubscription = false } = {},
) {
  const creds = readStoredCredentials(homeDir);
  const targets =
    agent === "all"
      ? Object.keys(creds.keys || {}).filter((k) => SUPPORTED_AGENTS.includes(k))
      : creds.keys?.[agent]
        ? [agent]
        : [];
  const updated = [];
  for (const a of targets) {
    const info = creds.keys[a];
    if (!info) continue;
    if (a === "cursor") {
      updated.push({
        agent: a,
        files: [],
        manual: true,
        note: "In Cursor → Settings → Models, turn off the OpenAI API key and Override OpenAI Base URL, then select Auto in chat.",
      });
      continue;
    }
    let continueWithSubscription = false;
    if (a === "codex") {
      const priorProvider = readPreviousState(homeDir).codex?.providerLine;
      const restoringOpenAI = !priorProvider || /^\s*model_provider\s*=\s*["']openai["']/.test(priorProvider);
      continueWithSubscription = codexSubscription || info.continueWithSubscription ||
        (info.mode !== "coexist" && restoringOpenAI && codexSubscriptionLogin(homeDir).chatgpt);
    }
    const files = surgicallyRestoreGlobalConfig(a, {
      homeDir,
      shell,
      keepAdditive: true,
      savedEntry: info,
      codexSubscription: continueWithSubscription,
    });
    storeCredential(
      a,
      {
        token: info.token,
        apiBase: info.apiBase,
        model: info.model,
        reasoning: info.reasoning || null,
        mode: info.mode || "default",
        paused: true,
        continueWithSubscription,
      },
      { homeDir },
    );
    updated.push({ agent: a, files, continueWithSubscription });
  }
  return updated;
}

export function resumeAgent(
  agent = "all",
  {
    homeDir = os.homedir(),
    shell = process.env.SHELL || "/bin/zsh",
    catalogModels = [],
  } = {},
) {
  const creds = readStoredCredentials(homeDir);
  const targets =
    agent === "all"
      ? Object.keys(creds.keys || {}).filter((k) => SUPPORTED_AGENTS.includes(k))
      : creds.keys?.[agent]
        ? [agent]
        : [];
  const updated = [];
  for (const a of targets) {
    const info = creds.keys[a];
    if (!info?.token || !info?.apiBase) continue;
    const res = configureAgent(
      a,
      {
        token: info.token,
        apiBase: info.apiBase,
        model: info.model,
        models: catalogModels.length
          ? catalogModels
          : [
              {
                id: info.model,
                name: info.model,
                protocols: ["messages", "responses", "chat/completions"],
              },
            ],
      },
      {
        homeDir,
        shell,
        dryRun: false,
        reasoningEffort: info.reasoning || null,
        mode: info.mode || "default",
      },
    );
    updated.push({ agent: a, model: res.appliedModel || info.model, files: res.files });
  }
  return updated;
}

export function undoAgent(
  agent = "all",
  {
    homeDir = os.homedir(),
    shell = process.env.SHELL || "/bin/zsh",
    fullCleanup = false,
  } = {},
) {
  const targets = agent === "all" ? SUPPORTED_AGENTS : [agent];
  const restored = [];
  const removeIfEmptyDir = (dirPath) => {
    try {
      if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
        fs.rmdirSync(dirPath);
      }
    } catch {}
  };

  const existingCreds = readStoredCredentials(homeDir).keys || {};
  for (const a of targets) {
    const savedEntry = existingCreds[a] || null;
    removeCredential(a, { homeDir });
    const touched = surgicallyRestoreGlobalConfig(a, {
      homeDir,
      shell,
      keepAdditive: false,
      savedEntry,
    });
    for (const f of touched) {
      if (!restored.includes(f)) restored.push(f);
    }
    clearPreviousAgentState(a, homeDir);
  }
  if (agent === "all") {
    removeCredential("all", { homeDir });
  }

  const remainingKeys = Object.keys(readStoredCredentials(homeDir).keys || {});
  if (fullCleanup && remainingKeys.length === 0) {
    for (const removedFile of purgeHallpassDir(homeDir)) {
      if (!restored.includes(removedFile)) restored.push(removedFile);
    }
  } else if (remainingKeys.length === 0) {
    for (const fn of [
      "copilot.env",
      "copilot.fish",
      "claude-settings.json",
      "previous-state.json",
      "read-key.mjs",
      "time-hook.mjs",
      "credentials.json",
    ]) {
      const fp = path.join(hallpassDir(homeDir), fn);
      if (fs.existsSync(fp)) {
        assertNotSymlink(fp);
        fs.unlinkSync(fp);
      }
    }
    removeIfEmptyDir(path.join(hallpassDir(homeDir), "bin"));
    removeIfEmptyDir(hallpassDir(homeDir));
  }

  return restored;
}

export function inspectAgentConfig(
  agent,
  { homeDir = os.homedir(), shell = process.env.SHELL || "/bin/zsh" } = {},
) {
  try {
    const creds = readStoredCredentials(homeDir);
    const saved = creds.keys?.[agent] || null;
    if (saved?.paused) {
      return {
        ok: true,
        paused: true,
        configPath: agent,
        diskModel: saved.model || null,
        diskReasoning: saved.reasoning || null,
        note: "paused (`npx hallpassai resume` to re-enable as default)",
      };
    }
    if (agent === "claude-code") {
      if (saved?.mode === "coexist") {
        const side = path.join(hallpassDir(homeDir), "claude-settings.json");
        const cfg = readJsonSafe(side);
        const ok = Boolean(
          cfg?.env?.ANTHROPIC_BASE_URL && cfg?.env?.ANTHROPIC_AUTH_TOKEN,
        );
        return {
          ok,
          configPath: side,
          diskModel: cfg?.env?.ANTHROPIC_MODEL || null,
          diskReasoning: cfg?.effortLevel || null,
          note: ok
            ? "coexist mode (`claude-hp` / `npx hallpassai run claude`)"
            : "claude-settings.json missing",
        };
      }
      const fp = path.join(homeDir, ".claude", "settings.json");
      const cfg = readJsonSafe(fp);
      const ok = Boolean(
        cfg?.env?.ANTHROPIC_BASE_URL && cfg?.env?.ANTHROPIC_AUTH_TOKEN,
      );
      return {
        ok,
        configPath: fp,
        diskModel: cfg?.env?.ANTHROPIC_MODEL || null,
        diskReasoning: cfg?.effortLevel || null,
        note: ok
          ? "settings.json wired to HallPass"
          : "settings.json missing HallPass env",
      };
    }
    if (agent === "codex") {
      const codexDir = resolveCodexDir(homeDir);
      const fp = path.join(codexDir, "config.toml");
      const prof = path.join(codexDir, "hallpass.config.toml");
      const raw = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : "";
      const helper = helperScriptPath(homeDir);
      if (saved?.mode === "coexist" && fs.existsSync(prof)) {
        const pRaw = fs.readFileSync(prof, "utf8");
        const ok =
          raw.includes("[model_providers.hallpass]") && fs.existsSync(helper);
        const mMatch = pRaw.match(/^\s*model\s*=\s*"([^"]+)"/m);
        const rMatch = pRaw.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
        return {
          ok,
          configPath: prof,
          diskModel: mMatch ? mMatch[1] : null,
          diskReasoning: rMatch ? rMatch[1] : null,
          note: ok
            ? "coexist profile (`codex -p hallpass`)"
            : "hallpass.config.toml or read-key.mjs missing",
        };
      }
      const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
      const firstSec = rawLines.findIndex((l) => TOML_HEADER_RE.test(l));
      const rootToml = rawLines
        .slice(0, firstSec === -1 ? rawLines.length : firstSec)
        .join("\n");
      const ok =
        rootToml.includes('model_provider = "hallpass"') && fs.existsSync(helper);
      const mMatch = rootToml.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const rMatch = rootToml.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
      return {
        ok,
        configPath: fp,
        diskModel: mMatch ? mMatch[1] : null,
        diskReasoning: rMatch ? rMatch[1] : null,
        note: ok
          ? "config.toml + credential helper present"
          : "config.toml or read-key.mjs missing",
      };
    }
    if (agent === "opencode") {
      const { configDir, dataDir } = resolveOpencodeDirs(homeDir);
      const cfgPath = path.join(configDir, "opencode.json");
      const authPath = path.join(dataDir, "auth.json");
      const cfg = readJsonSafe(cfgPath);
      const auth = readJsonSafe(authPath);
      const ok = Boolean(cfg?.provider?.hallpass && auth?.hallpass?.key);
      const diskModel =
        typeof cfg?.model === "string" && cfg.model.startsWith("hallpass/")
          ? cfg.model.slice("hallpass/".length)
          : saved?.model || null;
      const diskReasoning =
        (diskModel &&
          cfg?.provider?.hallpass?.models?.[diskModel]?.options
            ?.reasoningEffort) ||
        null;
      return {
        ok,
        configPath: cfgPath,
        diskModel,
        diskReasoning,
        note: ok
          ? saved?.mode === "coexist"
            ? "opencode.json provider registered (coexist mode)"
            : "opencode.json + auth.json wired to HallPass"
          : "opencode config or auth missing",
      };
    }
    if (agent === "copilot") {
      const envPath = path.join(hallpassDir(homeDir), "copilot.env");
      const envRaw = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
      const mMatch = envRaw.match(/COPILOT_MODEL='([^']+)'/);
      const diskModel = mMatch?.[1]?.replace(/^hallpass(?:-responses)?\//, "") || null;
      if (saved?.mode === "coexist") {
        const shim = path.join(hallpassDir(homeDir), "bin", "copilot-hp");
        const ok = fs.existsSync(envPath) && fs.existsSync(shim);
        return {
          ok,
          configPath: envPath,
          diskModel,
          diskReasoning: null,
          note: ok
            ? "coexist mode (`copilot-hp` / `npx hallpassai run copilot`)"
            : "copilot.env or copilot-hp shim missing",
        };
      }
      const { rcPath } = resolveShellRcTarget(homeDir, shell);
      const rcRaw = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, "utf8") : "";
      const ok = fs.existsSync(envPath) && rcRaw.includes(SHELL_START);
      return {
        ok,
        configPath: envPath,
        diskModel,
        diskReasoning: null,
        note: ok
          ? `copilot.env + ${path.basename(rcPath)} profile block active`
          : "copilot.env or shell profile block missing",
      };
    }
    if (agent === "cursor") {
      const ok = Boolean(saved?.token);
      return {
        ok,
        configPath: "Cursor → Settings → Models",
        diskModel: saved?.model || null,
        diskReasoning: null,
        note: ok
          ? "Credentials saved locally (set in Cursor → Settings → Models)"
          : "No stored Cursor credentials",
      };
    }
    if (agent === "default") {
      const ok = Boolean(saved?.token);
      return {
        ok,
        configPath: credentialsPath(homeDir),
        diskModel: saved?.model || null,
        diskReasoning: saved?.reasoning || null,
        note: ok
          ? "signed in (no tool configs modified — run `npx hallpassai run <tool>` or `npx hallpassai setup <tool>`)"
          : "No stored HallPass credentials",
      };
    }
    if (agent === "cline") {
      const providersPath = path.join(
        resolveClineDir(homeDir),
        "data",
        "settings",
        "providers.json",
      );
      const cfg = readJsonSafe(providersPath);
      const entry = cfg?.providers?.["openai-compatible"]?.settings;
      const ok = Boolean(
        cfg?.lastUsedProvider === "openai-compatible" &&
          entry?.apiKey &&
          entry?.baseUrl,
      );
      return {
        ok,
        configPath: providersPath,
        diskModel: entry?.model || saved?.model || null,
        diskReasoning: saved?.reasoning || null,
        note: ok
          ? "providers.json wired to HallPass (openai-compatible)"
          : "Cline providers.json missing or not wired to HallPass",
      };
    }
  } catch (err) {
    return { ok: false, configPath: agent, note: err.message };
  }
  return { ok: false, configPath: agent, note: "Unknown tool" };
}

export function switchAgentModel(
  agent,
  newModel,
  {
    homeDir = os.homedir(),
    shell = process.env.SHELL || "/bin/zsh",
    reasoningEffort = null,
    catalogModels = null,
  } = {},
) {
  const creds = readStoredCredentials(homeDir);
  const entry = creds.keys?.[agent];
  if (!entry?.token || !entry?.apiBase) {
    throw new Error(
      `${agent} is not configured yet. Pair it first at https://app.hallpassai.com/start.html#connect`,
    );
  }
  const effectiveModel = newModel || entry.model;
  const effectiveReasoning =
    reasoningEffort !== null && reasoningEffort !== undefined
      ? reasoningEffort
      : entry.reasoning || null;
  const modelsList =
    Array.isArray(catalogModels) && catalogModels.length
      ? catalogModels
      : [
          {
            id: effectiveModel,
            name: effectiveModel,
            protocols: ["messages", "responses", "chat/completions"],
          },
        ];
  return configureAgent(
    agent,
    {
      token: entry.token,
      apiBase: entry.apiBase,
      model: effectiveModel,
      models: modelsList,
    },
    {
      homeDir,
      shell,
      dryRun: false,
      reasoningEffort: effectiveReasoning,
      mode: entry.mode || "default",
    },
  );
}
