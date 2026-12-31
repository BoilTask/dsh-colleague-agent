# Security

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories for
[BoilTask/dsh-colleague-agent](https://github.com/BoilTask/dsh-colleague-agent/security/advisories/new).
Do not open a public issue for an unpatched vulnerability.

## Security model

- The default mode is controlled access (`unrestrictedAccess=false`): colleagues
  get the restricted tool set, and operations that require approval are shown
  as Feishu cards.
- Only members in a colleague's approval whitelist can approve or reject
  sensitive operations. An empty whitelist rejects every approval request.
- In private chats the plugin does not send approval or question cards; those
  requests are handed back to DSH's own approval and question UI.
- Administrators can explicitly enable unrestricted mode in the plugin
  settings. That mode exposes all standard, MCP, plugin, and agent-scoped tools
  without per-call plugin approval and should only be used in trusted
  environments.
- App Secrets are stored only in the DSH credential store. Configuration files
  store credential references, never plaintext secrets.
- Messages, history, and attachments are sent to the model provider configured
  in DSH; see the privacy section in `README.md`.

## Supported versions

Security fixes are provided for the latest published version.
