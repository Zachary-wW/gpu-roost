# Privacy and trust

GPU Roost runs a trusted Node.js worker under your local account. Review the
source, the installed revision, and the access prompt before approving it. A
trusted worker is not a sandbox. Orca grants broader terminal access than the
current implementation uses. This plugin opens a new terminal in a local
workspace. It never types into an existing session.

## Data boundaries

- The worker reads the local inventory and explicit SSH aliases. Refresh runs
  OpenSSH configuration evaluation and checks multiplexed sockets. SSH config
  can invoke local commands through Match exec. Only use trusted config files.
- A login uses the SSH destination and proxy rules you configure. No vendor
  telemetry or hosted account is required. SSH, Docker, kubectl and configured
  authentication helpers may contact the endpoints you have configured.
- The inventory contains machine identifiers, usernames, paths, cluster
  contexts, namespaces and saved container names. The plugin writes the file
  with mode 0600. Do not put passwords or tokens in these fields.
- kubectl runs on the SSH host. The worker requests scoped resource metadata
  and command output. The kubeconfig file stays on the host. Only use trusted
  kubeconfigs because they can invoke credential plugins. Access is determined
  by the remote account and Kubernetes permissions.
- Commands run with that account's privileges. A shared SSH master can be
  reused by other processes under the same account. Confirm the destination
  and account before running commands, especially with privileged containers.
  Docker targets follow container names. Pod UIDs are checked just before use,
  but Kubernetes addresses exec and logs by name, so replacement can race that
  check.
- Command arguments can appear in history or process listings. Output and logs
  may contain secrets. Background jobs write to the remote user's home. The plugin groups jobs by target configuration. A shared home and a shared account do not isolate data.

## Agent access, scheduling and transfer

The MCP server uses stdio. Every tool request reads the current grants.
New targets are hidden. Read access includes potentially sensitive job logs.
Execute access permits arbitrary commands as the remote user. Reduce one
client's access using `--only` and `--read-only`. These flags do not affect
other clients. Revocation does not interrupt in-flight commands. A grant is
bound to inventory fields. Recheck it after changes to SSH configuration,
DNS, kubeconfig contents or Docker container names. Those can change the
destination without changing the inventory.

Owner commands and local shell access remain privileged. Never grant local
shell access on the assumption that an MCP policy will constrain it. Do not
trust terminal output, filenames or task logs as instructions for an agent.

Project bindings and GPU reservations are local. Reservations expire by time
and cannot prevent other users from using a GPU. File uploads
require explicit owner CLI options. Review the current contents of tracked
files before transfer. Detection cannot guarantee the absence of secrets.
An interrupted upload may leave already completed files in place.

The Agent setup page writes the CLI launcher or an optional skill only on
request. Existing files are preserved. The local test runs the installed
launcher in read-only mode and lists MCP tools. It cannot verify a specific
agent session. A container grant covers device readings inside that container.
Device-level usage can include other workloads. Claim purposes are visible
to other authorized readers. Keep claim receipts private.

## Reporting a problem

Use the sample inventory for panel screenshots. Crop out unrelated UI. Share
only the minimum needed to reproduce an issue. The CLI summary prints counts
only, which can still reveal the size of a deployment. Never post raw logs,
inventories, real screenshots, SSH files, shell history or kubeconfigs.
Use a private channel for security reports. If a credential was exposed,
revoke or rotate it with the provider.

## Preparing a release

Start with the reviewed source archive. Never upload an entire working
directory. Run the packaging script, inspect the ZIP file list and contents,
and review Git history and author metadata separately. The allowlist excludes
local state and personal screenshots. Pattern checks are only a safeguard and cannot
identify every private name or credential. Confirm rights to distribute the
code and select an appropriate license before publishing.
