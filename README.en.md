# GPU Roost

[简体中文](README.md) · [CLI guide](GUIDE.md) · [Privacy and permissions](SECURITY.md)

Inspect remote GPUs and run experiments from Orca. Keep SSH hosts, Docker containers and Kubernetes Pods in one local inventory. Give agents access to individual targets through MCP. No remote daemon is required.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-dark.png">
  <img src="assets/workflow-light.png" width="1094" alt="Connect a target, inspect GPU memory and compute utilization, then choose agent permissions">
</picture>

## Try it

Use a local Orca workspace on macOS with Orca 1.4.309+, OpenSSH and Node.js 22.13+ (LTS). From the extracted source directory, run

```sh
orca plugin inspect . --json
orca plugin install "$PWD" --json
```

Review the trusted worker, workspace and terminal permissions before following Orca's approval prompt. Open **GPU Roost**. Try the read-only example with fictional data, or import an SSH alias and sign in. Open Settings to change language or GPU auto-refresh.

- Expand GPU to see memory and compute utilization separately. Expanded rows refresh about every 30 seconds while the list is visible.
- For Docker, select running containers on an SSH host. For Kubernetes, use a trusted kubeconfig on that host and select a context, namespace, Pod and container. Recheck the Pod identity after replacement.
- For agents, open **Settings → Agent setup**, install the CLI and test local MCP. Check that Orca can find `oremote` and enable `remote-fleet` under MCP servers. Codex and Claude Code skills are optional. Grant read access in target details, then ask the agent to call `discover`. Enable execution only for trusted agents.

## Run an experiment

Replace `gpu-east` with your host alias. Check the remote working directory and code before launching. Substitute the returned IDs below.

```sh
oremote gpu gpu-east
oremote claim gpu-east --gpus 0 --duration 30m --purpose smoke-test
# Continue only after the claim succeeds and you have permission to use GPU 0.
oremote run gpu-east -- env CUDA_VISIBLE_DEVICES=0 python -m pytest -q
oremote jobs gpu-east
oremote logs gpu-east JOB_ID
# After the job finishes, from the original session
oremote release CLAIM_ID
```

Claims coordinate sessions sharing the local database. They expire and cannot enforce exclusive access. The shortcut uses physical host indices. Container indices can differ. Use `oremote agent` or MCP for grant-scoped operations. The owner CLI has broader permissions.

## Development

Read the [development guide](CONTRIBUTING.md) for the module map and checks. Run `node --test tests/*.test.mjs`. With Chrome and Python Playwright installed, run `python3 tools/test-panel.py` and `python3 tools/test-forms.py`. Build the source ZIP with `python3 tools/package.py`. See [changes](CHANGELOG.md) and [MIT license](LICENSE).
