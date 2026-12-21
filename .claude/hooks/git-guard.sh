#!/usr/bin/env bash
# PreToolUse hook for Bash: agents may commit and push only to working branches.
# Exit 2 blocks the command and shows stderr to the agent. Rules: CLAUDE.md, "Git і PR".
set -uo pipefail

input=$(cat)
cmd=$(jq -r '.tool_input.command // ""' <<<"$input")
cwd=$(jq -r '.cwd // ""' <<<"$input")

deny() {
  echo "git-guard: $1" >&2
  exit 2
}

grep -qE '(^|[^[:alnum:]_.-])(git|gh)([[:space:]]|$)' <<<"$cmd" || exit 0

has() { grep -qE -- "$1" <<<"$cmd"; }

has 'gh[[:space:]]+pr[[:space:]]+merge' && deny "merge PR робить лише розробник."
has 'gh[[:space:]]+api[^|;&]*(/merges|/merge([[:space:]/?"]|$))' && deny "merge через API заборонено."
has '--no-verify' && deny "--no-verify заборонено."
has 'core\.hooksPath' && deny "git-хуки не підміняються."
has 'git[[:space:]]+commit[^|;&]*[[:space:]]-[[:alpha:]]*n[[:alpha:]]*([[:space:]]|$)' && deny "commit -n заборонено."
has '[Cc]o-[Aa]uthored-[Bb]y|[Gg]enerated with' && deny "ШІ не вказується автором чи співавтором."
has 'git[[:space:]]+reset[^|;&]*--hard' && deny "reset --hard — спершу спитай."
has 'git[[:space:]]+clean[^|;&]*[[:space:]]-[[:alpha:]]*f' && deny "git clean — спершу спитай."
has 'git[[:space:]]+branch[^|;&]*[[:space:]](-D|--delete[[:space:]]+--force)' && deny "branch -D — спершу спитай."
has 'git[[:space:]]+(checkout|restore)[[:space:]]+(--[[:space:]]+)?\.([[:space:]]|$)' && deny "скидання всіх змін — спершу спитай."
has 'git[[:space:]]+stash[[:space:]]+(drop|clear)' && deny "stash drop/clear — спершу спитай."

# PR texts are public too, and git hooks never see them.
if has 'gh[[:space:]]+(pr|issue)[[:space:]]+(create|comment|edit|review)'; then
  root=$(git -C "${cwd:-.}" rev-parse --show-toplevel 2>/dev/null || true)
  words="$root/.forbidden-words"
  [[ -s "$words" ]] || deny ".forbidden-words відсутній: тексти PR нічим перевірити."
  grep -qiF -f "$words" <<<"$cmd" && deny "у тексті PR є слово з .forbidden-words."
  body=$(sed -nE "s/.*(--body-file|-F)[= ]+[\"']?([^\"' ]+).*/\2/p" <<<"$cmd" | head -n1)
  if [[ -n "$body" ]]; then
    [[ "$body" = /* ]] || body="${cwd:-.}/$body"
    [[ -r "$body" ]] || deny "файл тексту PR не читається: $body"
    grep -qiF -f "$words" "$body" && deny "у файлі тексту PR є слово з .forbidden-words."
  fi
fi

if has 'git[[:space:]]+([^|;&]*[[:space:]])?push'; then
  has '(--force|--force-with-lease|--mirror|--delete|--prune)' && deny "force/delete push заборонено."
  has 'push[^|;&]*[[:space:]]-[[:alpha:]]*f([[:space:]]|$)' && deny "push -f заборонено."
  has 'push[^|;&]*[[:space:]]\+' && deny "push з '+' заборонено."
  has 'push[^|;&]*[[:space:]]:[^[:space:]]' && deny "видалення гілки через push заборонено."
  has 'push[^|;&]*[[:space:]:/](main|master)([[:space:]]|$)' && deny "у main — лише через PR."
fi

if has 'git[[:space:]]+([^|;&]*[[:space:]])?(commit|push)([[:space:]]|$)'; then
  branch=$(git -C "${cwd:-.}" branch --show-current 2>/dev/null || true)
  [[ "$branch" =~ ^(feat|fix|docs|chore|test|refactor)/ ]] ||
    deny "гілка '${branch:-detached}' не робоча: feat/, fix/, docs/, chore/, test/, refactor/."
fi

exit 0
