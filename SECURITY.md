# Security policy

Wire is **pre-release software**. No production deployment and no supported
release version exist yet: the only maintained line is the current `main`
branch, and no response time, fix deadline, or bounty is promised. Security
fixes target `main`; older branches, forks, and snapshots are unsupported.

## Reporting a vulnerability

**Do not open a public issue, discussion, or pull request for a suspected
vulnerability.**

Use GitHub's private vulnerability reporting form for this repository:

1. Sign in to GitHub and open <https://github.com/zen-ith4/wire/security>.
2. Under **Reporting**, click **Report a vulnerability**.
3. Fill in the private advisory form: affected area or file, commit or version,
   impact, reproduction steps, and any suggested fix. Do not include real
   user data, passwords, keys, or production credentials.

If **Report a vulnerability** is not shown, private vulnerability reporting is
not enabled for this repository yet (its required setting is tracked in
[`docs/SECURITY_TOOLING.md`](docs/SECURITY_TOOLING.md)). Do not publish the
vulnerability details anywhere; open a new issue containing only "Private
vulnerability reporting is not available" to ask the maintainer to enable the
setting. There is no security email alias or other private channel.

## Supported versions

| Version / branch | Supported for security reports | Notes |
|---|---|---|
| `main` (pre-release) | Yes — best effort | No deployed release; fixes target `main`. |
| Any release tag, older branch, fork, or copy | No | Not maintained; may lack fixes. |

## Scope and coordinated disclosure

The security claims and their limits are enumerated in
[`docs/SECURITY_CLAIMS.md`](docs/SECURITY_CLAIMS.md); that document is the
scope reference for reports. In particular, the web client is served by the
server it talks to, so a malicious server supplying modified client code is
outside the claims. Dependency policy is in
[`docs/DEPENDENCY_POLICY.md`](docs/DEPENDENCY_POLICY.md), third-party browser
notices in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md), and the
verification status of this repository's security tooling in
[`docs/SECURITY_TOOLING.md`](docs/SECURITY_TOOLING.md).

Please keep the report and any details private until a fix or mitigation is
available and we have agreed on disclosure. We will investigate privately via
a GitHub security advisory, coordinate on severity and a fix, and publish an
advisory when appropriate. No fixed response or disclosure timeline is
guaranteed. Reporters who wish to be credited can say so in the private
report.
