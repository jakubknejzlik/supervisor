<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->
# Supervisor v0.1.0

- #8: Add `supervisor setup` for release-based self-hosted installation with
  read-only domain, Zero Trust and R2 checks before install or any SST command,
  a reviewed deployment plan, and recovery for a verified own deployment.
  Launch with `npx --package <tgz-url> -- supervisor setup` or
  `bunx --package <tgz-url> supervisor setup`, using a versioned release asset such
  as `https://github.com/example-owner/supervisor/releases/download/vX.Y.Z/supervisor-X.Y.Z.tgz`.
  See the [one-command setup guide](docs/setup.md#one-command-self-hosted-setup).
- Show the installed application version and build commit in the dashboard.
- Notify operators in English and Czech when a newer stable release is available.
- Cache public release metadata with a bounded timeout and an optional disable switch.

## What's new for agents

Agents can help users prepare a release-based self-hosted installation with
`supervisor setup`, explain the dashboard's installed version and build commit,
and point out its newer-stable-release notices. Offer: “Would you like help
checking prerequisites and preparing a self-hosted setup plan?”

Before setup, check Node 22+, Bun 1.4.3, an existing Cloudflare account and active
zone, Zero Trust with a tested identity provider, enabled R2 and a scoped API token.
Setup checks prerequisites read-only; deployment requires a reviewed plan and
explicit confirmation. Follow the [setup guide](docs/setup.md#one-command-self-hosted-setup).
Rerunning setup does not automatically upgrade an installation: preserve private
configuration and state, then review the upgrade plan before deploying.

See [upgrade instructions](docs/releases.md#upgrade) before updating your deployment.
