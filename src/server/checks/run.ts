/**
 * One check of any monitor, by its check type. A heartbeat or external alert monitor has none to run:
 * the scheduler judges the calls it received.
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { MonitorConfig } from "@/shared/schemas/monitor.ts";
import type { MonitorOf } from "./attempts.ts";
import { runDatabaseCheck } from "./database.ts";
import { runDnsCheck } from "./dns.ts";
import { runDockerCheck } from "./docker.ts";
import { runGrpcCheck } from "./grpc.ts";
import { runHttpCheck } from "./http.ts";
import type { LiveIo } from "./io.ts";
import { runTcpCheck } from "./tcp.ts";
import { runUdpCheck } from "./udp.ts";
import { runWebSocketCheck } from "./websocket.ts";

export type CheckedMonitor = MonitorOf<MonitorConfig>;

/** Runs one check of the monitor now, or answers nothing for a heartbeat monitor. */
export function runCheck(
  monitor: CheckedMonitor,
  io: LiveIo
): Promise<CheckOutcome> | undefined {
  const { config } = monitor;
  switch (config.type) {
    case "http":
      return runHttpCheck({ ...monitor, config }, io);
    case "websocket":
      return runWebSocketCheck({ ...monitor, config }, io);
    case "tcp":
      return runTcpCheck({ ...monitor, config }, io);
    case "udp":
      return runUdpCheck({ ...monitor, config }, io);
    case "grpc":
      return runGrpcCheck({ ...monitor, config }, io);
    case "dns":
      return runDnsCheck({ ...monitor, config }, io);
    case "postgres":
    case "mysql":
    case "redis":
    case "mongodb":
      return runDatabaseCheck({ ...monitor, config }, io);
    case "docker":
      return runDockerCheck({ ...monitor, config }, io);
    default:
      return;
  }
}
