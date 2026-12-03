# anpan-os: records the commands typed in a browser terminal.
#
# zsh reads this in place of ~/.zshenv, because the terminal is started with ZDOTDIR pointing
# here. It puts that right first, so ~/.zshenv, .zprofile, .zshrc and the rest are read from
# where they always are.

unset ZDOTDIR
typeset -g +x __anpan_key="${ANPAN_TERMINAL_KEY-}"
unset ANPAN_TERMINAL_KEY
[[ "${PROMPT_COMMAND-}" == *anpan-os/shell/hook.bash* ]] && unset PROMPT_COMMAND   # meant for bash

# Defined before ~/.zshenv is read, so no alias of the user's ends up inside.
if [[ -o interactive && -n "$__anpan_key" ]]; then
  __anpan_b64() { builtin print -rn -- "$1" | command base64 | command tr -d '\n' }

  __anpan_preexec() {
    emulate -L zsh
    __anpan_recorded=
    # $1 is the line as typed. One that starts with a space is kept out, as it is from history.
    [[ -z "$1" || "$1" == [[:space:]]* ]] && return 0
    __anpan_recorded=1
    builtin printf '\e]7337;anpan;%s;start;%s;%s;%s\a' "$__anpan_key" \
      "$(__anpan_b64 "${(%):-%n}")" "$(__anpan_b64 "$PWD")" "$(__anpan_b64 "${1[1,4096]}")"
  }

  __anpan_precmd() {
    local exit_status=$?
    [[ -n "${__anpan_recorded-}" ]] && builtin printf '\e]7337;anpan;%s;end;%s\a' "$__anpan_key" "$exit_status"
    __anpan_recorded=
    return $exit_status
  }

  typeset -ga preexec_functions precmd_functions
  preexec_functions+=(__anpan_preexec)
  precmd_functions=(__anpan_precmd $precmd_functions)
fi

[[ -r "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
