export interface DeploymentBudget {
  totalMaxConcurrent: number;
  maxInstances: number;
}
export interface QueryBudgetPlan extends DeploymentBudget {
  allocationMode: "static-per-process";
  perProcessMaxConcurrent: number;
  plannedMaxConcurrent: number;
  plannedMaxQueued: number;
  observedProcessCount: null;
}

export function resolveQueryConcurrency(options: {
  maxConcurrent?: number | undefined;
  maxQueued: number;
  deploymentBudget?: DeploymentBudget | undefined;
}, historyReader: boolean) {
  const queryBudget = resolveQueryDeploymentBudget({
    ...options,
    maxConcurrent: options.maxConcurrent ?? (historyReader ? 6 : 4),
  });
  // Identical cold-schema reads consume waiting slots for all but the leader.
  const historyRequestConcurrency = Math.min(queryBudget.maxConcurrent, options.maxQueued + 1);
  return { queryBudget, historyRequestConcurrency };
}

/** Conservative static allocation; it neither discovers nor leases API instances. */
export function resolveQueryDeploymentBudget(options: {
  maxConcurrent: number; maxQueued: number; deploymentBudget?: DeploymentBudget | undefined;
}): { maxConcurrent: number; deploymentBudget: QueryBudgetPlan | undefined } {
  const budget = options.deploymentBudget;
  if (!budget) return { maxConcurrent: options.maxConcurrent, deploymentBudget: undefined };
  if (!Number.isSafeInteger(budget.totalMaxConcurrent) || !Number.isSafeInteger(budget.maxInstances) ||
      budget.maxInstances < 1 || budget.totalMaxConcurrent < budget.maxInstances) {
    throw new Error("Deployment query budget must allocate at least one slot per planned API instance.");
  }
  const maxConcurrent = Math.min(options.maxConcurrent, Math.floor(budget.totalMaxConcurrent / budget.maxInstances));
  return { maxConcurrent, deploymentBudget: { ...budget, allocationMode: "static-per-process",
    perProcessMaxConcurrent: maxConcurrent, plannedMaxConcurrent: maxConcurrent * budget.maxInstances,
    plannedMaxQueued: options.maxQueued * budget.maxInstances, observedProcessCount: null } };
}
