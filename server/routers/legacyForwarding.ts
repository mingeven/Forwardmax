import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, router } from "../_core/trpc";
import { legacyForwardingStatus, legacyProtocols, retireLegacyResource, retireLegacyRule } from "../legacyForwarding";

const maintenance = adminProcedure.use(({ ctx, next }) => {
  if (!ctx.req.secure || ctx.impersonation) throw new TRPCError({ code: "FORBIDDEN", message: "请通过 HTTPS 以管理员本人的账号进行旧规则清理。" });
  return next();
});

export const legacyForwardingRouter = router({
  status: adminProcedure.query(({ ctx }) => ctx.impersonation ? { rules: [], resources: [] } : legacyForwardingStatus()),
  retireRule: maintenance.input(z.object({ protocol: z.enum(legacyProtocols), id: z.string().regex(/^[a-f0-9]{32}$/) }))
    .mutation(({ input }) => retireLegacyRule(input.protocol, input.id)),
  archiveResource: maintenance.input(z.object({ protocol: z.enum(legacyProtocols), id: z.number().int().positive() }))
    .mutation(({ input }) => retireLegacyResource(input.protocol, input.id)),
});
