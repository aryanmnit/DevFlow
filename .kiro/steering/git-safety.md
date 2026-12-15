# Git safety rules
- Never commit .env or any real secret, key, or token.
- Use placeholders only in .env.example.
- Before every commit, run git ls-files and a secret grep
  (git grep -n -i -E "secret|token|password|api[_-]?key|PRIVATE KEY")
  and show me the result.
- Never run git push without my approval.
- Never force-push.
