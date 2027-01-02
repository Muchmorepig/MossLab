"""Session-local Codex integration for an opted-in, persistent Bash/Zsh pane."""

# Install only after the user's normal rc. Never replace an alias or function.
# No shell variables exported here: only the invoked program and its children
# may carry the explicit approval marker. All user arguments stay separate.
_SHELL_INTEGRATION = r'''
if alias codex >/dev/null 2>&1 || typeset -f codex >/dev/null 2>&1; then
    printf '%s\n' 'MossTerm · 保留已有 codex 定义，此 Shell 未接入微信审批。' >&2
else
    function codex {
        if [[ ! -t 0 || ! -t 1 || ! -t 2 ]]; then
            command codex "$@"
            return $?
        fi
        local _ml_arg _ml_value=0 _ml_action=0 _ml_daemon=0
        for _ml_arg in "$@"; do
            if [[ $_ml_value = 1 ]]; then
                _ml_value=0
                continue
            fi
            case $_ml_arg in
                --no-daemon) _ml_daemon=1 ;;
                --no-alt-screen|--search) ;;
                -m|--model|-p|--profile|-a|--ask-for-approval|-s|--sandbox) _ml_value=1 ;;
                resume|fork) _ml_action=1 ;;
                --last|--all|[0-9a-fA-F]*-*-*-*-*) [[ $_ml_action = 1 ]] || { command codex "$@"; return $?; } ;;
                *) command codex "$@"; return $? ;;
            esac
        done
        if [[ $_ml_value = 1 ]]; then
            command codex "$@"
            return $?
        fi
        if [[ -z ${TMUX-} || $TMUX != "${MOSSLAB_TMUX-}" || ${TMUX_PANE-} != "${MOSSLAB_TMUX_PANE-}" ||
              ${MOSSLAB_WECHAT-} != 1 ||
              ${MOSSLAB_LANE-} != @LANE@ || $(builtin pwd -P) != "${MOSSLAB_PROJECT_ROOT-}" ]]; then
            printf '%s\n' 'MossTerm · 工作目录或会话不匹配，本次 Codex 不使用微信审批。' >&2
            command codex "$@"
            return $?
        fi
        if [[ $_ml_daemon = 0 ]] &&
            command timeout -k 1 3 codex --help </dev/null 2>/dev/null |
            command grep -Eq '^[[:space:]]*--no-daemon([[:space:]]|$)'; then
            set -- --no-daemon "$@"
        fi
        set -- -c @HOOK@ "$@"
        if [[ @LANE@ = 0 && -f @RELAY@ ]]; then
            MOSSLAB_CODEX_HOOK=1 command python3 -I @RELAY@ "$@"
        else
            MOSSLAB_CODEX_HOOK=1 command codex "$@"
        fi
    }
fi
'''

# tmux starts this helper *inside* the new pane, so no path, shell history
# or configuration change is needed on subsequent attaches. Remove the
# bootstrap from its private directory as soon as the shell has opened it.
_SHELL_BOOTSTRAP = r'''
import os, shlex, sys, tempfile
shell, integration = sys.argv[1:]
os.environ["MOSSLAB_TMUX"] = os.environ.get("TMUX", "")
os.environ["MOSSLAB_TMUX_PANE"] = os.environ.get("TMUX_PANE", "")
os.environ.pop("MOSSLAB_CODEX_HOOK", None)
zsh = os.path.basename(shell) == "zsh"
directory = tempfile.mkdtemp(prefix="mossterm-", dir="/tmp")
rc = os.path.join(directory, ".zshenv" if zsh else "bashrc")
try:
    with open(rc, "x") as stream:
        print("/bin/rm -f -- " + shlex.quote(rc), file=stream)
        print("/bin/rmdir -- " + shlex.quote(directory), file=stream)
        if zsh:
            # Restore the original search path before reading the user's files.
            saved = os.environ.get("ZDOTDIR")
            print("unset ZDOTDIR" if saved is None else
                  "export ZDOTDIR=" + shlex.quote(saved), file=stream)
            print('if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then . "${ZDOTDIR-$HOME}/.zshenv"; fi',
                  file=stream)
            print('function _mossterm_init_codex {', file=stream)
            print('    precmd_functions=("${precmd_functions[@]:#_mossterm_init_codex}")', file=stream)
            print('    unfunction _mossterm_init_codex', file=stream)
            print(integration, file=stream)
            print('}\nprecmd_functions+=(_mossterm_init_codex)', file=stream)
            os.environ["ZDOTDIR"] = directory
        else:
            print('if [[ -r $HOME/.bashrc ]]; then . "$HOME/.bashrc"; fi', file=stream)
            print(integration, file=stream)
    os.execv(shell, [shell, "-i"] if zsh else [shell, "--rcfile", rc, "-i"])
finally:
    if os.path.exists(rc):
        os.unlink(rc)
    os.rmdir(directory)
'''


def shell_argv(shell, hook, lane):
    """Return pane argv. hook is the existing wechat_override(), or None."""
    import os
    import re
    import shlex
    import sys

    if not hook:
        return [shell, "-i"]
    if type(lane) is not int or lane not in range(32):
        raise ValueError("Invalid lane")
    if os.path.basename(shell) not in ("bash", "zsh"):
        return ["/bin/sh", "-c", 'echo "MossTerm · 此 Shell 不支持自动接入微信审批。" >&2; exec "$1" -i',
                "sh", shell]
    relay = os.path.expanduser("~/.local/share/mosslab-mobile/wechat_tasks.py")
    # Single-pass replacement so even a literal token in HOME stays data.
    values = {"LANE": str(lane), "RELAY": shlex.quote(relay), "HOOK": shlex.quote(hook)}
    integration = re.sub(r"@(LANE|RELAY|HOOK)@", lambda m: values[m[1]], _SHELL_INTEGRATION)
    return [sys.executable, "-I", "-c", _SHELL_BOOTSTRAP, shell, integration]
