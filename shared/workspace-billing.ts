import type { AccountStatus } from './types.ts';

export function canUsePersonalSummary({
  workspaceId, activeWorkspace, workspaces, billingWorkspaceUnresolved,
}: Pick<AccountStatus, 'workspaceId' | 'activeWorkspace' | 'workspaces' | 'billingWorkspaceUnresolved'>): boolean {
  if (billingWorkspaceUnresolved) return false;
  if (!workspaceId) return !activeWorkspace && !workspaces?.length;
  return activeWorkspace?.workspaceId === workspaceId &&
    activeWorkspace.workspaceType === 'personal' &&
    activeWorkspace.isDefault === true &&
    (!activeWorkspace.role || activeWorkspace.role.toLowerCase() === 'owner') &&
    !workspaces?.some(space => space.isDefault && space.workspaceId !== workspaceId);
}
