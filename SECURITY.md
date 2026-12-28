# Security Policy

## Supported Versions

| Version | Supported          |
|---------|--------------------|
| 0.7.0 and newer | :white_check_mark: |
| 0.6.0 and older | :x:            |

## Reporting a Vulnerability

If you discover a security vulnerability, please **DO NOT** open a public issue.

Instead, email **security@example.com** (replace with real contact before deploying) with:
- Description of the vulnerability
- Steps to reproduce
- Possible impact
- Suggested fix (if any)

You should receive a response within 48 hours. Please do not disclose the issue publicly until a fix has been released.

## Known Security Considerations

What to know before you deploy it:

### Sign-in and rights

- Linux accounts are checked by PAM through `su`. If the check can't run, nobody gets in.
- Commands, terminals and files run in a process of the signed-in user (`bridge/bridge.cjs`). The web server itself needs no privileges.
- Root is reached only through the user's own sudo rights. The password is used for sudo once at sign-in and is not kept. Like administrative access in Cockpit, those rights stay available until the session ends.
- The browser gets a random token in an `HttpOnly`, `SameSite=Strict` cookie. Every API route requires it, and requests that change something must come from the panel's own pages.
- The terminal and file manager can do whatever the user can do over SSH. That is their purpose.

### 🟡 Passwords of remote servers

Passwords saved for remote servers are kept as plain text in the panel's SQLite database, visible only to the user who added them and to whoever can read that file. Prefer SSH keys, which stay in the user's `~/.ssh`.

### 🟢 No SQL injection surface

The project uses Prisma with parameterized queries (when DB is used). No raw SQL.

## Hardening Checklist for Production

- [ ] Deploy behind HTTPS-only reverse proxy with HSTS
- [ ] Run the service under its own unprivileged account
- [ ] Configure audit logging for all systemctl actions
- [ ] Set up fail2ban or similar for repeated auth failures
- [ ] Use a firewall to restrict access to known IPs (if applicable)
- [ ] Enable CSP headers via `next.config.ts`
- [ ] Set up monitoring/alerting for unusual API patterns

## Disclosure Timeline

- **Day 0**: Vulnerability reported via email
- **Day 1-2**: Acknowledgment and initial assessment
- **Day 3-7**: Fix development (severity-dependent)
- **Day 7-14**: Patch release and public disclosure (after fix is deployed)
- **Day 30**: Public CVE filing if applicable

## Contact

- Security issues: **security@example.com** (replace before deploying)
- General issues: [GitHub Issues](https://github.com/megamen32/ubuntu-admin/issues)
