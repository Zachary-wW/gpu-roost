import type { Inventory } from './protocol'

// Static examples only. No SSH config, discovery, or machine data belongs here.
export const sample: Inventory = {
  aliases: [],
  rows: [
    { kind: 'host', name: 'compute', target: 'dev@compute.example.org', active: true },
    { kind: 'docker', name: 'notebook', container: 'notebook', parent: 'compute', active: true },
    {
      kind: 'cluster',
      name: 'training',
      parent: 'compute',
      context: 'lab',
      namespace: 'sandbox',
      kubeconfig: '/lab/config',
      active: true,
    },
    {
      kind: 'pod',
      name: 'worker',
      parent: 'training',
      pod: 'worker-0',
      container: 'main',
      uid: 'example-1',
      active: true,
    },
    { kind: 'host', name: 'staging', target: 'dev@staging.example.org', active: false },
  ],
}
