# Fixtures

- `fleet-ls.json`: `rlx --json fleet ls --all` for one project, made-up names.
- `pause-help-cdf875981.txt`, `pause-help-0.10.4.txt`: `rlx fleet pause --help` as typer 0.29
  (the range rlx pins, `typer>=0.26.8,<0.30`) renders it for the `pause` command of rlx
  cdf875981 and of rlx v0.10.4: each one's signature and docstring copied from its
  `src/aisquare/cli/fleet.py`, rendered by typer alone with no terminal (80 columns, no colour).
  rlx itself was never run. cdf875981's usage line takes a `[label]`; v0.10.4's has options
  only, and there a bare `fleet pause` pauses the whole fleet.
