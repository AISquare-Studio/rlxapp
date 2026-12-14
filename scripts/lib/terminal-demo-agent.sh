#!/usr/bin/env bash
# A stand-in agent for scripts/mac-terminal-check.sh: draws a made-up agent session in colour,
# then waits on `cat`, so the pane's tty echoes what is typed, as a shell prompt does. It
# reads and writes nothing else. Usage: terminal-demo-agent.sh <n>
n=${1:-1}
e=$'\e'
reset="$e[0m"
dim="$e[2m"
bold="$e[1m"
printf '%s' "$e[2J$e[H"
printf '%s╭──────────────────────────────────────────────────────────────╮%s\n' "$e[38;5;111m" "$reset"
printf '%s│%s %s✻ demo agent %s%s  %sproject demo-app · window agent-%s%s       %s│%s\n' "$e[38;5;111m" "$reset" "$bold" "$n" "$reset" "$dim" "$n" "$reset" "$e[38;5;111m" "$reset"
printf '%s╰──────────────────────────────────────────────────────────────╯%s\n\n' "$e[38;5;111m" "$reset"
if [[ $n == 1 ]]; then
  printf '%s>%s Add a retry to the login request, with a test.\n\n' "$e[1;38;5;213m" "$reset"
  printf '%s●%s Read %ssrc/login.ts%s %s(84 lines)%s\n' "$e[32m" "$reset" "$bold" "$reset" "$dim" "$reset"
  printf '%s●%s Update %ssrc/login.ts%s\n' "$e[32m" "$reset" "$bold" "$reset"
  printf '    %s 41 %s   const response = await fetch(url, options);%s\n' "$dim" "$reset$e[48;2;80;24;30m$e[38;2;255;190;190m" "$reset"
  printf '    %s 41 %s   const response = await withRetry(() => fetch(url, options), 3);%s\n' "$dim" "$reset$e[48;2;20;60;34m$e[38;2;190;255;200m" "$reset"
  printf '%s●%s Bash %snpm test -- login%s\n' "$e[33m" "$reset" "$bold" "$reset"
  printf '    %s✓%s retries a failed request  %s(12 ms)%s\n' "$e[32m" "$reset" "$dim" "$reset"
  printf '    %s✓%s gives up after three tries %s(9 ms)%s\n' "$e[32m" "$reset" "$dim" "$reset"
  printf '    %s✗%s keeps the session cookie   %s(expected 1, got 0)%s\n' "$e[31m" "$reset" "$dim" "$reset"
  printf '%s●%s Wide text: 漢字とかな, emoji 🚀✅, box ┌─┬─┐ │ │ └─┴─┘\n\n' "$e[36m" "$reset"
  printf '  '
  for i in $(seq 0 47); do printf '%s ' "$e[48;2;$((i * 5));$((120 + i * 2));$((255 - i * 5))m"; done
  printf '%s\n  ' "$reset"
  for c in 0 1 2 3 4 5 6 7; do printf '%s  %s' "$e[4${c}m" "$reset"; done
  for c in 0 1 2 3 4 5 6 7; do printf '%s  %s' "$e[10${c}m" "$reset"; done
  printf '\n\n%s⠋ Thinking… %s(esc to interrupt)%s\n' "$e[38;5;213m" "$dim" "$reset"
else
  printf '%s>%s Task %s: tidy the docs for module %s.\n\n' "$e[1;38;5;213m" "$reset" "$n" "$n"
  printf '%s●%s Read %sdocs/module-%s.md%s\n' "$e[32m" "$reset" "$bold" "$n" "$reset"
  printf '%s●%s Waiting for the next instruction.\n' "$e[33m" "$reset"
fi
printf '\n%s❯%s ' "$e[1;32m" "$reset"
exec cat >/dev/null
