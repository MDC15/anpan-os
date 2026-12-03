# anpan-os: records the commands typed in a browser terminal.
#
# bash reads this at its first prompt: the terminal is started with a PROMPT_COMMAND that
# loads it. By then the user's own startup files have run, and nothing of them was replaced.
# One that sets PROMPT_COMMAND without keeping what was in it leaves this out, and the
# commands unrecorded.

# Loaded a second time, by a PROMPT_COMMAND that holds the loader twice: the key is gone by now.
[[ -z ${__anpan_key-} ]] || return 0

__anpan_key=${ANPAN_TERMINAL_KEY-}
unset ANPAN_TERMINAL_KEY ZDOTDIR   # ZDOTDIR was meant for zsh
declare +x PROMPT_COMMAND

__anpan_b64() { builtin printf '%s' "$1" | command base64 | command tr -d '\n'; }

# The last line of the history, as "number flag command". bash hands a hook no command line,
# so the line it just added there is the one typed.
__anpan_history() { HISTTIMEFORMAT='' builtin history 1; }

# Runs in PS0, after a line is read and before it is executed. A line that bash leaves out of
# its history, such as one that starts with a space, adds nothing there and is not recorded.
# That includes a repeat of the previous line where HISTCONTROL has ignoredups.
__anpan_start() {
  local entry line
  entry=$(__anpan_history)
  [[ -n $entry && $entry != "$__anpan_last" ]] || return 0
  [[ $entry =~ ^\ *[0-9]+[\ *]\ (.*)$ ]] || return 0
  line=${BASH_REMATCH[1]}
  [[ -n $line && $line != [[:space:]]* ]] || return 0
  builtin printf '\e]7337;anpan;%s;start;%s;%s;%s\a' "$__anpan_key" \
    "$(__anpan_b64 "$__anpan_user")" "$(__anpan_b64 "$PWD")" "$(__anpan_b64 "${line:0:4096}")"
}

# At every prompt, whether or not a start was reported: PS0 runs in a subshell and cannot leave
# word. The server ends the command that is running, if there is one.
__anpan_prompt() {
  local exit_status=$?
  builtin printf '\e]7337;anpan;%s;end;%s\a' "$__anpan_key" "$exit_status"
  __anpan_last=$(__anpan_history)
  return $exit_status
}

# In place of the loader (see lib/command-recorder). Where a startup file put something in front
# of that, ahead of it: only the first command sees the exit status of what was typed.
__anpan_load="[ ! -r ${BASH_SOURCE[0]} ] || . ${BASH_SOURCE[0]}"
if [[ ${PROMPT_COMMAND[0]} == "$__anpan_load"* ]]; then
  PROMPT_COMMAND[0]=__anpan_prompt${PROMPT_COMMAND[0]#"$__anpan_load"}
else
  PROMPT_COMMAND[0]="__anpan_prompt; ${PROMPT_COMMAND[0]}"
fi
# Anywhere else it may be, since bash 5.1 runs every element: it would load this file again.
PROMPT_COMMAND=("${PROMPT_COMMAND[@]//"$__anpan_load"/:}")
if [[ -n $__anpan_key ]] && shopt -q promptvars; then
  __anpan_user=$(command id -un)
  __anpan_last=$(__anpan_history)
  PS0='$(__anpan_start)'"${PS0-}"
else
  __anpan_prompt() { return; }
fi
unset __anpan_load
