import type { FastifyInstance } from "fastify";
import type { AppContainer } from "../../app/index.js";
import { createRequireBearerHook, createRequirePrimaryAuthorityHook } from "./auth-middleware.js";

// Spec: docs/specs/10-power-lifecycle.md#2.2
export function registerPowerAndStreamRoutes(app: FastifyInstance, container: AppContainer): void {
  const requireBearer = createRequireBearerHook(container.auth);
  const requirePrimaryAuthority = createRequirePrimaryAuthorityHook(
    container.auth,
    container.session,
  );

  app.get("/api/power/status", { preHandler: requireBearer }, () => {
    return container.power.getStatus();
  });

  app.post("/api/power/sleep", { preHandler: requirePrimaryAuthority }, async () => {
    return container.power.sleep();
  });

  app.post("/api/power/resume", { preHandler: requirePrimaryAuthority }, async () => {
    return container.power.resume();
  });

  app.post("/api/power/restart-browser", { preHandler: requirePrimaryAuthority }, async () => {
    return container.power.restartBrowser();
  });

  app.post("/api/stream/reset", { preHandler: requirePrimaryAuthority }, async () => {
    return container.coordinator.resetStream();
  });
}
