export declare const RESOURCE_SCHEMA_VERSION: 1

export type ReadReason =
  | 'not_collected'
  | 'unsupported'
  | 'permission_denied'
  | 'timeout'
  | 'transport_error'
  | 'parse_error'
  | 'not_found'
  | 'identity_unresolved'
  | 'source_unavailable'

declare const identityBrand: unique symbol
type Identity<Name extends string> = string & { readonly [identityBrand]: Name }

export type HostKey = Identity<'host'>
export type ClusterKey = Identity<'cluster'>
export type PhysicalGpuKey = Identity<'physical-gpu'>
export type PodKey = Identity<'pod'>
export type ContainerKey = Identity<'container'>
export type DockerContainerKey = Identity<'docker-container'>
export type WorkloadKey = Identity<'workload'>
export type ProcessKey = Identity<'process'>
export type TaskKey = Identity<'task'>
export type NodeKey = Identity<'node'>
export type SnapshotId = Identity<'snapshot'>
export type AttemptId = Identity<'attempt'>
export type ClaimId = Identity<'claim'>
export type ActionId = Identity<'action'>
export type PlacementId = Identity<'placement'>

export type CollectionSource = string

export type Observation<T> =
  | {
      state: 'value'
      value: T
      observedAt: string
      source: CollectionSource
      validity?: { validUntil: string }
    }
  | {
      state: 'unknown'
      reason: ReadReason
      observedAt: string
      source: CollectionSource
      validity?: { validUntil: string }
    }

export type MemoryObservation = {
  usedBytes: number
  totalBytes: number
  reservedBytes?: number
}

export type UtilizationObservation = {
  percent: number
  intervalMs?: number
  scope: 'device' | 'compute_instance'
}

export type WorkloadRef = {
  key: WorkloadKey
  apiGroup: string
  kind: string
  namespace: string
  name: string
  controllerUid: string
}

export type TaskRef = {
  key: TaskKey
  issuer: string
  taskId: string
}

export type HostRecord = {
  key: HostKey
  hostname: Observation<string>
  platform: Observation<string>
  connectionRefs: string[]
}

type PhysicalGpuFields = {
  hostKey: HostKey
  gpuUuid: Observation<string>
  gpuIndex: Observation<number>
  pciAddress: Observation<string>
  memory: Observation<MemoryObservation>
  utilization: Observation<UtilizationObservation>
  processSummary: Observation<{
    observedCount: number
    knownCount: number
    unknownCount?: number
  }>
}

export type PhysicalGpuRecord =
  | (PhysicalGpuFields & {
      key: PhysicalGpuKey
      identity: { state: 'resolved' }
    })
  | (PhysicalGpuFields & {
      key: null
      identity: { state: 'unresolved'; reason: 'missing' | 'duplicate' | 'not_verified' }
    })

type ContainerInstanceFields = {
  name: string
  instanceId: Observation<string>
}

export type ContainerInstance =
  | (ContainerInstanceFields & {
      key: ContainerKey
      identity: { state: 'resolved' }
    })
  | (ContainerInstanceFields & {
      key: null
      identity: {
        state: 'unresolved'
        reason: 'instance_id_missing' | 'runtime_not_observed'
      }
    })

export type NodeRef = {
  key: NodeKey
  name: string
}

export type PodRecord = {
  key: PodKey
  clusterKey: ClusterKey
  namespace: string
  name: string
  uid: string
  phase: Observation<string>
  nodeName?: Observation<string | null>
  node: Observation<NodeRef | null>
  containers: ContainerInstance[]
  workloadRefs: Observation<WorkloadRef[]>
}

export type DockerContainerRecord = {
  key: DockerContainerKey
  hostKey: HostKey
  runtimeId: string
  name: string
  imageDigest: Observation<string>
  state: Observation<string>
}

export type PlacementEvidence =
  | 'kubelet_allocation'
  | 'device_plugin'
  | 'dra'
  | 'runtime_inspect'
  | 'process_cgroup'
  | 'node_identity'
  | 'container_visible_devices'

export type PlacementAllocation = {
  kind: 'extended_resource' | 'dra'
  resourceName: string
  quantity: number
}

export type PlacementAssociation =
  | {
      state: 'observed'
      physicalGpuKey: PhysicalGpuKey
      evidence: PlacementEvidence[]
    }
  | {
      state: 'unresolved'
      reason:
        | 'node_unmapped'
        | 'device_unmapped'
        | 'container_identity_missing'
        | 'allocation_unresolved'
      evidence: PlacementEvidence[]
    }

export type GpuPlacement =
  | {
      kind: 'pod_gpu'
      placementId: PlacementId
      podKey: PodKey
      containerName: string
      containerKey?: ContainerKey | null
      hostKey?: HostKey | null
      gpuUuid: string | null
      parentGpuUuid?: string
      allocation?: PlacementAllocation
      association: PlacementAssociation
    }
  | {
      kind: 'docker_gpu'
      placementId: PlacementId
      hostKey: HostKey
      dockerContainerKey: DockerContainerKey
      gpuUuid: string | null
      parentGpuUuid?: string
      allocation?: PlacementAllocation
      association: PlacementAssociation
    }

export type ProcessIdentity = {
  hostKey: HostKey | null
  pid: number
  startTicks: string | null
  pidNamespace: string | null
  scope?: { kind: 'pod_container'; podKey: PodKey; containerName: string; containerKey: ContainerKey } | { kind: 'docker_container'; dockerContainerKey: DockerContainerKey }
}
export type ProcessSourceScope = { kind: 'host_connection'; connection: string }

export type RuntimeJoin = { kind: 'docker'; hostKey: HostKey; dockerContainerKey: DockerContainerKey; runtimeId: string; evidence: Array<'runtime_inspect' | 'process_cgroup' | 'container_identity_verified'> } | { kind: 'pod'; clusterKey: ClusterKey; podKey: PodKey; containerName: string; containerKey: ContainerKey; evidence: Array<'runtime_inspect' | 'process_cgroup' | 'container_identity_verified'> }

export type GpuBinding = {
  physicalGpuKey: PhysicalGpuKey | null
  gpuUuid?: string
  memoryUsedBytes?: number
  contextId?: string
  evidence: Array<'nvidia_process_list' | 'runtime_inspect' | 'process_cgroup' | 'launch_record'>
}

export type TaskAttribution =
  | {
      state: 'known'
      task: TaskRef
      evidence: Array<'launch_record' | 'recorded_process_identity'>
    }
  | {
      state: 'workload_only'
      workload: WorkloadRef
      evidence: ['kubernetes_owner_reference']
    }
  | {
      state: 'unknown'
      observedLabels?: string[]
    }

export type ProcessRecord = {
  key: ProcessKey
  identity: ProcessIdentity
  sourceScope?: ProcessSourceScope
  workload?: WorkloadRef
  command: Observation<string[]>
  user: Observation<{ name: string; uid: number | null; domain?: string }>
  gpuBindings: Observation<GpuBinding[]>
  cgroup?: Observation<string[]>
  runtime?: Observation<RuntimeJoin>
  attribution: TaskAttribution
}

export type ClaimTarget =
  | { kind: 'host_gpu'; hostKey: HostKey; gpuUuid: string }
  | {
      kind: 'pod_gpu'
      clusterKey: ClusterKey
      podUid: string
      containerName: string
      gpuUuid: string
    }

export type ClaimTargetBinding = {
  target: ClaimTarget
  overlap:
    | { state: 'proven'; canonicalKey: PhysicalGpuKey }
    | {
        state: 'unknown'
        reason: 'placement_unresolved' | 'placement_not_observed' | 'different_authority'
      }
}

export type ObservationCursor = {
  snapshotId: SnapshotId
  generatedAt: string
}

export type ClaimRecord = {
  claimId: ClaimId
  targets: ClaimTargetBinding[]
  canonicalKeys: PhysicalGpuKey[]
  owner: {
    issuer: string
    subject: string
  }
  ownerLabels: {
    displayName?: string
    sessionId?: string
    taskId?: string
    workspaceId?: string
  }
  purpose: {
    taskId?: string
    displayText?: string
    interruptible: boolean
  }
  acquiredAt: string
  renewedAt: string
  expiresAt: string
  state: 'active' | 'expired' | 'released'
  generation: number
  lastRenewedFrom?: ObservationCursor
}

export type CapabilityState = {
  capability:
    | 'gpu_telemetry'
    | 'gpu_processes'
    | 'docker_inventory'
    | 'pod_inventory'
    | 'pod_owner_refs'
    | 'claim'
    | 'managed_process_signal'
    | 'pod_logs'
  state: 'available' | 'unavailable' | 'unknown'
  reason?: ReadReason
  observedAt: string
}

export type ResourceOperation =
  | 'resources.list'
  | 'resources.get'
  | 'observations.list'
  | 'claims.list'
  | 'claims.acquire'
  | 'claims.renew'
  | 'claims.release'
  | 'actions.preview'
  | 'actions.execute'

export type PermissionState = {
  operation: ResourceOperation
  state: 'allowed' | 'denied' | 'unknown'
  reason?: 'not_granted' | 'read_only' | 'policy_denied' | 'principal_unknown'
  observedAt: string
}

export type ResourceData = {
  hosts: HostRecord[]
  physicalGpus: PhysicalGpuRecord[]
  pods: PodRecord[]
  dockerContainers: DockerContainerRecord[]
  placements: GpuPlacement[]
  processes: ProcessRecord[]
  claims: ClaimRecord[]
  capabilities: CapabilityState[]
  permissions: PermissionState[]
}

export type CollectionAttempt = {
  attemptId: AttemptId
  scope: string
  source: CollectionSource
  startedAt: string
  completedAt: string
  outcome: 'complete' | 'partial' | 'failed'
  error?: {
    reason: ReadReason
    message: string
    retriable: boolean
  }
}

export type ResourceSnapshot = {
  snapshotId: SnapshotId
  schemaVersion: 1
  generatedAt: string
  data: ResourceData
  coverage: {
    state: 'complete' | 'partial' | 'unavailable'
    requestedScopes: string[]
    completedScopes: string[]
    omissions: Array<{
      scope: string
      reason: ReadReason
      attemptId: AttemptId
    }>
  }
  freshness: {
    newestObservationAt: string | null
    oldestObservationAt: string | null
    state: 'current' | 'stale' | 'unknown'
    evaluatedAt: string
  }
  attempts: CollectionAttempt[]
}

export type ActionTarget =
  | ({ kind: 'process'; key: ProcessKey } & ProcessIdentity)
  | { kind: 'managed_pod'; clusterKey: ClusterKey; podUid: string }
  | {
      kind: 'managed_container'
      clusterKey: ClusterKey
      podUid: string
      containerName: string
      containerInstanceId: string
      containerKey: ContainerKey
    }

export type ActionPreview = {
  actionId: ActionId
  target: ActionTarget
  effect: 'read_logs' | 'send_signal' | 'stop_managed_job'
  permission: 'allowed' | 'denied' | 'needs_operator_approval'
  safety:
    | {
        state: 'managed_identity_verified'
        evidence: Array<
          | 'managed_launch_record'
          | 'process_identity_match'
          | 'container_identity_match'
          | 'pod_uid_match'
        >
      }
    | {
        state: 'refused'
        reasons: Array<
          | 'unmanaged_process'
          | 'stale_observation'
          | 'identity_mismatch'
          | 'name_only_target'
          | 'permission_denied'
        >
      }
  affectedClaims: ClaimId[]
  affectedProcesses: ProcessKey[]
  observationCursor: ObservationCursor
}

export declare function hostKey(verifiedMachineIdentity: string): HostKey
export declare function clusterKey(issuer: string, apiServerIdentity: string): ClusterKey
export declare function physicalGpuKey(hostKey: HostKey, gpuUuid: string): PhysicalGpuKey
export declare function podKey(clusterKey: ClusterKey, podUid: string): PodKey
export declare function nodeKey(clusterKey: ClusterKey, nodeUid: string): NodeKey
export declare function containerKey(
  podKey: PodKey,
  containerName: string,
  containerInstanceId: string,
): ContainerKey
export declare function dockerContainerKey(
  hostKey: HostKey,
  runtimeId: string,
): DockerContainerKey
export declare function workloadKey(
  apiGroup: string,
  kind: string,
  namespace: string,
  name: string,
  controllerUid: string,
): WorkloadKey
export declare function processKey(
  hostKey: HostKey,
  pid: number,
  startTicks: string,
  pidNamespace: string,
): ProcessKey
export declare function taskKey(issuer: string, taskId: string): TaskKey

export declare function parseResourceSnapshot(value: unknown): ResourceSnapshot
export declare function parseResourceSnapshotJson(value: string): ResourceSnapshot
export declare function stringifyResourceSnapshot(value: unknown): string
export declare function parseClaimRecord(value: unknown): ClaimRecord
export declare function parseClaimRecordJson(value: string): ClaimRecord
export declare function stringifyClaimRecord(value: unknown): string
export declare function parseActionTarget(value: unknown): ActionTarget
export declare function parseActionPreview(value: unknown): ActionPreview
export declare function parseActionPreviewJson(value: string): ActionPreview
export declare function stringifyActionPreview(value: unknown): string

export declare const READ_REASONS: readonly ReadReason[]
export declare const CAPABILITIES: readonly CapabilityState['capability'][]
export declare const OPERATIONS: readonly ResourceOperation[]

export declare class ResourceContractError extends Error {
  readonly path: string
}
