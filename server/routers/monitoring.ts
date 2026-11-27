import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { monitoringBusinessInput, monitoringCapacitySchema, monitoringMarks } from "../../shared/monitoring";
import { exportMonitoringEvents, getMonitoringCapacity, getMonitoringLinkHistory, getMonitoringHistory, getMonitoringSnapshot, listMonitoringEvents, markMonitoringBusiness, saveMonitoringBusiness, setMonitoringCapacity } from "../repositories/monitoringRepository";

const id = z.number().int().positive();
export const monitoringRouter = router({
  snapshot: adminProcedure.input(z.object({
    view: z.enum(["overview", "hosts", "rules", "links", "events"]),
    hostId: id.optional(), ruleId: id.optional(), businessId: id.optional(), linkId: id.optional(),
  })).query(({ input }) => getMonitoringSnapshot(input.view, input)),
  hostCapacity: adminProcedure.input(z.object({ hostId: id })).query(({ input }) => getMonitoringCapacity(input.hostId)),
  linkHistory: adminProcedure.input(z.object({ linkId: id })).query(({ input }) => getMonitoringLinkHistory(input.linkId)),
  capacity: adminProcedure.input(z.object({ hostId: id, config: monitoringCapacitySchema }))
    .mutation(({ input }) => setMonitoringCapacity(input.hostId, input.config)),
  saveBusiness: adminProcedure.input(monitoringBusinessInput.extend({ id: id.optional() }))
    .mutation(({ input: { id, ...business } }) => saveMonitoringBusiness(id, business)),
  markBusiness: adminProcedure.input(z.object({ businessId: id, type: z.enum(monitoringMarks) }))
    .mutation(({ input }) => markMonitoringBusiness(input.businessId, input.type)),
  history: adminProcedure.input(z.object({ ruleId: id, hours: z.union([z.literal(1 / 6), z.literal(1), z.literal(24), z.literal(168), z.literal(720)]) }))
    .query(({ input }) => getMonitoringHistory(input.ruleId, input.hours)),
  events: adminProcedure.input(z.object({ page: z.number().int().min(0).max(499) })).query(({ input }) => listMonitoringEvents(input.page)),
  exportEvents: adminProcedure.mutation(exportMonitoringEvents),
});
