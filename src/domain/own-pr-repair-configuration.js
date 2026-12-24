export const repairConfigurationBlocks = Object.freeze({
  OWN_PR_REPAIR_UNTRACKED: "repair_repository_untracked",
  OWN_PR_REPAIR_WORKSPACE_MISSING: "repair_workspace_missing",
  OWN_PR_REPAIR_MIRROR_MISSING: "repair_mirror_missing",
});

export function isRepairConfigurationBlock(reason) {
  return Object.values(repairConfigurationBlocks).includes(reason);
}

function hasMirror(map, repository) {
  return Object.keys(map ?? {}).filter(key => key.toLowerCase() === repository.toLowerCase() && map[key]).length === 1;
}

// Admission only. The grant verifier and object synchronizer still validate the
// current authority, Git paths and objects at execution time.
export function repairConfigurationFailure(config, { repository, gitTarget }) {
  if (!config.trackedRepositories.includes(repository)) return "OWN_PR_REPAIR_UNTRACKED";
  const id = config.workCoordination?.policy?.workspaceByRepository?.[repository];
  if (!id || !config.codeExecutor?.workspaces?.some(workspace => workspace.id === id && workspace.gitHeadSnapshot)) {
    return "OWN_PR_REPAIR_WORKSPACE_MISSING";
  }
  const git = config.codeExecutor.conflictPreparation;
  if (!git?.enabled || !hasMirror(git.baseMirrorsByRepository, gitTarget.baseRepository) ||
      !hasMirror(git.headMirrorsByRepository, gitTarget.headRepository)) return "OWN_PR_REPAIR_MIRROR_MISSING";
  return null;
}
