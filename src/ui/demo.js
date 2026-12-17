export function demoRows() {
  return [
    { name: 'gpu-west', method: 'direct', target: 'dev@west.example.org', kind: 'host', active: true },
    { name: 'gpu-east', method: 'ProxyCommand', shared: true, target: 'dev@east.example.org', kind: 'host', active: true },
    { name: 'staging', shared: true, target: 'dev@stage.example.org', kind: 'host', active: false },
    { name: 'kernel-lab', parent: 'gpu-west', container: 'kernel', kind: 'docker', active: true },
    { name: 'training', parent: 'gpu-east', namespace: 'research', kind: 'cluster', active: true },
    {
      name: 'train-0',
      parent: 'training',
      container: 'worker',
      pod: 'train-0',
      kind: 'pod',
      active: true,
    },
  ]
}

export function demoGpu(row) {
  const east = row.name === 'gpu-east' || row.kind === 'pod'
  const loads = east ? [8, 5, 35, 92] : [94, 89, 47, 23, 6, 0, 75, 91]
  const gib = 1024 ** 3
  return {
    devices: loads.slice(0, row.parent ? 2 : loads.length).map((percent, index) => ({
      index,
      model: east ? 'NVIDIA A100' : 'NVIDIA H100',
      memory: { usedBytes: Math.round(percent * 0.73) * gib, totalBytes: 80 * gib },
      percent,
      claimed: row.name === 'gpu-west' && index === 0,
    })),
  }
}
