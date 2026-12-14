# Fixtures

- `fleet-ls.json`: `rlx --json fleet ls --all` for one project, made-up names (rlx 0.10.2.1).
- `fleet-ls-caee40c4b.json`: the same project in rlx caee40c4b's shape (`services/fleet.py`
  `row_json` and `agent_json`, `cli/fleet.py` `agents_json`): a top-level `spawn_host`, each
  row's `host`, `agent.pty_id` (null on tmux), and one running agent on rlxd whose tmux handles
  (`agent.pane_id`, `agent.tmux_socket`, `agent.socket_path`, the row's `tmux_session` and
  `socket_at`) are null, kept.
- `pause-help-cdf875981.txt`, `pause-help-0.10.4.txt`: `rlx fleet pause --help` as typer 0.29
  (the range rlx pins, `typer>=0.26.8,<0.30`) renders it for the `pause` command of rlx
  cdf875981 and of rlx v0.10.4: each one's signature and docstring copied from its
  `src/aisquare/cli/fleet.py`, rendered by typer alone with no terminal (80 columns, no colour).
  rlx itself was never run. cdf875981's usage line takes a `[label]`; v0.10.4's has options
  only, and there a bare `fleet pause` pauses the whole fleet.
- `doctor-only-6a7c329e8-own.json`, `doctor-only-6a7c329e8-app-owns.json`,
  `doctor-only-6a7c329e8-no-host.json`: `rlx --json doctor --only fleet-hosts` as rlx 6a7c329e8
  prints it (`services/diagnostics.py` `doctor_only` and `_host_row`, `models.py`
  `DoctorCheck`; the rows and words of `tests/test_doctor_only.py`): the tmux server its own
  responsible process; an app responsible for it (the row warns); and no host running (`[]`,
  exit 0). rlxd's row is there whenever rlxd runs, and is read past.
- `config-set-invalid-value-6a7c329e8.json`: `rlx --json config set fleet.host screen` (exit 1)
  as rlx 6a7c329e8 answers it off native Windows, its `detail` in rlx's own words
  (`tests/test_app_contract.py`).
