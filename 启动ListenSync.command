#!/usr/bin/env bash
cd "$(dirname "$0")"

./start.sh
EXIT_CODE=$?

if [ "${EXIT_CODE}" -eq 0 ] && [ "${TERM_PROGRAM:-}" = "Apple_Terminal" ]; then
  CURRENT_TTY="$(tty 2>/dev/null || true)"
  if [ -n "${CURRENT_TTY}" ] && [ "${CURRENT_TTY}" != "not a tty" ]; then
    (
      sleep 0.5
      osascript - "${CURRENT_TTY}" <<'APPLESCRIPT' >/dev/null 2>&1
on run argv
  set targetTty to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      try
        repeat with t in tabs of w
          if (tty of t) is targetTty then
            if (count of tabs of w) is 1 then
              close w saving no
            else
              close t saving no
            end if
            return
          end if
        end repeat
      end try
    end repeat
  end tell
end run
APPLESCRIPT
    ) >/dev/null 2>&1 &
    disown 2>/dev/null || true
  fi
fi

exit "${EXIT_CODE}"
