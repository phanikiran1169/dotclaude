#!/usr/bin/env node
// consent-gate.js: PreToolUse hook that asks the user before outward or state-changing actions.
// consent-gate.js: It also denies AI attribution, git identity changes and text that skips asd-ste100.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { GIT, maskQuoted } = require('./block-dangerous-commands.js');

const HOME = os.homedir();
const LOG_DIR = path.join(HOME, '.claude', 'hooks-logs');
const STE_LINT = path.join(HOME, '.claude', 'skills', 'asd-ste100', 'scripts', 'ste-lint.py');

const re = (s) => new RegExp(s);

// Actions that need the user's yes each time. The hook answers `ask`, so the user sees a prompt.
const ASK_RULES = [
  { id: 'git-commit',   regex: re(GIT + String.raw`(?:commit|merge|revert|cherry-pick|am)(?![-\w])`), reason: 'commit needs your yes' },
  { id: 'git-push',     regex: re(GIT + String.raw`push\b`),                                    reason: 'push needs your yes' },
  { id: 'gh-pr',        regex: /\bgh\s+pr\s+(?:create|edit|ready|merge|close|reopen|comment|review)\b/, reason: 'pull request change needs your yes' },
  { id: 'git-branch',   regex: re(GIT + String.raw`(?:switch|checkout|pull|rebase|clone)\b`),  reason: 'branch or checkout change needs your yes' },
  { id: 'gh-branch',    regex: /\bgh\s+(?:pr\s+checkout|repo\s+clone)\b/,                         reason: 'branch or clone change needs your yes' },
  { id: 'git-stash',    regex: re(GIT + String.raw`stash(?!\s+(?:list|show)\b)`),               reason: 'stash needs your yes' },
  { id: 'git-worktree', regex: re(GIT + String.raw`worktree\s+add\b`),                          reason: 'worktree needs your yes' },
  { id: 'venv',         regex: /\bpython[\d.]*\s+-m\s+venv\b|\bvirtualenv\b|\buv\s+venv\b|\bconda\s+(?:env\s+)?create\b/, reason: 'new venv needs your yes' },
  { id: 'dvc',          regex: /\bdvc\s+(?:add|pull|push)\b/,                                   reason: 'dvc change needs your yes' },
  // Matches a run of the script, not a mention of its name, such as `grep start.sh README.md`.
  // `bash -n` and `--help` run nothing, so they pass.
  { id: 'eval-run',     regex: /(?:^|[;&|(]\s*|(?:^|[\s;&|(])(?:ba|z)?sh\s+(?!-n\b)(?:-\S+\s+)*|\bpython[\d.]*\s+(?:-\S+\s+)*|\bexec\s+)(?:\.?\/?[^\s;&|]*\/)?(?:run_eval\w*\.(?:sh|py)|start\.sh)\b(?!\s+(?:-h|--help)\b)/, reason: 'eval or server start needs your yes' },
];

// Text that marks AI authorship. Same scope as git-hooks/strip-ai-attribution.sh.
// A session URL such as claude.ai/code/session_... is not attribution.
const ATTRIBUTION = /co-authored-by:[^\n]*(?:claude|anthropic)|^[a-z-]+-by:[^\n]*noreply@anthropic\.com|generated with \[?claude code|^claude-session:/im;

// Writing to an identity setting. Reading it (`git config user.email`) has no value argument.
const IDENTITY_WRITE = re(GIT + String.raw`config\s+(?:--(?:global|local|system)\s+)?user\.(?:name|email)\s+(?!--)[^\s;&|<>]`);

// Synonym rotation is a lexical rule. The asd-ste100 skill makes lexical rules advisory for
// commits, pull requests and docs.
const STE_DISABLED = 'synonym-rotation';

// Files that hold attribution patterns as data: the hooks and their tests.
const ATTRIBUTION_EXEMPT = /\/(?:dotclaude|\.claude)\/(?:hooks|git-hooks)\//;

// Prose that the asd-ste100 skill covers outside code: docs. Scratch, plans and memory are exempt.
const WRITING_EXEMPT = /^(?:\/tmp\/|\/var\/tmp\/)|\/\.claude\/(?:projects|plans|todos)\//;
const HASH_COMMENT = /\.(?:py|sh|bash|zsh|ya?ml|toml|cfg|conf|ini)$|(?:^|\/)(?:Dockerfile|Makefile)$/;
const SLASH_COMMENT = /\.(?:js|mjs|cjs|ts|tsx|jsx|c|cc|cpp|h|hpp|go|rs|java)$/;

function log(data) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'consent-gate', ...data }) + '\n');
  } catch {}
}

function readFile(p, cwd) {
  try {
    return fs.readFileSync(path.isAbsolute(p) ? p : path.join(cwd || '.', p), 'utf8');
  } catch {
    return '';
  }
}

// The command with quoted text and heredoc bodies blanked. Both are data, so a heredoc that
// writes a script that mentions `git push` does not count as a push.
function shellOnly(cmd) {
  const noHeredoc = cmd.replace(/(<<-?\s*'?(\w+)'?\n)[\s\S]*?\n(\s*\2\b)/g, '$1\n$3');
  return maskQuoted(noHeredoc);
}

// The argument values of one or more flags, such as every `-m` of a commit. Handles double and
// single quotes, `$(cat <<'EOF' ... EOF)` heredocs and bare words.
function flagValues(cmd, flags) {
  const out = [];
  const f = flags.map((x) => x.replace(/[-]/g, '\\-')).join('|');
  const rx = new RegExp(String.raw`(?:^|\s)(?:${f})(?:=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)`, 'g');
  for (const m of cmd.matchAll(rx)) {
    let v = m[1];
    const heredoc = v.startsWith('"$(cat') ? cmd.slice(m.index).match(/<<-?\s*'?(\w+)'?\n([\s\S]*?)\n\s*\1\b/) : null;
    if (heredoc) v = heredoc[2];
    else if (/^["']/.test(v)) v = v.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    out.push(v);
  }
  return out;
}

// The text of a file flag. The value `-` means stdin, which a heredoc in the command supplies.
function fileText(p, cmd, cwd) {
  if (p !== '-') return readFile(p, cwd);
  const heredoc = cmd.match(/<<-?\s*(['"]?)(\w+)\1\n([\s\S]*?)\n\s*\2\b/);
  return heredoc ? heredoc[3] : '';
}

// The prose an action publishes: a commit message, a PR or issue title and body, or a comment.
function publishedText(cmd, cwd) {
  const masked = shellOnly(cmd);
  if (re(GIT + String.raw`commit(?![-\w])`).test(masked)) {
    const files = flagValues(cmd, ['-F', '--file']).map((p) => fileText(p, cmd, cwd));
    return [...flagValues(cmd, ['-m', '--message']), ...files].join('\n\n');
  }
  if (/\bgh\s+(?:pr|issue)\s+(?:create|edit|comment|review)\b/.test(masked)) {
    const files = flagValues(cmd, ['-F', '--body-file']).map((p) => fileText(p, cmd, cwd));
    return [...flagValues(cmd, ['-t', '--title', '-b', '--body']), ...files].join('\n\n');
  }
  return '';
}

// Comment text and doc text that an Edit or Write adds. Lines that the Edit only keeps are left
// out, so old text that breaks a rule does not block a new change.
function addedProse(toolName, input) {
  const file = input?.file_path || '';
  if (!file || WRITING_EXEMPT.test(file)) return '';
  const pairs = toolName === 'Write'
    ? [['', input.content || '']]
    : (input.edits || [input]).map((e) => [e.old_string || '', e.new_string || '']);
  const added = [];
  for (const [oldText, newText] of pairs) {
    const kept = new Set(oldText.split('\n'));
    added.push(...newText.split('\n').filter((l) => !kept.has(l)), '');
  }
  if (/\.md$/i.test(file)) return added.join('\n');
  const marker = HASH_COMMENT.test(file) ? /^\s*#(?!!)\s?(.*)$/ : SLASH_COMMENT.test(file) ? /^\s*\/\/\s?(.*)$/ : null;
  if (!marker) return '';
  // Consecutive comment lines form one paragraph. Any other line ends the paragraph.
  return added.map((l) => (l.match(marker) || [null, ''])[1]).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// True when this session loaded the asd-ste100 skill, by the Skill tool or by a /asd-ste100 command.
function steLoaded(transcriptPath) {
  if (!transcriptPath) return false;
  const t = readFile(transcriptPath);
  return /"skill"\s*:\s*"asd-ste100"|<command-name>\/asd-ste100<\/command-name>/.test(t);
}

// Hard ste-lint findings for a text, as short lines. Empty when the linter is not installed.
function steViolations(text) {
  if (!text.trim() || !fs.existsSync(STE_LINT)) return [];
  const r = spawnSync('python3', [STE_LINT, '--json', '--disable', STE_DISABLED], { input: text, encoding: 'utf8', timeout: 10000 });
  try {
    return JSON.parse(r.stdout).violations
      .filter((v) => v.level === 'advisory-free')
      .map((v) => `line ${v.line}: ${v.rule} [${v.match}]`);
  } catch {
    return [];
  }
}

// The decision for one tool call: { decision: 'deny' | 'ask', id, reason } or null to allow.
function decide(toolName, input, transcriptPath, cwd) {
  let text = '';
  if (toolName === 'Bash') {
    const cmd = input?.command || '';
    const masked = shellOnly(cmd);
    if (IDENTITY_WRITE.test(masked)) {
      return { decision: 'deny', id: 'git-identity', reason: 'do not change git user.name or user.email' };
    }
    text = publishedText(cmd, cwd);
    if (ATTRIBUTION.test(text)) {
      return { decision: 'deny', id: 'ai-attribution', reason: 'remove the AI attribution from the text' };
    }
    const writes = text.trim() !== '' && !/\bgh\s+issue\b/.test(cmd);
    if (writes && !steLoaded(transcriptPath)) {
      return { decision: 'deny', id: 'ste-not-loaded', reason: 'load the asd-ste100 skill, then write this text again' };
    }
    const found = writes ? steViolations(text) : [];
    if (found.length) {
      return { decision: 'deny', id: 'ste-lint', reason: `fix these asd-ste100 errors, then retry: ${found.slice(0, 5).join('; ')}` };
    }
    const rule = ASK_RULES.find((r) => r.regex.test(masked));
    return rule ? { decision: 'ask', id: rule.id, reason: rule.reason } : null;
  }
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'MultiEdit') {
    const file = input?.file_path || '';
    const all = toolName === 'Write' ? input.content : (input.edits || [input]).map((e) => e.new_string).join('\n');
    if (!ATTRIBUTION_EXEMPT.test(file) && ATTRIBUTION.test(all || '')) {
      return { decision: 'deny', id: 'ai-attribution', reason: 'remove the AI attribution from the file' };
    }
    text = addedProse(toolName, input);
    if (!text.trim()) return null;
    if (!steLoaded(transcriptPath)) {
      return { decision: 'deny', id: 'ste-not-loaded', reason: 'load the asd-ste100 skill, then write these comments or docs again' };
    }
    const found = steViolations(text);
    if (found.length) {
      return { decision: 'deny', id: 'ste-lint', reason: `fix these asd-ste100 errors in the added text, then retry: ${found.slice(0, 5).join('; ')}` };
    }
  }
  return null;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const data = JSON.parse(raw);
    const { tool_name, tool_input, transcript_path, cwd, session_id } = data;
    const d = decide(tool_name, tool_input, transcript_path, cwd);
    if (!d) return console.log('{}');
    log({ level: d.decision === 'deny' ? 'BLOCKED' : 'ASK', id: d.id, tool: tool_name,
      target: tool_input?.command?.slice(0, 200) || tool_input?.file_path, session_id, cwd });
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: d.decision,
        permissionDecisionReason: `[${d.id}] ${d.reason}`,
      },
    }));
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { ASK_RULES, decide, addedProse, publishedText, flagValues, steLoaded, steViolations };
}
