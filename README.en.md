<p align="center">
  <img src="assets/icon.png" width="88" alt="">
</p>

<h1 align="center">GPU Roost</h1>

<p align="center"><strong>Sign in once. Run GPU experiments across coding agents over the same SSH connection.</strong></p>
<p align="center">
  <a href="#install">Install</a> ·
  <a href="#connect-an-environment">Connect</a> ·
  <a href="#connect-an-agent">Agent setup</a> ·
  <a href="#run-an-experiment">Run an experiment</a> ·
  <a href="README.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-en-dark.png">
    <img src="assets/workflow-en-light.png" width="1094" alt="Add an SSH host, inspect memory and compute usage on four A100 GPUs, then set agent permissions for that host.">
  </picture>
  <br>
  <sub>Connect a target, inspect its GPUs, and choose what an agent can do. All examples use fictional hosts.</sub>
</p>

Your code lives on a GPU server. Your agent runs locally. Pick a host or container in the sidebar, check its GPU memory, then let the agent verify the remote checkout and run tests. Come back in another session and use the job ID to read the logs.

**SSH connection reuse**. If your terminal already has a reusable OpenSSH master, the host shows **Shared SSH**. Otherwise, sign in once and GPU Roost starts a master for you, even without ControlMaster configured. The Orca sidebar, `gpu-roost` CLI and authorized MCP clients under your local account can use the connection while it lasts. No remote daemon is required.

New masters can stay open for up to eight idle hours. Existing masters keep their own settings. GPU Roost leaves shared connections open and never stores your password or MFA codes.

Host details show the configured route (direct, `ProxyJump` or `ProxyCommand`) and who manages the connection. GPU Roost stops reusing a shared socket if its destination, user, port or proxy settings change after the first successful check. It cannot reconstruct the route used before that check. If in doubt, wait for other sessions to finish, restart the master in your terminal and refresh the sidebar.

## Install

[Download GPU Roost v1.0.0](https://github.com/Zachary-wW/gpu-roost/releases/download/v1.0.0/gpu-roost-1.0.0.zip), unzip it and open the `gpu-roost` directory.

Use a **local Orca workspace on macOS** with Orca 1.4.309 or later, Node.js 22.13+ LTS, and OpenSSH. In the source directory containing `orca-plugin.json`, run

```sh
orca plugin inspect . --json
orca plugin install "$PWD" --json
```

If your terminal cannot find Orca, run `export PATH="/Applications/Orca.app/Contents/Resources/bin:$PATH"` first. If Orca returns `approval_required`, check the source, fingerprint, and permissions before running the approval command it provides. The trusted worker runs as your local user and has workspace and terminal access. Read the [security notes](SECURITY.md) before installing.

Open **GPU Roost** in the sidebar. Choose **Try demo** on the welcome screen to explore a read-only example without connecting a server. Open **Settings** to switch languages or change automatic GPU refresh.

## Connect an environment

1. Choose **SSH host**. Import an alias from `~/.ssh/config` or enter an address. Give the host a short name such as `gpu-east`. Set a remote working directory if the project is already there.
2. If disconnected, sign in through the terminal and refresh the sidebar. Expand **GPU** under the host name. The bar shows memory usage. **Load** shows compute utilization. Hover over a row for used and total memory.
3. Click the target name to open a terminal, check jobs, or set the workspace default. **Setting a default grants no agent access.**

| Target | Requirements | What you see |
| --- | --- | --- |
| SSH host | A Linux host with a POSIX shell and `nvidia-smi` for GPU readings | GPUs visible on the host |
| Docker | Permission to run `docker ps` and `docker exec` on the host | Devices visible inside the selected container |
| Kubernetes | `kubectl` and a trusted kubeconfig on the SSH host | Devices visible in the selected Pod container |

Select multiple running Docker containers or Pod containers at once. For Kubernetes, select the context and namespace first. GPU Roost pins the Pod UID. If a Pod is replaced, verify the new UID in **Edit**, rebind the target, and review its grants.

GPU details start collapsed. Expanded readings refresh about every 30 seconds while the list is visible. Container device numbers can differ from host numbers. Usage may include work from other processes.

## Connect an agent

1. Open **GPU Roost → Settings → Agent setup**. Install the `gpu-roost` launcher and test local MCP. The [Codex and Claude Code skill](skills/gpu-roost/SKILL.md) is optional.
2. In **Orca → Settings → MCP servers → From plugins**, enable `gpu-roost` for your client. This is the plugin’s MCP server name. Reload the client's tools.
3. Open `gpu-east` and set **Agent access** to **Read only**. Check the connection from the agent session itself.

> Use gpu-roost discover to list my authorized targets. For gpu-east only, report GPU memory, compute load, and existing jobs. Do not start anything.

New targets are hidden by default. A host grant does not carry over to its containers. Read access includes job logs. Execution access allows arbitrary commands as the remote user. Clients using the same unrestricted MCP service share its grants. To narrow a client to one read-only target, configure it to use `gpu-roost mcp --read-only --only gpu-east` instead.

These grants govern MCP and `gpu-roost agent`. Programs with local shell access can still use SSH or the owner CLI directly.

## Run an experiment

Use a remote project that already has the required code and dependencies. Verify the working directory, revision, and device access before launching. Local edits are never uploaded automatically.

```sh
gpu-roost check gpu-east
gpu-roost exec gpu-east -- pwd
gpu-roost exec gpu-east -- git rev-parse --short HEAD
gpu-roost gpu gpu-east
```

If you have permission to use host GPU 1, start a background test.

```sh
gpu-roost run gpu-east --label smoke -- env CUDA_VISIBLE_DEVICES=1 python -m pytest -q
```

Save the returned job ID. In any later session, replace `JOB_ID` with that ID to inspect the result. If the connection drops during launch, check the jobs list before retrying.

```sh
gpu-roost jobs gpu-east
gpu-roost logs gpu-east JOB_ID
```

### Coordinate local sessions

To signal that you intend to use a GPU, make a time-limited claim **before** launching. Check the result first. Release the claim from the original session after the job finishes.

```sh
gpu-roost claim gpu-east --gpus 1 --duration 30m --purpose smoke-test
gpu-roost claims list
# After the experiment, substitute the returned claim ID.
gpu-roost release CLAIM_ID
```

Claims detect conflicts among sessions sharing the same local database. They cannot lock hardware, stop other users, queue jobs, or select devices for you.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Local MCP test passes but the agent has no tools | Check Orca’s PATH for `gpu-roost`, confirm the server is enabled for that client, then reload its tools. |
| `discover` returns no targets | Check the exact target’s grants and any `--only` restrictions. |
| Connected, but no GPU readings | Run `gpu-roost exec gpu-east -- nvidia-smi`. For a container, use its alias to check from inside it. |
| A job seems to have disappeared | Confirm the target name and configuration. Jobs are scoped to the target and stored under the remote account’s home directory. |

## Development

Run `node --test tests/*.test.mjs` and `python3 tools/package.py --check`. With Chrome and Python Playwright installed, run `python3 tools/test-panel.py` and `python3 tools/test-forms.py`.

Further reading in Chinese includes the [connection guide](docs/connections.md), [CLI and MCP guide](GUIDE.md), [contributor guide](CONTRIBUTING.md), and [change log](CHANGELOG.md).

GPU Roost is available under the [MIT license](LICENSE).
