#!/usr/bin/env node
// test-consent.js: Checks consent-gate decisions against known tool calls.
// test-consent.js: Run with `node hooks/pre_tool_use/test-consent.js`. It exits non-zero on failure.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { decide } = require('./consent-gate.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-test-'));
const LOADED = path.join(dir, 'loaded.jsonl');
const NOT_LOADED = path.join(dir, 'not-loaded.jsonl');
fs.writeFileSync(LOADED, JSON.stringify({ type: 'assistant', message: { content: [
  { type: 'tool_use', name: 'Skill', input: { skill: 'asd-ste100' } }] } }) + '\n');
fs.writeFileSync(NOT_LOADED, JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n');
fs.writeFileSync(path.join(dir, 'body-ok.md'), 'Add the consent hook.\n\nThe hook asks before a push.\n');
fs.writeFileSync(path.join(dir, 'body-bad.md'), 'Add the hook; it asks before a push.\n');
fs.writeFileSync(path.join(dir, 'body-attr.md'), 'Add the hook.\n\nGenerated with [Claude Code](https://claude.ai/code)\n');

// [tool, input, transcript, expected decision id or 'allow'].
const bash = (command) => ({ command });
const CASES = [
  // Consent: each of these asks.
  ['Bash', bash('git push origin main'), LOADED, 'git-push'],
  ['Bash', bash('git -C /repo push'), LOADED, 'git-push'],
  ['Bash', bash('git switch main'), LOADED, 'git-branch'],
  ['Bash', bash('git checkout -b feat/x'), LOADED, 'git-branch'],
  ['Bash', bash('git pull --rebase'), LOADED, 'git-branch'],
  ['Bash', bash('git rebase origin/main'), LOADED, 'git-branch'],
  ['Bash', bash('git clone https://github.com/a/b.git'), LOADED, 'git-branch'],
  ['Bash', bash('git stash'), LOADED, 'git-stash'],
  ['Bash', bash('git stash pop'), LOADED, 'git-stash'],
  ['Bash', bash('git worktree add ../wt feat/x'), LOADED, 'git-worktree'],
  ['Bash', bash('python3 -m venv .venv'), LOADED, 'venv'],
  ['Bash', bash('uv venv'), LOADED, 'venv'],
  ['Bash', bash('dvc add data/raw'), LOADED, 'dvc'],
  ['Bash', bash('dvc pull'), LOADED, 'dvc'],
  ['Bash', bash('bash run_eval.sh --clips 10'), LOADED, 'eval-run'],
  ['Bash', bash('cd develop && bash start.sh customers/dexterity.yaml'), LOADED, 'eval-run'],
  ['Bash', bash('gh pr merge 12'), LOADED, 'gh-pr'],
  ['Bash', bash('gh pr ready 12'), LOADED, 'gh-pr'],

  // Commits and PR bodies: STE gate first, then lint, then consent.
  ['Bash', bash('git commit -m "add the consent hook"'), NOT_LOADED, 'ste-not-loaded'],
  ['Bash', bash('git commit -m "add the hook; it asks first"'), LOADED, 'ste-lint'],
  ['Bash', bash('git commit -m "add the consent hook"'), LOADED, 'git-commit'],
  ['Bash', bash(`git commit -m "$(cat <<'EOF'\nfeat(hooks): add the consent hook\n\nThe hook asks before a push.\nEOF\n)"`), LOADED, 'git-commit'],
  ['Bash', bash(`git commit -m "$(cat <<'EOF'\nfeat(hooks): add the hook\n\nIt asks; then it runs.\nEOF\n)"`), LOADED, 'ste-lint'],
  ['Bash', bash(`gh pr create --title "add the hook" --body-file ${dir}/body-ok.md`), LOADED, 'gh-pr'],
  ['Bash', bash(`gh pr create --title "add the hook" --body-file ${dir}/body-bad.md`), LOADED, 'ste-lint'],
  ['Bash', bash(`gh pr create --title "add the hook" --body-file ${dir}/body-attr.md`), LOADED, 'ai-attribution'],
  ['Bash', bash('gh pr edit 12 --body "Add the hook; it asks."'), LOADED, 'ste-lint'],
  ['Bash', bash('git commit --amend --no-edit'), NOT_LOADED, 'git-commit'],

  // A message on stdin from a heredoc is checked like an -m message.
  ['Bash', bash("git commit -q -F - <<'EOF'\nfeat(x): add the hook\n\nThe hook asks first.\nEOF"), LOADED, 'git-commit'],
  ['Bash', bash("git commit -q -F - <<'EOF'\nfeat(x): add the hook\n\nThe hook asks; it is fine.\nEOF"), LOADED, 'ste-lint'],
  ['Bash', bash("git commit -F - <<EOF\nfeat(x): add the hook\nEOF"), NOT_LOADED, 'ste-not-loaded'],
  ['Bash', bash("git commit -F - <<'EOF'\nfeat(x): add it\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF"), LOADED, 'ai-attribution'],
  ['Bash', bash("gh pr create --title \"add the hook\" --body-file - <<'EOF'\nThe hook asks; it is fine.\nEOF"), LOADED, 'ste-lint'],

  // Other commands that make a commit ask too. Read-only commands with a similar name pass.
  ['Bash', bash('git merge --ff-only origin/main'), NOT_LOADED, 'git-commit'],
  ['Bash', bash('git revert --no-edit HEAD'), NOT_LOADED, 'git-commit'],
  ['Bash', bash('git cherry-pick abc123'), NOT_LOADED, 'git-commit'],
  ['Bash', bash('git am fix.patch'), NOT_LOADED, 'git-commit'],
  ['Bash', bash('git merge-base HEAD origin/main'), NOT_LOADED, 'allow'],
  ['Bash', bash('git log --grep=revert'), NOT_LOADED, 'allow'],
  ['Bash', bash('gh pr checkout 12'), NOT_LOADED, 'gh-branch'],
  ['Bash', bash('gh repo clone owner/repo'), NOT_LOADED, 'gh-branch'],
  ['Bash', bash('gh pr view 12 --json title'), NOT_LOADED, 'allow'],
  ['Bash', bash('gh issue create --title "x" --body "Co-Authored-By: Claude <noreply@anthropic.com>"'), LOADED, 'ai-attribution'],
  ['Bash', bash('gh issue create --title "x" --body "Tests fail; see log."'), NOT_LOADED, 'allow'],

  // Identity: writes are denied, reads pass.
  ['Bash', bash('git config user.email bot@example.com'), LOADED, 'git-identity'],
  ['Bash', bash('git config --global user.name "Claude"'), LOADED, 'git-identity'],
  ['Bash', bash('git config user.email'), LOADED, 'allow'],
  ['Bash', bash('git config --get user.name'), LOADED, 'allow'],
  ['Bash', bash('git config user.name; git config user.email >/dev/null'), LOADED, 'allow'],

  // Data that only mentions an action is not the action.
  ['Bash', bash("cat > /tmp/run.sh <<'EOF'\ngit push origin main\nbash run_eval.sh\nEOF"), NOT_LOADED, 'allow'],
  ['Bash', bash('git commit-tree abc -m "x; y"'), NOT_LOADED, 'allow'],
  ['Write', { file_path: '/ssd/repo/open.sh', content: 'url=https://claude.ai/code/session_x\n' }, NOT_LOADED, 'allow'],
  ['Bash', bash('git commit -m "add the hook" -m "Start the server. Launch the eval."'), LOADED, 'git-commit'],

  // Ordinary commands that must pass without a prompt.
  ['Bash', bash('git status'), NOT_LOADED, 'allow'],
  ['Bash', bash('git log --oneline -5'), NOT_LOADED, 'allow'],
  ['Bash', bash('git diff origin/main'), NOT_LOADED, 'allow'],
  ['Bash', bash('git fetch origin main'), NOT_LOADED, 'allow'],
  ['Bash', bash('git stash list'), NOT_LOADED, 'allow'],
  ['Bash', bash('git branch --show-current'), NOT_LOADED, 'allow'],
  ['Bash', bash('git worktree list'), NOT_LOADED, 'allow'],
  ['Bash', bash('gh pr view 12 --json body'), NOT_LOADED, 'allow'],
  ['Bash', bash('gh pr list'), NOT_LOADED, 'allow'],
  ['Bash', bash('dvc status'), NOT_LOADED, 'allow'],
  ['Bash', bash('pytest -q tests/unit'), NOT_LOADED, 'allow'],
  ['Bash', bash('echo "then run git push"'), NOT_LOADED, 'allow'],
  ['Bash', bash('rg "git commit" docs/'), NOT_LOADED, 'allow'],
  ['Bash', bash('grep -n start.sh README.md'), NOT_LOADED, 'allow'],
  ['Bash', bash('cat develop/start.sh'), NOT_LOADED, 'allow'],
  ['Bash', bash('./customers/john-deere-vla/build/start.sh install'), LOADED, 'eval-run'],
  ['Bash', bash('python3 scripts/run_eval.py --ep 5'), LOADED, 'eval-run'],
  ['Bash', bash('bash -n experiments/run_eval.sh'), NOT_LOADED, 'allow'],
  ['Bash', bash('bash run_eval.sh --help'), NOT_LOADED, 'allow'],
  ['Bash', bash('for f in build.sh start.sh; do cat $f; done'), NOT_LOADED, 'allow'],
  ['Bash', bash('customers/berkshiregrey/build/start.sh down'), LOADED, 'eval-run'],

  // Edit and Write: comments and docs need the skill, and the added text must pass the lint.
  ['Write', { file_path: '/ssd/repo/a.py', content: '# a.py: Reads the config.\nx = 1\n' }, NOT_LOADED, 'ste-not-loaded'],
  ['Write', { file_path: '/ssd/repo/a.py', content: '# a.py: Reads the config.\nx = 1\n' }, LOADED, 'allow'],
  ['Write', { file_path: '/ssd/repo/a.py', content: '# a.py: Reads the config; it is fast.\nx = 1\n' }, LOADED, 'ste-lint'],
  ['Write', { file_path: '/ssd/repo/a.py', content: '#!/usr/bin/env python3\nx = 1\n' }, NOT_LOADED, 'allow'],
  ['Write', { file_path: '/ssd/repo/data.json', content: '{"a": 1}\n' }, NOT_LOADED, 'allow'],
  ['Write', { file_path: '/tmp/claude-1000/s/1/scratchpad/x.py', content: '# quick check; temporary\n' }, NOT_LOADED, 'allow'],
  ['Write', { file_path: '/ssd/repo/docs/guide.md', content: 'Start the server.\n' }, NOT_LOADED, 'ste-not-loaded'],
  ['Write', { file_path: '/home/u/.claude/projects/p/memory/x.md', content: 'A note; short.\n' }, NOT_LOADED, 'allow'],
  ['Edit', { file_path: '/ssd/repo/a.py', old_string: 'x = 1', new_string: 'x = 2' }, NOT_LOADED, 'allow'],
  ['Edit', { file_path: '/ssd/repo/a.py', old_string: '# Old text; kept.\nx = 1', new_string: '# Old text; kept.\nx = 2' }, LOADED, 'allow'],
  ['Edit', { file_path: '/ssd/repo/a.py', old_string: 'x = 1', new_string: '# Units are mm; see spec.\nx = 1' }, LOADED, 'ste-lint'],
  ['Edit', { file_path: '/ssd/repo/a.js', old_string: 'x = 1', new_string: '// Units are mm.\nx = 1' }, NOT_LOADED, 'ste-not-loaded'],
  ['Edit', { file_path: '/ssd/repo/a.py', old_string: 'x', new_string: 'Co-Authored-By: Claude <noreply@anthropic.com>' }, LOADED, 'ai-attribution'],
  ['Edit', { file_path: '/tmp/dotclaude/hooks/pre_tool_use/cases.js', old_string: 'x', new_string: "'Generated with [Claude Code]'" }, LOADED, 'allow'],
];

let failures = 0;
for (const [tool, input, transcript, want] of CASES) {
  const d = decide(tool, input, transcript, dir);
  const got = d ? d.id : 'allow';
  const ok = got === want;
  if (!ok) failures++;
  const what = input.command || `${input.file_path} ${JSON.stringify(input.content || input.new_string).slice(0, 50)}`;
  console.log(`${ok ? 'ok  ' : 'BAD '} ${got.padEnd(15)} ${ok ? '' : `(want ${want}) `}${tool} ${what.split('\n')[0].slice(0, 90)}`);
}
fs.rmSync(dir, { recursive: true });
console.log(`\n${failures === 0 ? 'PASS' : `FAIL — ${failures} problem(s)`}`);
process.exit(failures === 0 ? 0 : 1);
