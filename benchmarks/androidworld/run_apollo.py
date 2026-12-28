"""Runs Google's AndroidWorld benchmark with apollo-run as the agent.

AndroidWorld (https://github.com/google-research/android_world, Apache-2.0) sets each task up on
an API 33 emulator and scores it by reading the device state afterwards. This script asks
AndroidWorld for a task, turns its goal into a one-step apollo test, runs `apollo-run run` against the
same emulator, and then asks AndroidWorld whether the task succeeded. apollo never sees the
checker; AndroidWorld never sees apollo's own verdict.

With --agent=claude_mcp, headless Claude Code drives the same emulator instead, through apollo's
MCP host tools (acquire_device, observe_device, act_on_device, release_device), so the model's key or
subscription token belongs to Claude Code and apollo holds none.

Information-retrieval tasks need a typed answer. The goal asks the agent to end its `done` reason
(or Claude Code's final reply) with `ANSWER: <answer>`; the script reads that line from the run's artifacts and hands it to
AndroidWorld as the answer, the same way AndroidWorld's own agents use their `answer` action.

Usage (emulator already running with -grpc 8554, apps set up once with --perform_emulator_setup):

  python benchmarks/androidworld/run_apollo.py \
      --apollo_bin packages/cli/dist/bin.js \
      --model anthropic/claude-sonnet-5-5 \
      --tasks ContactsAddContact,ClockStopWatchRunning \
      --output_dir ~/aw-results

Writes <output_dir>/results.jsonl (one line per task episode) and <output_dir>/summary.md.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import random
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import traceback
from collections.abc import Iterator, Sequence

from absl import app
from absl import flags

# grpc (android_env) logs at INFO level in a forked child before exec, e.g. "FD from fork parent
# still in poll list", into the output AndroidWorld parses from adb ("invalid literal for int()" in
# SimpleSmsResend's setup). Set before grpc is first imported, so its core reads it.
os.environ.setdefault('GRPC_VERBOSITY', 'ERROR')

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]

_ADB_PATH = flags.DEFINE_string('adb_path', shutil.which('adb') or 'adb', 'Path to adb.')
_CONSOLE_PORT = flags.DEFINE_integer('console_port', 5554, 'Emulator console port.')
_GRPC_PORT = flags.DEFINE_integer('grpc_port', 8554, 'Emulator gRPC port (emulator -grpc).')
_EMULATOR_SETUP = flags.DEFINE_boolean(
    'perform_emulator_setup', False, 'Install and set up the AndroidWorld apps first (once per emulator).'
)
_TASKS = flags.DEFINE_list('tasks', None, 'Task names to run (default: the whole AndroidWorld suite).')
_SHARD_INDEX = flags.DEFINE_integer('shard_index', 0, 'This shard (0-based); tasks are dealt round-robin.')
_NUM_SHARDS = flags.DEFINE_integer('num_shards', 1, 'How many shards split the task list.')
_N_COMBINATIONS = flags.DEFINE_integer('n_task_combinations', 1, 'Parameter combinations per task.')
_SEED = flags.DEFINE_integer('seed', 30, 'Seed for task parameters (AndroidWorld run.py default: 30).')
_APOLLO_BIN = flags.DEFINE_string(
    'apollo_bin', str(_REPO_ROOT / 'packages/cli/dist/bin.js'), 'The apollo CLI entry (bin.js).'
)
_MODEL = flags.DEFINE_string('model', 'anthropic/claude-sonnet-5-5', 'apollo model for every role without its own.')
_ROLE_MODELS = {
    role: flags.DEFINE_string(f'{role}_model', None, f'apollo model for the {role} role only (default: --model).')
    for role in ('planner', 'grounder', 'verifier')
}
_MODELS_FILE = flags.DEFINE_string(
    'models_file', None, 'A full apollo models config; overrides --model and the per-role model flags.')
_ALLOW_MIXED_MODELS = flags.DEFINE_boolean(
    'allow_mixed_models', False,
    'Add to an --output_dir that holds results from other models (the summary then blends them).')
_PROFILE = flags.DEFINE_enum('profile', 'flash', ['flash', 'pro'], 'apollo agent profile.')
_STEP_FACTOR = flags.DEFINE_float(
    'step_factor', 10.0, 'Action budget = complexity * step_factor (AndroidWorld default: 10).'
)
# A flat $1 stopped the long multi-item tasks (60 actions at about $0.03 each) before their action cap.
_MIN_TASK_COST_USD = 1.0
_COST_PER_ACTION = flags.DEFINE_float(
    'cost_per_action_usd', 0.05,
    'Default cost cap per allowed action of a task (Sonnet 5.5 for every role spends about $0.03 an '
    'action; raise it for a pricier model, e.g. 0.10 with an Opus planner).',
    lower_bound=0.01,
)
_MAX_COST_PER_TASK = flags.DEFINE_float(
    'max_cost_usd_per_task', None,
    f'apollo cost cap per task (default: --cost_per_action_usd per allowed action, at least '
    f'${_MIN_TASK_COST_USD:.0f}).',
    lower_bound=0.05,
)
_MAX_TOTAL_COST = flags.DEFINE_float('max_total_cost_usd', 50.0, 'Stop starting tasks past this total.')
_AGENT = flags.DEFINE_enum(
    'agent', 'apollo', ['apollo', 'claude_mcp'],
    'apollo: `apollo-run run` plans and acts with its own agent (needs an LLM key for --model). '
    'claude_mcp: headless Claude Code drives the device through apollo\'s MCP host tools '
    '(observe_device/act_on_device); apollo holds no key, Claude Code needs ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN.',
)
_CLAUDE_BIN = flags.DEFINE_string('claude_bin', shutil.which('claude') or 'claude', 'Claude Code CLI (claude_mcp).')
_CLAUDE_MODEL = flags.DEFINE_string('claude_model', 'sonnet', 'Claude Code --model (claude_mcp).')
_CLAUDE_ACTIONS = flags.DEFINE_enum(
    'claude_actions', 'any', ['any', 'one', 'batch'],
    'claude_mcp: how many actions per act_on_device call the prompt asks for. any: say nothing (the tool '
    'allows a list); one: exactly one action per call; batch: a list of the actions that act on the current '
    'screen (such as every field of a form), one per call otherwise. For comparing model calls per task.',
)
_TIME_BUDGET_S = flags.DEFINE_integer(
    'time_budget_s', 0, 'Stop starting tasks after this many seconds (0: no limit); CI jobs have a 6 h cap.'
)
_SUMMARIZE_ONLY = flags.DEFINE_boolean(
    'summarize_only', False, 'Only (re)write summary.md from <output_dir>/results.jsonl (merged shards).'
)
_OUTPUT_DIR = flags.DEFINE_string(
    'output_dir', os.path.expanduser('~/androidworld-results'),
    'Where results and apollo artifacts go. Keep it outside this git checkout: apollo does not trust '
    'a models config inside the workspace or its checkout.',
)

# The answer line the goal asks for. Matched on decoded JSON strings, not raw JSON text, so quotes
# and backslashes in the answer survive. A line that starts with it wins over one that has it later.
_ANSWER_LINE_RE = re.compile(r'^[\s>*_`-]*ANSWER:\s*(.+?)\s*$', re.MULTILINE)
_ANSWER_ANY_RE = re.compile(r'ANSWER:\s*(.+?)\s*$', re.MULTILINE)
# The instruction itself, echoed wherever apollo records the step text.
_ANSWER_PLACEHOLDERS = ('<the answer>', '&lt;the answer&gt;')


# What the agent may do beyond apollo's default policy. AndroidWorld tasks start on the home screen
# and often span several apps, so the agent must be able to go home and move between apps (it opens
# them from the launcher: launch_app only names a test's own app). `apollo-run run` may leave the app
# anyway; leave-app is for the claude_mcp agent's host mode. Permission prompts may appear.
ALLOW = ('leave-app', 'set-permissions')


def _goal_text(task, is_answer_task: bool) -> str:
  parts = [
      task.goal.strip(),
      'The device starts on the home screen; open apps from the launcher or the app drawer.',
  ]
  if is_answer_task:
    parts.append(
        'This task asks a question. Do not change any data. When you know the answer, '
        + ('finish with done and make the last line of your reason' if _AGENT.value == 'apollo'
           else 'make the last line of your final reply')
        + ' exactly "ANSWER: <the answer>" (only the answer, in the format the question asks for).'
    )
  return ' '.join(parts)


def _write_workspace(ws: pathlib.Path, name: str, goal: str, max_actions: int, timeout_s: int,
                     max_cost_usd: float) -> None:
  (ws / 'tests').mkdir(parents=True, exist_ok=True)
  (ws / 'env').mkdir(parents=True, exist_ok=True)
  (ws / 'apollo.config.yaml').write_text('paths:\n  tests: tests\n  env: env\n', encoding='utf-8')
  (ws / 'env' / 'dev.yaml').write_text('app: {}\n', encoding='utf-8')
  test = {
      'name': name,
      'tags': ['androidworld'],
      'timeout_s': timeout_s,
      'max_actions': max_actions,
      # In the test itself: apollo's --max-cost-usd can only lower its $1 default, never raise it.
      'max_cost_usd': max_cost_usd,
      'steps': [goal],
  }
  # JSON is valid YAML and quotes the goal safely.
  (ws / 'tests' / 'task.yaml').write_text(json.dumps(test, indent=2), encoding='utf-8')


def _clean_answer(value: str) -> str:
  v = value.strip()
  for _ in range(3):  # Markdown emphasis, code ticks and quotes around the answer, in any order.
    v = v.strip().strip('*_`').strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
      v = v[1:-1]
  return v.strip()


def _answers_in(text: str) -> list[str]:
  found = [m.group(1) for m in _ANSWER_LINE_RE.finditer(text)]
  if not found:
    found = [m.group(1) for m in _ANSWER_ANY_RE.finditer(text)]
  answers = []
  for raw in found:
    value = _clean_answer(raw)
    if value and not value.startswith(_ANSWER_PLACEHOLDERS):
      answers.append(value)
  return answers


def _strings(obj) -> Iterator[str]:
  if isinstance(obj, str):
    yield obj
  elif isinstance(obj, dict):
    for v in obj.values():
      yield from _strings(v)
  elif isinstance(obj, list):
    for v in obj:
      yield from _strings(v)


def _json_documents(path: pathlib.Path) -> Iterator[object]:
  try:
    text = path.read_text(encoding='utf-8', errors='replace')
  except OSError:
    return
  chunks = text.splitlines() if path.suffix == '.jsonl' else [text]
  for chunk in chunks:
    try:
      yield json.loads(chunk)
    except ValueError:
      continue


def _find_answer(artifacts: pathlib.Path) -> str | None:
  """The agent's "ANSWER: ..." line: from the test's final message (the done reason) if it has one,
  else the last one anywhere in apollo's JSON artifacts (events in the order they happened)."""
  for doc in _json_documents(artifacts / 'summary.json'):
    for test in (doc.get('tests') or []) if isinstance(doc, dict) else []:
      answers = _answers_in(str(test.get('message') or ''))
      if answers:
        return answers[-1]
  found = None
  for path in sorted(artifacts.rglob('*')):
    if not path.is_file() or path.suffix not in ('.json', '.jsonl'):
      continue
    for doc in _json_documents(path):
      for text in _strings(doc):
        answers = _answers_in(text)
        if answers:
          found = answers[-1]
  return found


def _apollo_summary(artifacts: pathlib.Path) -> dict:
  try:
    data = json.loads((artifacts / 'summary.json').read_text(encoding='utf-8'))
  except (OSError, ValueError):
    return {}
  test = (data.get('tests') or [{}])[0]
  message = test.get('message') or ''
  return {
      'apollo_status': test.get('status'),
      'apollo_reason': test.get('reason'),
      # The message starts with the step's whole goal: keep its end, where the error is.
      'apollo_message': message if len(message) <= 500 else f'{message[:200]} … {message[-300:]}',
      # Decided on the whole message, which the record cuts.
      'apollo_agent_error': any(m in message for m in _AGENT_ERRORS),
      'cost_usd': data.get('costUsd') or 0.0,
  }


# apollo's model id: provider/model (packages/providers ModelId), here without spaces or YAML specials.
_MODEL_ID_RE = re.compile(r'^[A-Za-z0-9._-]+/[A-Za-z0-9._:@/+-]+$')


def _role_models() -> dict[str, str]:
  """The per-role models given on the command line, checked; empty when none."""
  roles = {role: flag.value for role, flag in _ROLE_MODELS.items() if flag.value}
  given = ', '.join(f'--{r}_model' for r in roles)
  for name, model in [('model', _MODEL.value), *((f'{r}_model', m) for r, m in roles.items())]:
    if not _MODEL_ID_RE.fullmatch(model):
      raise app.UsageError(f'--{name} must look like provider/model, got {model!r}')
  if roles and _AGENT.value != 'apollo':
    raise app.UsageError(f'{given} only apply to --agent=apollo (claude_mcp uses --claude_model)')
  if roles and _MODELS_FILE.value:
    raise app.UsageError(f'give per-role models in the roles section of --models_file, not with {given}')
  if _MODELS_FILE.value and not pathlib.Path(_MODELS_FILE.value).is_file():
    raise app.UsageError(f'--models_file {_MODELS_FILE.value} is not a file')
  if 'verifier' in roles and _PROFILE.value != 'pro':
    print('Note: --verifier_model has no effect with --profile=flash, which makes no verifier calls.', flush=True)
  return roles


def _models_yaml(default: str, roles: dict[str, str]) -> str:
  """The apollo models config the harness writes when no --models_file is given."""
  # 120 s per call: 60 s planner calls timed out now and then and ended the task.
  lines = ['models:', f'  default: {json.dumps(default)}', '  timeout_ms: 120000', '  retry: { max_attempts: 3 }']
  if roles:
    lines.append('  roles:')
    lines += [f'    {role}: {{ model: {json.dumps(model)} }}' for role, model in roles.items()]
  return '\n'.join(lines) + '\n'


# apollo's roles, and the variables it reads over its models config (packages/providers config.ts);
# empty ones are ignored. The harness passes its environment through to apollo.
_APOLLO_ROLES = ('planner', 'grounder', 'verifier', 'summarizer')
_MODEL_ENV = ('APOLLO_MODEL', *(f'APOLLO_MODEL_{r.upper()}' for r in _APOLLO_ROLES))


def _models_label(roles: dict[str, str]) -> str:
  """Which models a run used, for results.jsonl and summary.md; the same setup gives the same label."""
  if _AGENT.value != 'apollo':
    return f'{_AGENT.value}: {_CLAUDE_MODEL.value}'
  if _MODELS_FILE.value:
    # The content, not the name: the same file under another path is the same setup.
    digest = hashlib.sha256(pathlib.Path(_MODELS_FILE.value).read_bytes()).hexdigest()[:12]
    env = [f'{k}={os.environ[k]}' for k in _MODEL_ENV if os.environ.get(k)]
    label = f'models file (sha256 {digest})' + (f' (env {" ".join(env)})' if env else '')
    return f'{label}, profile pro' if _PROFILE.value == 'pro' else label
  # The model each role gets (environment over flag over default), listed only where it differs from the
  # default, and not for the verifier, which flash never calls.
  default = os.environ.get('APOLLO_MODEL') or _MODEL.value
  used = {}
  for role in _APOLLO_ROLES:
    model = os.environ.get(f'APOLLO_MODEL_{role.upper()}') or roles.get(role) or default
    if model != default and not (role == 'verifier' and _PROFILE.value != 'pro'):
      used[role] = model
  label = ', '.join([default, *(f'{role}: {model}' for role, model in used.items())])
  return f'{label}, profile pro' if _PROFILE.value == 'pro' else label


def _task_cost_cap(max_actions: int) -> float:
  """One task's cost cap: --max_cost_usd_per_task, or a price per allowed action (at least $1)."""
  if _MAX_COST_PER_TASK.value is not None:
    return _MAX_COST_PER_TASK.value
  return max(_MIN_TASK_COST_USD, round(_COST_PER_ACTION.value * max_actions, 2))


# Step errors that are the agent's own doing, though apollo reports them like infrastructure errors.
_AGENT_ERRORS = ('refused by policy', 'over the context budget')


def _apollo_infra_error(record: dict) -> str | None:
  """Why an unsuccessful apollo episode says nothing about the agent, or None.

  That is a test that ended in an error with no verdict and no budget, timeout or setup reason (the
  model API unreachable or still failing after its retries, the device lost, ...), or no
  summary.json at all. apollo's exit code is no guide: 2 also covers a planner action refused by
  policy, and a run problem next to a real verdict. Such an episode is a harness error, so a resumed
  run tries it again instead of keeping a 0 the agent never earned.
  """
  status = record.get('apollo_status')
  if status is None:
    return f'apollo exited {record.get("apollo_exit")} without a result'
  if status != 'error' or record.get('apollo_reason') not in (None, 'infra'):
    return None
  if record.get('apollo_agent_error'):
    return None
  return f'apollo infra error: {record.get("apollo_message") or "no message"}'


def _run_apollo(ws: pathlib.Path, artifacts: pathlib.Path, models: pathlib.Path, serial: str,
                max_actions: int, timeout_s: int, cost_cap: float) -> tuple[int, float]:
  cmd = [
      'node', _APOLLO_BIN.value, 'run',
      '--models', str(models),
      '--artifacts', str(artifacts),
      '--device', serial, '--platform', 'android',
      '--profile', _PROFILE.value,
      '--cache', 'off',
      '--retries', '0',
      '--max-actions', str(max_actions),
      '--timeout-s', str(timeout_s),
      # Above the test's own max_cost_usd, so that is what stops it: an error with reason budget
      # (exit 1), where the run's cap would end it as an infrastructure exit (2).
      '--max-run-cost-usd', f'{cost_cap * 1.5:.2f}',
  ]
  cmd += ['--allow', ','.join(ALLOW)]
  env = dict(os.environ, APOLLO_ALLOW_HELPER_INSTALL='1')
  started = time.monotonic()
  with open(artifacts.parent / 'apollo.log', 'w', encoding='utf-8') as log:
    try:
      code = subprocess.run(cmd, cwd=ws, env=env, stdout=log, stderr=subprocess.STDOUT,
                            timeout=timeout_s + 300, check=False).returncode
    except subprocess.TimeoutExpired:
      # apollo enforces timeout_s itself; this is a hang. Score the device as it is.
      log.write(f'\n[harness] apollo did not exit within {timeout_s + 300} s; killed\n')
      code = -1
  return code, time.monotonic() - started


_CLAUDE_PROMPT = """You are being evaluated on an Android task. Drive the Android emulator {serial} with the
apollo MCP tools only: call acquire_device with device "{serial}" (no app), then observe_device and
act_on_device until the task is done, then release_device. Each act_on_device call returns a fresh
element list; call observe_device again when you need the screenshot. You have at most {max_actions}
act_on_device calls. Do not ask questions:
nobody will answer. When you are finished, reply with a short summary.

Task: {goal}
"""

_CLAUDE_ACTIONS_NOTE = {
    'any': '',
    'one': 'Pass exactly one action per act_on_device call (`action`), never a list.\n',
    'batch': ('Save calls: when several actions act on elements of the screen you just observed (such as '
              'typing into each field of a form, then tapping Save), pass them together as `actions` in one '
              'act_on_device call, the action that changes the screen last. Use one action per call when the '
              'next action depends on what this one shows.\n'),
}

_MCP_TOOLS = ('list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'release_device')


def _run_claude_mcp(ws: pathlib.Path, artifacts: pathlib.Path, serial: str, goal: str,
                    max_actions: int, timeout_s: int) -> dict:
  """Runs one task with headless Claude Code driving the device through apollo's MCP host tools."""
  artifacts.mkdir(parents=True, exist_ok=True)
  # The MCP server takes the host-mode opt-ins only from the user-level config, and ignores one
  # inside its workspace (ws), so the config home sits next to the workspace, not in it.
  # other-apps: a session with no app of its own (AndroidWorld tasks span several apps).
  config_home = ws.parent / 'xdg'
  (config_home / 'apollo').mkdir(parents=True, exist_ok=True)
  allow = ', '.join((*ALLOW, 'other-apps'))
  (config_home / 'apollo' / 'config.yaml').write_text(f'allow: [{allow}]\n', encoding='utf-8')
  mcp_server = str(pathlib.Path(_APOLLO_BIN.value).resolve().parents[2] / 'mcp' / 'dist' / 'bin.js')
  mcp_config = {
      'mcpServers': {
          'apollo': {
              'command': 'node',
              'args': [mcp_server],
              'env': {'APOLLO_ALLOW_HELPER_INSTALL': '1', 'XDG_CONFIG_HOME': str(config_home)},
          }
      }
  }
  mcp_path = ws / 'mcp.json'
  mcp_path.write_text(json.dumps(mcp_config), encoding='utf-8')
  tools = ','.join(f'mcp__apollo__{t}' for t in _MCP_TOOLS)
  cmd = [
      _CLAUDE_BIN.value, '-p',
      _CLAUDE_ACTIONS_NOTE[_CLAUDE_ACTIONS.value] + _CLAUDE_PROMPT.format(serial=serial, goal=goal, max_actions=max_actions),
      '--model', _CLAUDE_MODEL.value,
      '--mcp-config', str(mcp_path), '--strict-mcp-config',
      '--allowedTools', tools,
      '--tools', '',  # No built-in tools (Bash, files, web): only the device.
      '--max-turns', str(max_actions + 10),
      '--output-format', 'stream-json', '--verbose',
  ]
  env = dict(os.environ, XDG_CONFIG_HOME=str(config_home))
  started = time.monotonic()
  try:
    proc = subprocess.run(cmd, cwd=ws, env=env, capture_output=True, text=True,
                          timeout=timeout_s + 300, check=False)
    stdout, stderr, code = proc.stdout, proc.stderr, proc.returncode
  except subprocess.TimeoutExpired as e:
    stdout = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or '')
    stderr, code = 'timeout', -1
  (artifacts / 'claude.jsonl').write_text(stdout, encoding='utf-8')
  (artifacts.parent / 'claude.stderr.log').write_text(stderr or '', encoding='utf-8')
  out, act_calls, act_actions = {}, 0, 0
  for line in (stdout or '').splitlines():
    try:
      event = json.loads(line)
    except ValueError:
      continue
    if event.get('type') == 'result':
      out = event
    for block in (event.get('message') or {}).get('content') or []:
      if isinstance(block, dict) and block.get('type') == 'tool_use' and block.get('name') == 'mcp__apollo__act_on_device':
        act_calls += 1
        listed = (block.get('input') or {}).get('actions')
        act_actions += len(listed) if isinstance(listed, list) else 1
  return {
      'claude_exit': code,
      'seconds': round(time.monotonic() - started, 1),
      'apollo_status': out.get('subtype'),
      'apollo_message': str(out.get('result') or '')[:500],
      'cost_usd': out.get('total_cost_usd') or 0.0,
      'turns': out.get('num_turns'),
      'act_calls': act_calls,
      'act_actions': act_actions,
      'claude_actions': _CLAUDE_ACTIONS.value,
  }


_FORWARDER = 'com.google.androidenv.accessibilityforwarder'
_FORWARDER_SERVICE = f'{_FORWARDER}/{_FORWARDER}.AccessibilityForwarder'
_FORWARDER_FLAGS = f'{_FORWARDER}/{_FORWARDER}.FlagsBroadcastReceiver'


def _adb(serial: str, *args: str) -> str:
  r = subprocess.run([_ADB_PATH.value, '-s', serial, 'shell', *args], capture_output=True, text=True,
                     timeout=30, check=False)
  out = (r.stdout + r.stderr).strip()
  print(f'  adb shell {" ".join(args)} -> {r.returncode} {out[:200]}', flush=True)
  return out


def _has_windows(tree) -> bool:
  """False for a forest with no windows, which an unbound forwarder instance keeps sending."""
  windows = getattr(tree, 'windows', None)
  return windows is None or len(windows) > 0


def _forwarder_alive(env, wait_s: float = 1.5) -> bool:
  """True if AndroidWorld's accessibility forwarder sent a new tree with windows within wait_s.

  The forwarder sends a tree every 100 ms, and an instance that Android unbound keeps sending empty
  ones. env.get_state() is no proof: the wrapper keeps the trees it got since the episode's reset,
  so a silent forwarder still shows the old screen, and with no tree at all AndroidWorld
  re-initialises android_env by itself (and so turns Wi-Fi back on). Count the trees the wrapper
  accumulates instead, and look into the newest one.
  """
  try:
    wrapper = env.controller.env
    before = len(wrapper.accumulate_new_extras().get('accessibility_tree', ()))
    time.sleep(wait_s)
    trees = wrapper.accumulate_new_extras().get('accessibility_tree', ())
    return len(trees) > before and _has_windows(trees[-1])
  except Exception:  # pylint: disable=broad-exception-caught
    return False


# Android's title for the forwarder's "keeps stopping" or "isn't responding" dialog.
_FORWARDER_ERROR_WINDOW = re.compile(r'Application (?:Error|Not Responding): ' + re.escape(_FORWARDER) + r'\b')


def _forwarder_error_shown(serial: str) -> bool:
  """True if Android shows the forwarder's crash or not-responding dialog."""
  code, out, _ = _adb_shell(serial, 'dumpsys', 'window', 'windows')
  return code == 0 and bool(_FORWARDER_ERROR_WINDOW.search(out))


def _close_forwarder_error(serial: str) -> bool:
  """Closes the forwarder's crash dialog if it is shown. True if one was shown.

  The dialog covers the app the task is scored on, and AndroidWorld's element list then reads it
  (BrowserMaze scored 0 under it although the page said "Success!"). While the dialog waits for an
  answer the crashed process is still there; stopping it makes Android close that process's dialogs
  and nothing else. Broadcasting CLOSE_SYSTEM_DIALOGS would also close the notification shade,
  recents and other apps' dialogs, which are part of what the agent left behind.
  """
  if not _forwarder_error_shown(serial):
    return False
  print('  a11y: the forwarder crashed; stopping it closes its dialog', flush=True)
  _adb(serial, 'am', 'force-stop', _FORWARDER)
  for _ in range(4):
    time.sleep(0.5)
    if not _forwarder_error_shown(serial):
      return True
  # Back goes to the dialog only while it has the focus, so check that first.
  code, out, _ = _adb_shell(serial, 'dumpsys', 'window')
  focus = next((line for line in out.splitlines() if 'mCurrentFocus' in line), '')
  if code == 0 and _FORWARDER_ERROR_WINDOW.search(focus):
    _adb(serial, 'input', 'keyevent', 'KEYCODE_BACK')
    time.sleep(0.5)
  if _forwarder_error_shown(serial):
    print('  a11y: the forwarder\'s crash dialog is still shown', flush=True)
  return True


def _enabled_services(serial: str) -> str:
  code, out, _ = _adb_shell(serial, 'settings', 'get', 'secure', 'enabled_accessibility_services')
  return out.strip() if code == 0 else ''


def _restart_forwarder(serial: str, port: int, host: str) -> None:
  """Starts the forwarder in a new process and points it at the wrapper's gRPC server.

  After apollo's driver held UiAutomation, the forwarder's process was seen crashing (a
  NullPointerException in the thread AccessibilityForwarder starts in its init) moments after a
  rebind inside the same process looked fine. Stopping the process first leaves nothing of the old
  instances. Android drops a stopped service from the enabled list, but only once it has handled
  the stop: wait for that, and enable it again if the drop came late, or the service stays off.
  """
  was_enabled = _FORWARDER in _enabled_services(serial)
  _adb(serial, 'am', 'force-stop', _FORWARDER)
  if was_enabled:
    for _ in range(6):
      if _FORWARDER not in _enabled_services(serial):
        break
      time.sleep(0.5)
  _adb(serial, 'settings', 'put', 'secure', 'enabled_accessibility_services', '""')
  _adb(serial, 'settings', 'put', 'secure', 'enabled_accessibility_services', _FORWARDER_SERVICE)
  _adb(serial, 'settings', 'put', 'secure', 'accessibility_enabled', '1')
  time.sleep(1.0)
  if _FORWARDER not in _enabled_services(serial):
    _adb(serial, 'settings', 'put', 'secure', 'enabled_accessibility_services', _FORWARDER_SERVICE)
    time.sleep(1.0)
  # A new process starts with the forwarder's default flags, so send the host too, as android_env
  # does. -f 0x20 (include stopped packages): the stop holds until Android binds the service again.
  _adb(serial, 'am', 'broadcast', '-a', 'accessibility_forwarder.intent.action.SET_GRPC',
       '--ei', 'port', str(port), '--es', 'host', host, '-f', '0x20', '-n', _FORWARDER_FLAGS)
  _adb(serial, 'am', 'broadcast', '-a', 'accessibility_forwarder.intent.action.ENABLE_ACCESSIBILITY_TREE_LOGS',
       '-f', '0x20', '-n', _FORWARDER_FLAGS)


# A forwarder counts as back once it sent new trees in this many 1-second windows in a row.
_FORWARDER_STEADY_CHECKS = 3


def _forwarder_steady(env, serial: str) -> bool:
  """True if the forwarder keeps sending trees for a few seconds and has not crashed."""
  for _ in range(_FORWARDER_STEADY_CHECKS):
    if not _forwarder_alive(env, wait_s=1.0):
      return False
  return not _forwarder_error_shown(serial)


def _global_setting(serial: str, key: str) -> str:
  code, out, _ = _adb_shell(serial, 'settings', 'get', 'global', key)
  return out.strip() if code == 0 else ''


def _full_refresh(env, serial: str) -> None:
  """android_env's full re-initialisation, with Wi-Fi and airplane mode put back as they were.

  The re-initialisation turns airplane mode off and runs `svc wifi enable`, which would undo tasks
  such as SystemWifiTurnOff before they are scored.
  """
  wifi, airplane = _global_setting(serial, 'wifi_on'), _global_setting(serial, 'airplane_mode_on')
  env.controller.refresh_env()
  time.sleep(2.0)
  restore = []
  if wifi == '0' and _global_setting(serial, 'wifi_on') != '0':
    _adb(serial, 'svc', 'wifi', 'disable')
    restore.append(('wifi_on', '0'))
  if airplane == '1' and _global_setting(serial, 'airplane_mode_on') != '1':
    _adb(serial, 'cmd', 'connectivity', 'airplane-mode', 'enable')
    restore.append(('airplane_mode_on', '1'))
  for key, value in restore:
    for _ in range(10):
      if _global_setting(serial, key) == value:
        break
      time.sleep(0.5)
    else:
      print(f'  a11y: {key} did not go back to {value} after the full refresh', flush=True)


def _ensure_a11y(env, serial: str, *, allow_full_refresh: bool = True) -> str:
  """Makes sure AndroidWorld's accessibility forwarder sees the screen again.

  While apollo's driver held UiAutomation, Android unbound the other accessibility services, the
  forwarder included, and AndroidWorld's element list then comes back empty or stale: checks that
  read the screen (ClockTimerEntry, ClockStopWatchPausedVerify, BrowserMaze) fail although the task
  was done. A forwarder that still sends trees is no proof either: the unbound instance can crash
  the process moments later. So the forwarder always starts again in a new process, the way
  android_env starts it, but without android_env's full re-initialisation unless two restarts fail.

  Returns 'restarted', 'restarted after crash' (its crash dialog was shown and closed),
  'full_refresh' (two restarts did not bring it back), or 'gave_up' (that, and no full refresh
  allowed).
  """
  # The driver's process holds UiAutomation until it is gone; a restart before that is undone.
  for _ in range(20):
    if not _adb(serial, 'pidof', 'app.apollo.android'):
      break
    time.sleep(0.5)
  crashed = _close_forwarder_error(serial)
  # pylint: disable=protected-access
  port, host = None, '10.0.2.2'
  try:
    port = env.controller._env.get_port()
    host = getattr(env.controller._env, '_grpc_server_ip', None) or host
  except Exception:  # pylint: disable=broad-exception-caught
    pass
  # pylint: enable=protected-access
  if port is not None:
    for _ in range(2):
      _restart_forwarder(serial, port, host)
      for _ in range(8):
        if _forwarder_alive(env, wait_s=1.0):
          break
      if _forwarder_steady(env, serial):
        return 'restarted after crash' if crashed else 'restarted'
      crashed = _close_forwarder_error(serial) or crashed
  if not allow_full_refresh:
    print('  a11y: the forwarder did not come back after a restart', flush=True)
    return 'gave_up'
  print('  a11y: the forwarder did not come back after a restart; falling back to a full refresh', flush=True)
  _full_refresh(env, serial)
  return 'full_refresh'


def _scored_blind(env, serial: str) -> bool:
  """True if the forwarder crashed or went silent by the time a task was scored."""
  return _forwarder_error_shown(serial) or not _forwarder_alive(env, wait_s=1.0)


def _score(env, task) -> tuple[float, bool]:
  """AndroidWorld's score for a task, and whether its check read the screen.

  Only a check that read the screen can have been misled by a dead forwarder, so only such a check
  is worth a second score: one that reads files or settings could pass later for other reasons.
  """
  controller, calls = env.controller, []
  own = controller.__dict__.get('get_a11y_forest')
  read = controller.get_a11y_forest

  def counted(*args, **kwargs):
    calls.append(1)
    return read(*args, **kwargs)

  controller.get_a11y_forest = counted
  try:
    return float(task.is_successful(env)), bool(calls)
  finally:
    if own is None:
      del controller.get_a11y_forest
    else:
      controller.get_a11y_forest = own


def _score_again(env, serial: str, task, score: float, record: dict) -> float:
  """Scores a task again once the forwarder works; the first score if it does not come back.

  The forwarder died while AndroidWorld read the screen, so the check saw an empty or old element
  list. Restarting the forwarder changes nothing else on the device (no full refresh here: that turns
  Wi-Fi on), so the second score reads what the agent left behind.
  """
  record['first_success'] = score
  try:
    record['a11y_rescored'] = _ensure_a11y(env, serial, allow_full_refresh=False)
    if record['a11y_rescored'] == 'gave_up':
      return score
    return float(task.is_successful(env))
  except Exception as e:  # pylint: disable=broad-exception-caught
    record['a11y_rescore_error'] = f'{type(e).__name__}: {e}'
    return score


class DeviceLostError(RuntimeError):
  """The emulator did not come back: every later task would fail the same way, so the run stops."""


# Infra errors in a row before the run stops: most likely the network or the API key, and every later
# task would end the same way after its AndroidWorld setup.
_MAX_INFRA_ERRORS_IN_A_ROW = 3


class InfraErrorsError(RuntimeError):
  """apollo kept ending with infrastructure errors (network, API key): the run stops."""


class SnapshotsLostError(RuntimeError):
  """AndroidWorld's saved app data is gone or cannot be checked: every task would be set up wrong."""


# AndroidWorld keeps each app's starting data in device_constants.SNAPSHOT_DATA
# (/data/data/android_world/snapshots). No app called android_world is installed, so Android deletes
# that folder as left-over app data on a cold boot, and every task that restores an app fails after.
# A copy in /data/local/tmp survives boots.
_SNAPSHOTS_COPY = '/data/local/tmp/apollo-androidworld-snapshots'


def _adb_shell(serial: str, *args: str, timeout_s: int = 30) -> tuple[int, str, str]:
  """Runs a device command: (code, stdout, stderr). A timeout comes back as code 124."""
  try:
    r = subprocess.run([_ADB_PATH.value, '-s', serial, 'shell', *args], capture_output=True, text=True,
                       timeout=timeout_s, check=False)
  except subprocess.TimeoutExpired:
    return 124, '', f'timed out after {timeout_s} s'
  return r.returncode, r.stdout, r.stderr


def _adb_ok(serial: str, *args: str, timeout_s: int = 600) -> bool:
  code, out, err = _adb_shell(serial, *args, timeout_s=timeout_s)
  if code != 0:
    print(f'  adb shell {" ".join(args)} -> {code} {(out + err).strip()[:200]}', flush=True)
  return code == 0


class _AdbUnsure(Exception):
  """adb did not answer a question about the device's files: better to leave them alone."""


def _device_entries(serial: str, path: str) -> list[str]:
  """The names in a device folder ([] if it is missing); _AdbUnsure if adb could not tell."""
  code, out, err = _adb_shell(serial, 'ls', '-A', path)
  if code == 0:
    return out.split()
  if f'{path}: No such file' in err:
    return []
  raise _AdbUnsure(f'ls {path} -> {code} {(out + err).strip()[:200]}')


def _ensure_root(serial: str) -> None:
  """adbd must run as root to read /data/data; a cold boot brings it back as shell."""
  if _adb_shell(serial, 'id', '-u')[1].strip() == '0':
    return
  try:
    subprocess.run([_ADB_PATH.value, '-s', serial, 'root'], capture_output=True, timeout=60, check=False)
    subprocess.run([_ADB_PATH.value, '-s', serial, 'wait-for-device'], capture_output=True, timeout=120,
                   check=False)
  except subprocess.TimeoutExpired:
    pass
  if _adb_shell(serial, 'id', '-u')[1].strip() != '0':
    raise SnapshotsLostError(f'adb root failed on {serial}, so AndroidWorld\'s saved app data cannot be '
                             'checked (use a Google APIs image)')


def _refresh_copy(serial: str, snapshots: str, copy: str, old: str, tmp: str, *, keep_old: bool) -> bool:
  """Copies snapshots to tmp, then renames it to copy. mv onto an existing folder would move into it,
  so the copy is first moved aside to old (keep_old) or removed (empty or missing)."""
  if not (_adb_ok(serial, 'rm', '-rf', tmp, old) and _adb_ok(serial, 'cp', '-a', snapshots, tmp)):
    return False
  if not (_adb_ok(serial, 'mv', copy, old) if keep_old else _adb_ok(serial, 'rm', '-rf', copy)):
    return False
  if not _adb_ok(serial, 'mv', tmp, copy):
    if keep_old:
      _adb_ok(serial, 'mv', old, copy)
    return False
  _adb_ok(serial, 'rm', '-rf', old)
  return True


def _keep_app_snapshots(serial: str, *, refresh_copy: bool) -> None:
  """Puts AndroidWorld's saved app data back after a cold boot deleted it; refreshes the copy.

  refresh_copy (at the start of a run) copies the current data over the copy, so fixes made to it by
  hand are kept too. App folders the copy has and the device lacks are put back first, so a refresh
  never loses one. Every copy goes to a .tmp folder and is renamed into place, so an interrupted copy
  never stands in for a whole one. When adb cannot tell what is there, nothing is touched.
  """
  from android_world.env import device_constants

  _ensure_root(serial)
  snapshots = device_constants.SNAPSHOT_DATA
  copy, old, tmp = _SNAPSHOTS_COPY, f'{_SNAPSHOTS_COPY}.old', f'{_SNAPSHOTS_COPY}.tmp'
  try:
    live = _device_entries(serial, snapshots)
    saved = _device_entries(serial, copy)
    if not saved and _device_entries(serial, old):
      # A refresh stopped between its two renames: the previous copy is still whole.
      if not (_adb_ok(serial, 'rm', '-rf', copy) and _adb_ok(serial, 'mv', old, copy)):
        raise _AdbUnsure(f'could not move {old} back to {copy}')
      saved = _device_entries(serial, copy)
  except _AdbUnsure as e:
    print(f'  warning: could not check AndroidWorld\'s saved app data ({e}); leaving it as it is', flush=True)
    return

  if live:
    missing = [name for name in saved if name not in live]
    for name in missing:
      print(f'  {snapshots}/{name} is gone; putting back the copy', flush=True)
      if not (_adb_ok(serial, 'rm', '-rf', f'{snapshots}/{name}.tmp')
              and _adb_ok(serial, 'cp', '-a', f'{copy}/{name}', f'{snapshots}/{name}.tmp')
              and _adb_ok(serial, 'mv', f'{snapshots}/{name}.tmp', f'{snapshots}/{name}')):
        _adb_ok(serial, 'rm', '-rf', f'{snapshots}/{name}.tmp')
        raise SnapshotsLostError(f'could not put back {snapshots}/{name} on {serial} from {copy}')
    if refresh_copy and not _refresh_copy(serial, snapshots, copy, old, tmp, keep_old=bool(saved)):
      _adb_ok(serial, 'rm', '-rf', tmp)
      print(f'  warning: could not copy {snapshots} to {copy}; a cold boot would lose it', flush=True)
    return
  if saved:
    print(f'  {snapshots} is gone (cold boot?); putting back the copy from {copy}', flush=True)
    target_tmp = f'{snapshots}.tmp'
    if (_adb_ok(serial, 'rm', '-rf', target_tmp, snapshots) and _adb_ok(serial, 'mkdir', '-p', snapshots.rsplit('/', 1)[0])
        and _adb_ok(serial, 'cp', '-a', copy, target_tmp) and _adb_ok(serial, 'mv', target_tmp, snapshots)):
      return
    _adb_ok(serial, 'rm', '-rf', target_tmp)
    raise SnapshotsLostError(f'could not put back {snapshots} on {serial} from {copy}')
  raise SnapshotsLostError(f'AndroidWorld\'s saved app data ({snapshots}) is missing on {serial} '
                           '(a cold boot deletes it) and there is no copy. Redo AndroidWorld\'s app setup '
                           '(run-local.sh with AW_SETUP=1, or --perform_emulator_setup)')


def _wait_for_device(serial: str, timeout_s: int = 180) -> bool:
  """Waits until adb sees the emulator online again; reconnects it when adb says offline."""
  deadline = time.monotonic() + timeout_s
  while time.monotonic() < deadline:
    state = subprocess.run([_ADB_PATH.value, '-s', serial, 'get-state'], capture_output=True, text=True,
                           timeout=30, check=False).stdout.strip()
    if state == 'device':
      booted = subprocess.run([_ADB_PATH.value, '-s', serial, 'shell', 'getprop', 'sys.boot_completed'],
                              capture_output=True, text=True, timeout=30, check=False).stdout.strip()
      if booted == '1':
        return True
    else:
      print(f'  adb: {serial} is {state or "missing"}; reconnecting', flush=True)
      subprocess.run([_ADB_PATH.value, 'reconnect', 'offline'], capture_output=True, timeout=30, check=False)
    time.sleep(5)
  return False


def _adb_push(serial: str, local: str, remote: str) -> bool:
  try:
    r = subprocess.run([_ADB_PATH.value, '-s', serial, 'push', local, remote], capture_output=True, text=True,
                       timeout=300, check=False)
  except subprocess.TimeoutExpired:
    print(f'  adb push {remote} timed out', flush=True)
    return False
  if r.returncode != 0:
    print(f'  adb push {remote} -> {r.returncode} {(r.stdout + r.stderr).strip()[:200]}', flush=True)
  return r.returncode == 0


# OsmAnd tasks search an offline map of Liechtenstein, which AndroidWorld's OsmAnd setup copies to the
# app's folder on shared storage. Many tasks clear the device's storage in their setup or tear_down
# (Browser, Markor, Recipe, Files, Retro, Vlc, AudioRecorder, SimpleDrawPro and some Expense tasks):
# that deletes every file under /storage/emulated/0, the map included, so an OsmAnd task that runs
# after one finds no villages.
_OSMAND_MAP = 'Liechtenstein_europe.obf'
_OSMAND_MAP_DIR = '/storage/emulated/0/Android/data/net.osmand/files'


def _ensure_osmand_map(serial: str) -> str:
  """Before an OsmAnd task: puts the map back as OsmAndApp.setup copies it. 'ok' or 'restored'."""
  from android_world.env.setup_device import apps

  target = f'{_OSMAND_MAP_DIR}/{_OSMAND_MAP}'
  if _adb_shell(serial, 'ls', target)[0] == 0:
    return 'ok'
  # Kept in the host's temp folder by the first setup; downloaded again if that was cleared.
  local = apps.download_app_data(_OSMAND_MAP)
  if not (_adb_ok(serial, 'mkdir', '-p', _OSMAND_MAP_DIR) and _adb_push(serial, local, target)
          and _adb_ok(serial, 'chmod', '777', target)
          and _adb_ok(serial, 'chcon', 'u:object_r:media_rw_data_file:s0', target)):
    _adb_ok(serial, 'rm', '-f', target)  # So the retry copies it again, permissions and label included.
    raise RuntimeError(f'could not put back the OsmAnd map {target}')
  _adb_ok(serial, 'am', 'force-stop', 'net.osmand')
  print(f'  put back the OsmAnd map {target} (a storage clean-up had deleted it)', flush=True)
  return 'restored'


# AndroidWorld's OpenTracks setup can stop before the app's introduction is dismissed ("Target text
# 'Allow' not found"). The app data saved then opens every SportsTracker task on the introduction,
# which hides the activities the task seeds. The saved preferences get the flag the app writes once
# the introduction is done.
_OPENTRACKS = 'de.dennisguse.opentracks'
_INTRO_DONE = '<boolean name="showIntroduction" value="false" />'


def _skip_opentracks_intro(serial: str) -> None:
  try:
    _mark_opentracks_intro_done(serial)
  except Exception as e:  # pylint: disable=broad-exception-caught
    print(f'  warning: could not update the saved OpenTracks preferences: {type(e).__name__}: {e}', flush=True)


def _mark_opentracks_intro_done(serial: str) -> None:
  from android_world.env import device_constants

  prefs = f'{device_constants.SNAPSHOT_DATA}/{_OPENTRACKS}/shared_prefs/{_OPENTRACKS}_preferences.xml'
  code, xml, _ = _adb_shell(serial, 'cat', prefs)
  if code != 0 or not xml.strip():
    print(f'  warning: no saved OpenTracks preferences ({prefs}); SportsTracker tasks may open on its '
          'introduction', flush=True)
    return
  if _INTRO_DONE in xml:
    return
  if re.search(r'<boolean name="showIntroduction" value="true"\s*/>', xml):
    fixed = re.sub(r'<boolean name="showIntroduction" value="true"\s*/>', _INTRO_DONE, xml)
  elif '</map>' in xml:
    fixed = xml.replace('</map>', f'    {_INTRO_DONE}\n</map>', 1)
  elif re.search(r'<map\s*/>', xml):
    fixed = re.sub(r'<map\s*/>', f'<map>\n    {_INTRO_DONE}\n</map>', xml, count=1)
  else:
    print(f'  warning: could not read the saved OpenTracks preferences ({prefs})', flush=True)
    return
  with tempfile.NamedTemporaryFile('w', suffix='.xml', delete=False, encoding='utf-8') as f:
    f.write(fixed)
  try:
    if _adb_push(serial, f.name, prefs) and _adb_ok(serial, 'chmod', '777', prefs):
      print('  saved OpenTracks data: marked its introduction as done', flush=True)
    else:
      print(f'  warning: could not update {prefs}', flush=True)
  finally:
    os.unlink(f.name)


def _prepare_device(env, serial: str) -> str:
  """Before a task: the device is online and AndroidWorld can read the screen.

  AndroidWorld's own task setup reads the screen too (e.g. ExpenseAddSingle seeds its app through
  the UI), so the forwarder must be back before initialize_task, not only before scoring. A full
  refresh is harmless here: the task has not been set up yet.
  """
  was_offline = subprocess.run([_ADB_PATH.value, '-s', serial, 'get-state'], capture_output=True, text=True,
                               timeout=30, check=False).stdout.strip() != 'device'
  if not _wait_for_device(serial):
    raise DeviceLostError(f'{serial} did not come back online')
  _keep_app_snapshots(serial, refresh_copy=False)
  if was_offline:
    # android_env's own adb and gRPC connections do not survive the device going offline.
    env.controller.refresh_env()
    time.sleep(2.0)
    return 'reconnected'
  return _ensure_a11y(env, serial)


def _instance_seed(name: str, instance: int) -> int:
  """AndroidWorld's per-instance seed (suite_utils), so --seed picks the same parameters as run.py."""
  digest = hashlib.sha256(f'{_SEED.value}_{name}_{instance}'.encode()).hexdigest()
  return int(digest, 16) % (2**32)


def _read_results(path: pathlib.Path) -> list[dict]:
  if not path.exists():
    return []
  return [json.loads(l) for l in path.read_text(encoding='utf-8').splitlines() if l.strip()]


def _latest_per_episode(rows: list[dict]) -> list[dict]:
  """results.jsonl only grows: a resumed run appends a new row for an episode that had errored."""
  latest = {}
  for r in rows:
    latest[(r['task'], r['instance'])] = r
  return list(latest.values())


def _main() -> None:
  from android_world import registry
  from android_world.env import env_launcher

  out = pathlib.Path(_OUTPUT_DIR.value).resolve()
  out.mkdir(parents=True, exist_ok=True)
  models = out / 'models.yaml'
  roles = _role_models()
  label = _models_label(roles)
  print(f'Models: {label}', flush=True)
  results_path = out / 'results.jsonl'
  previous = _read_results(results_path)
  # Resume skips episodes already scored, so other models' results would count as this run's.
  earlier = sorted({r['models'] for r in previous if r.get('models')})
  if earlier and earlier != [label] and not _ALLOW_MIXED_MODELS.value:
    raise app.UsageError(f'{out} holds results from other models ({"; ".join(earlier)}), and this run uses '
                         f'{label}: use a new --output_dir, or --allow_mixed_models to add to it.')
  if any(not r.get('models') for r in previous):
    # Those runs had no per-role flags, so a run whose flags change a model cannot be their resume.
    if label != _models_label({}) and not _ALLOW_MIXED_MODELS.value:
      raise app.UsageError(f'{out} holds results written before the harness recorded models, and per-role '
                           'models are new: use a new --output_dir, or --allow_mixed_models to add to it.')
    print(f'Note: some results in {out} were written before the harness recorded models; they are '
          'kept and counted as they are.', flush=True)
  if not _MODELS_FILE.value:
    models.write_text(_models_yaml(_MODEL.value, roles), encoding='utf-8')
  elif pathlib.Path(_MODELS_FILE.value).resolve() != models.resolve():
    shutil.copyfile(_MODELS_FILE.value, models)

  env = env_launcher.load_and_setup_env(
      console_port=_CONSOLE_PORT.value,
      emulator_setup=_EMULATOR_SETUP.value,
      adb_path=_ADB_PATH.value,
      grpc_port=_GRPC_PORT.value,
  )
  serial = f'emulator-{_CONSOLE_PORT.value}'
  suite = registry.TaskRegistry().get_registry(registry.TaskRegistry.ANDROID_WORLD_FAMILY)
  names = _TASKS.value or sorted(suite)
  unknown = [n for n in names if n not in suite]
  if unknown:
    raise ValueError(f'unknown AndroidWorld task(s): {", ".join(unknown)}')
  if not 0 <= _SHARD_INDEX.value < _NUM_SHARDS.value:
    raise ValueError('--shard_index must be from 0 to --num_shards - 1')
  names = names[_SHARD_INDEX.value::_NUM_SHARDS.value]

  # Resume: skip episodes already scored; run again the ones that ended in a harness error.
  done = {(r['task'], r['instance']) for r in _latest_per_episode(previous) if not r.get('error')}
  # The total cap covers what earlier runs into this output directory already spent.
  total_cost = sum(float(r.get('cost_usd') or 0.0) for r in previous)

  try:
    _keep_app_snapshots(serial, refresh_copy=False)  # Puts the saved app data back after a cold boot.
    _skip_opentracks_intro(serial)
    _keep_app_snapshots(serial, refresh_copy=True)
    _run_episodes(env, serial, suite, names, out, models, label, done, total_cost)
  except DeviceLostError as e:
    _write_summary(out)
    raise SystemExit(f'Stopping: {e}. Restart the emulator and run the same command again to resume.') from e
  except InfraErrorsError as e:
    _write_summary(out)
    raise SystemExit(f'Stopping: {e}. Check the network and the API key, then run the same command '
                     'again to resume.') from e
  except SnapshotsLostError as e:
    _write_summary(out)
    raise SystemExit(f'Stopping: {e}. Then run the same command again to resume.') from e
  finally:
    try:
      env.close()
    except Exception:  # pylint: disable=broad-exception-caught
      traceback.print_exc()


def _run_episodes(env, serial: str, suite, names: list[str], out: pathlib.Path, models: pathlib.Path,
                  models_label: str, done: set[tuple[str, int]], total_cost: float) -> None:
  from android_world import constants
  from android_world.task_evals.information_retrieval import information_retrieval

  results_path = out / 'results.jsonl'

  started = time.monotonic()
  infra_in_a_row = 0
  for name in names:
    for instance in range(_N_COMBINATIONS.value):
      if (name, instance) in done:
        continue
      over_time = _TIME_BUDGET_S.value and time.monotonic() - started >= _TIME_BUDGET_S.value
      if total_cost >= _MAX_TOTAL_COST.value or over_time:
        why = 'time budget' if over_time else f'total cost ${total_cost:.2f}'
        print(f'Stopping before {name} #{instance}: {why} reached the cap.', flush=True)
        _write_summary(out)
        return
      task_type = suite[name]
      seed = _instance_seed(name, instance)
      record = {'task': name, 'instance': instance, 'seed': seed, 'models': models_label}
      task = None
      try:
        # As AndroidWorld's suite_utils._instantiate_task does it.
        task_type.set_device_time(env)
        random.seed(seed)
        params = task_type.generate_random_params()
        params[constants.EpisodeConstants.SEED] = seed
        task = task_type(params)
        is_answer = isinstance(task, information_retrieval.InformationRetrieval)
        max_actions = max(1, int(round(task.complexity * _STEP_FACTOR.value)))
        timeout_s = max(300, max_actions * 45)
        record.update(goal=task.goal, complexity=task.complexity, answer_task=is_answer,
                      max_actions=max_actions)
        print(f'[{name} #{instance}] {task.goal}', flush=True)

        record['device'] = _prepare_device(env, serial)
        if name.startswith('OsmAnd'):
          record['osmand_map'] = _ensure_osmand_map(serial)
        env.reset(go_home=True)
        try:
          task.initialize_task(env)
        except Exception as e:  # pylint: disable=broad-exception-caught
          # AndroidWorld's own setup is timing-sensitive on a loaded emulator (ExpenseAddSingle taps
          # through onboarding before the app is up: "no such table: expense"). Try once more.
          print(f'  task setup failed ({type(e).__name__}: {e}); retrying once', flush=True)
          record['setup_retried'] = True
          try:
            task.tear_down(env)
          except Exception:  # pylint: disable=broad-exception-caught
            pass
          task.initialized = False  # tear_down clears it only when it gets to the end.
          time.sleep(5)
          env.reset(go_home=True)
          task.initialize_task(env)

        ep_dir = out / 'episodes' / f'{name}-{instance}'
        if ep_dir.exists():
          shutil.rmtree(ep_dir)
        ws, artifacts = ep_dir / 'workspace', ep_dir / 'artifacts'
        goal = _goal_text(task, is_answer)
        cost_cap = _task_cost_cap(max_actions)
        _write_workspace(ws, f'{name} #{instance}', goal, max_actions, timeout_s, cost_cap)
        if _AGENT.value == 'apollo':
          code, seconds = _run_apollo(ws, artifacts, models, serial, max_actions, timeout_s, cost_cap)
          record.update(apollo_exit=code, seconds=round(seconds, 1), cost_cap_usd=cost_cap,
                        **_apollo_summary(artifacts))
        else:
          record.update(_run_claude_mcp(ws, artifacts, serial, goal, max_actions, timeout_s))

        # apollo's driver holds UiAutomation, which mutes other accessibility services (AndroidWorld
        # reads the screen through its forwarder app). Make sure it is gone before scoring.
        _stop_driver(serial)
        record['a11y'] = _ensure_a11y(env, serial)

        if is_answer:
          answer = _find_answer(artifacts)
          record['answer'] = answer
          env.interaction_cache = answer or ''
        score, read_screen = _score(env, task)
        if score != 1.0 and read_screen and _scored_blind(env, serial):
          score = _score_again(env, serial, task, score, record)
        record['success'] = score
        if _AGENT.value == 'apollo' and score != 1.0:
          infra = _apollo_infra_error(record)
          if infra:
            record.update(error=infra, infra_error=True)
      except (DeviceLostError, SnapshotsLostError):
        raise
      except Exception as e:  # pylint: disable=broad-exception-caught
        record['success'] = 0.0
        record['error'] = f'{type(e).__name__}: {e}'
        traceback.print_exc()
        _stop_driver(serial)  # An error mid-run must not leave the driver holding UiAutomation.
      finally:
        if task is not None:
          try:
            task.tear_down(env)
          except Exception:  # pylint: disable=broad-exception-caught
            traceback.print_exc()
      total_cost += float(record.get('cost_usd') or 0.0)
      mark = 'PASS' if record['success'] == 1.0 else 'FAIL'
      print(f'  -> {mark} success={record["success"]} cost=${record.get("cost_usd", 0):.3f} '
            f'apollo={record.get("apollo_status")} {record.get("error", "")}', flush=True)
      with results_path.open('a', encoding='utf-8') as f:
        f.write(json.dumps(record) + '\n')
      infra_in_a_row = infra_in_a_row + 1 if record.get('infra_error') else 0
      if infra_in_a_row >= _MAX_INFRA_ERRORS_IN_A_ROW:
        raise InfraErrorsError(f'{infra_in_a_row} tasks in a row ended in an apollo infrastructure '
                               f'error (last: …{record["error"][-200:]})')

  _write_summary(out)


def _stop_driver(serial: str) -> None:
  try:
    subprocess.run([_ADB_PATH.value, '-s', serial, 'shell', 'am', 'force-stop', 'app.apollo.android'],
                   capture_output=True, timeout=30, check=False)
  except subprocess.TimeoutExpired:
    pass


def _write_summary(out: pathlib.Path) -> None:
  all_rows = _read_results(out / 'results.jsonl')
  rows = sorted(_latest_per_episode(all_rows), key=lambda r: (r['task'], r['instance']))
  if not rows:
    return
  ok = sum(r['success'] for r in rows)
  ir = [r for r in rows if r.get('answer_task')]
  other = [r for r in rows if not r.get('answer_task')]
  cost = sum(float(r.get('cost_usd') or 0) for r in all_rows)  # Re-run episodes cost money too.
  errors = sum(1 for r in rows if r.get('error'))
  lines = [
      '# AndroidWorld with apollo-run',
      '',
      f'- Success rate: **{ok / len(rows):.1%}** ({ok:g} of {len(rows)} episodes)',
  ]
  if other:
    lines.append(f'- Action tasks: {sum(r["success"] for r in other) / len(other):.1%} of {len(other)}')
  if ir:
    lines.append(f'- Information-retrieval tasks: {sum(r["success"] for r in ir) / len(ir):.1%} of {len(ir)}')
  if any(r.get('models') for r in rows):
    used = sorted({r.get('models') or 'not recorded' for r in rows})
    lines.append(f'- Models: {"; ".join(used)}')
  lines += [f'- Harness errors: {errors}', f'- LLM cost: ${cost:.2f}', '',
            '| Task | Result | apollo | Actions cap | Cost | Note |', '|---|---|---|---|---|---|']
  for r in rows:
    note = r.get('error') or (f'answer: {r.get("answer")}' if r.get('answer_task') else '')
    note = textwrap.shorten(str(note).replace('|', '/'), 80)
    lines.append(f'| {r["task"]} #{r["instance"]} | {"✅" if r["success"] == 1.0 else "❌"} | '
                 f'{r.get("apollo_status") or "-"} | {r.get("max_actions", "-")} | '
                 f'${float(r.get("cost_usd") or 0):.3f} | {note} |')
  text = '\n'.join(lines) + '\n'
  (out / 'summary.md').write_text(text, encoding='utf-8')
  print(text, flush=True)
  step_summary = os.environ.get('GITHUB_STEP_SUMMARY')
  if step_summary:
    with open(step_summary, 'a', encoding='utf-8') as f:
      f.write(text)


def main(argv: Sequence[str]) -> None:
  if len(argv) > 1:
    raise app.UsageError(f'unexpected arguments: {argv[1:]}')
  if _SUMMARIZE_ONLY.value:
    _write_summary(pathlib.Path(_OUTPUT_DIR.value).resolve())
    return
  _main()


if __name__ == '__main__':
  sys.setrecursionlimit(10000)
  app.run(main)
