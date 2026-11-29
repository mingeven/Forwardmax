import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { balancingConfig } from "../../shared/smartBalancing";
import { adminProcedure, router } from "../_core/trpc";
import { simulateDecisions } from "../smartBalancing/decisions";
import { balancingStatus, readBalancingConfig, readDecisionLogs, saveBalancingConfig } from "../smartBalancing/service";
import { exitExecutionConfig, exitExecutionStatus, exitIncidents, readExitExecutionConfig, saveExitExecutionConfig } from "../smartBalancing/exitExecution";
import { listRecentConfigAuditEvents } from "../configAudit";

export const smartBalancingRouter = router({
  config: adminProcedure.query(readBalancingConfig),
  save: adminProcedure.input(balancingConfig).mutation(({ input }) => saveBalancingConfig(input)),
  overview: adminProcedure.query(balancingStatus),
  exitExecution: adminProcedure.query(async () => ({ config: await readExitExecutionConfig(), ...exitExecutionStatus() })),
  exitIncidents: adminProcedure.query(exitIncidents),
  exitPolicyAudit: adminProcedure.query(async () => (await listRecentConfigAuditEvents(30, "exit-resilience"))
    .map(({ id, resourceId, hostId, actorName, createdAt }) => ({ id, tunnelId: resourceId, hostId, actorName, createdAt }))),
  saveExitExecution: adminProcedure.input(exitExecutionConfig).mutation(({ input }) => saveExitExecutionConfig(input)),
  logs: adminProcedure.query(async () => (await readDecisionLogs()).map(({ at, outcome }) => ({ at, count: outcome.length, recommended: outcome.filter(row => row.proposed !== null).length }))),
  replay: adminProcedure.input(z.object({
    at: z.number().int().positive(), reservePercent: z.number().min(0).max(95).optional(),
    peakMbps: z.number().positive().max(10_000_000).optional(), minimumScore: z.number().min(0).max(100).default(0),
  })).query(async ({ input }) => {
    const history = (await readDecisionLogs()).find(row => row.at === input.at);
    if (!history) throw new TRPCError({ code: "NOT_FOUND" });
    return simulateDecisions(history.policies, history.resources, input.reservePercent ?? history.reservePercent,
      input.peakMbps, input.minimumScore);
  }),
});
