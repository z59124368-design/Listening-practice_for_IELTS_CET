#!/usr/bin/env bash
cd "$(dirname "$0")"

./start.sh
EXIT_CODE=$?

if [ "${EXIT_CODE}" -eq 0 ]; then
  CURRENT_TTY="$(tty 2>/dev/null || true)"
  if [ -n "${CURRENT_TTY}" ] && [ "${CURRENT_TTY}" != "not a tty" ]; then
    if [ "${TERM_PROGRAM:-}" = "Apple_Terminal" ]; then
      nohup bash -c '
        sleep 0.4
        osascript - "$1" <<'\''APPLESCRIPT'\'' >/dev/null 2>&1
on run argv
  set targetTty to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      try
        repeat with t in tabs of w
          if (tty of t) is targetTty then
            if (count of tabs of w) is 1 then
              close w saving no
            end if
            return
          end if
        end repeat
      end try
    end repeat
  end tell
end run
APPLESCRIPT
      ' _ "${CURRENT_TTY}" </dev/null >/dev/null 2>&1 &
    elif [ "${TERM_PROGRAM:-}" = "iTerm.app" ]; then
      nohup bash -c '
        sleep 0.4
        osascript - "$1" <<'\''APPLESCRIPT'\'' >/dev/null 2>&1
on run argv
  set targetTty to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          try
            if (tty of s) is targetTty then
              close s
              return
            end if
          end try
        end repeat
      end repeat
    end repeat
  end tell
end run
APPLESCRIPT
      ' _ "${CURRENT_TTY}" </dev/null >/dev/null 2>&1 &
    fi
  fi
fi

exit "${EXIT_CODE}"
