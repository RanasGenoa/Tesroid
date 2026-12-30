import { randomBytes } from "node:crypto";
import { SharedValidationError } from "@tesroid/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { type AppContainer, createAppContainer } from "../../app/index.js";
import { AuthDomainError } from "../../domains/auth/errors.js";
import { SettingsDomainError } from "../../domains/settings/errors.js";
import {
  ProcessEnvReader,
  type ServerEnvConfig,
  type SystemCpuProbePort,
} from "../../infra/index.js";
import {
  resolveWebRtcRelayConfig,
  WebRtcRelayClient,
  type WebRtcRelayClientOptions,
} from "../transport/webrtc-relay-client.js";
import { registerWebSocketGateway } from "../ws/ws-gateway.js";
import { createDeviceGatePageHook } from "./device-gate-middleware.js";
import { registerAuthAndSettingsRoutes } from "./routes-auth-settings.js";
import { registerObservabilityRoutes } from "./routes-observability.js";
import { registerPairingRoutes } from "./routes-pairing.js";
import { registerPowerAndStreamRoutes } from "./routes-power-stream.js";
import { registerTelemetryReportingRoutes } from "./routes-telemetry-reporting.js";
import {
  registerWebRtcSignalRoutes,
  type WebRtcSignalRouteOptions,
} from "./routes-webrtc-signal.js";
import { registerStaticFrontend } from "./static.js";

export interface CreateHttpServerOptions {
  readonly webrtc?: WebRtcSignalRouteOptions;
  readonly relay?: WebRtcRelayClientOptions;
  readonly cpuProbe?: SystemCpuProbePort;
}

// Spec: docs/architecture.md#1.3
export function createHttpServer(
  container: AppContainer,
  options?: CreateHttpServerOptions,
): FastifyInstance {
  const app = Fastify({ logger: false });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof SettingsDomainError || error instanceof AuthDomainError) {
      return reply.code(error.statusCode).send({
        error: error.message,
        code: error.code,
      });
    }
    if (error instanceof SharedValidationError) {
      return reply.code(400).send({
        error: error.message,
        code: error.code,
      });
    }
    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error
        ? (error as { readonly statusCode?: unknown }).statusCode
        : undefined;
    if (statusCode === 400) {
      return reply.code(400).send({
        error: "Bad request",
        code: "BAD_REQUEST",
      });
    }
    void container.telemetryReporter
      .recordError(
        "unhandled_exception",
        error instanceof Error && error.name ? error.name : "INTERNAL_ERROR",
        error instanceof Error ? error.stack : undefined,
      )
      .catch(() => undefined);
    return reply.code(500).send({
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    });
  });

  const internalRelayMarker = randomBytes(16).toString("hex");
  registerAuthAndSettingsRoutes(app, container, { internalRelayMarker });
  registerPairingRoutes(app, container, { internalRelayMarker });
  registerPowerAndStreamRoutes(app, container);
  registerObservabilityRoutes(app, container, {
    cpuProbe: options?.cpuProbe,
    internalRelayMarker,
  });
  registerTelemetryReportingRoutes(app, container);
  if ((container.env.transportMode ?? "ws") !== "webrtc") {
    registerWebSocketGateway(app, container, { internalRelayMarker });
  }
  registerWebRtcSignalRoutes(app, container, { ...options?.webrtc, internalRelayMarker });
  registerStaticFrontend(
    app,
    container.env.clientDistPath,
    createDeviceGatePageHook(container.deviceAuth),
  );
  const relayConfig = resolveWebRtcRelayConfig(container.env);
  if (relayConfig !== null) {
    const relayClient = new WebRtcRelayClient({
      app,
      config: relayConfig,
      clock: container.clock,
      logger: container.logger,
      options: {
        ...options?.relay,
        internalRelayMarker,
      },
    });
    relayClient.start();
    app.addHook("onClose", async () => {
      relayClient.stop();
    });
  }
  return app;
}

// Spec: docs/architecture.md#1.3
export async function startServer(env?: ServerEnvConfig): Promise<{
  readonly app: FastifyInstance;
  readonly container: AppContainer;
}> {
  const config = env ?? new ProcessEnvReader().read();
  if (env === undefined) {
    delete process.env.TUNNEL_TOKEN;
    delete process.env.WEBRTC_RELAY_TOKEN;
    delete process.env.WEBRTC_TURN_API_TOKEN;
    delete process.env.WEBRTC_ICE_SERVERS;
  }
  const container = createAppContainer(config);

  try {
    await container.coordinator.initialize();
  } catch (error) {
    await container.dispose();
    throw error;
  }

  const app = createHttpServer(container);
  let disposed = false;
  const disposeOnce = async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    await container.dispose();
  };

  let closing = false;
  const onSignal = () => {
    if (closing) {
      return;
    }
    closing = true;
    void app.close().finally(() => {
      void disposeOnce();
    });
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  app.addHook("onClose", async () => {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await disposeOnce();
  });

  try {
    await app.listen({ port: config.port, host: "0.0.0.0" });
  } catch (error) {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await disposeOnce();
    throw error;
  }

  return { app, container };
}
