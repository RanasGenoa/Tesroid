import type { FastifyInstance } from "fastify";
import type { AppContainer } from "../../app/index.js";
import { createLoopbackOrBearerHook } from "./auth-middleware.js";

// Spec: docs/specs/08-observability.md#2.4 (AC-17, AC-19, AC-22)
export function registerTelemetryReportingRoutes(
  app: FastifyInstance,
  container: AppContainer,
): void {
  const requireLoopbackOrBearer = createLoopbackOrBearerHook(container.auth);

  app.get("/api/telemetry/reporting/status", { preHandler: requireLoopbackOrBearer }, () => {
    return container.telemetryReporter.getStatus();
  });

  app.put<{ Body: { readonly enabled?: unknown } }>(
    "/api/telemetry/reporting",
    { preHandler: requireLoopbackOrBearer },
    async (request, reply) => {
      const enabled = request.body?.enabled;
      if (typeof enabled !== "boolean") {
        return reply.code(400).send({
          error: "enabled must be a boolean",
          code: "INVALID_TELEMETRY_REPORTING_CONFIG",
        });
      }
      await container.telemetryReportingConfig.saveEnabled(enabled);
      container.telemetryReporter.setEnabled(enabled);
      container.telemetryReporter.setConsentDecided(true);
      return container.telemetryReporter.getStatus();
    },
  );

  app.get("/api/telemetry/reporting/preview", { preHandler: requireLoopbackOrBearer }, () => {
    return container.telemetryReporter.buildPreview();
  });

  app.post(
    "/api/telemetry/reporting/reset-id",
    { preHandler: requireLoopbackOrBearer },
    async () => {
      await container.telemetryReporter.resetIdentity();
      return container.telemetryReporter.getStatus();
    },
  );
}
