import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/unstable/rpc";

export const AcquiredServiceSchema = Schema.Struct({
  name: Schema.String,
  generation: Schema.Number,
  action: Schema.Literals(["started", "reused"]),
});

export const AcquisitionEventSchema = Schema.Struct({
  type: Schema.Literal("service-acquisition"),
  service: Schema.String,
  generation: Schema.Number,
  action: Schema.Literals(["started", "reused"]),
});

export const ReadyEventSchema = Schema.Struct({
  type: Schema.Literal("ready"),
  services: Schema.Array(AcquiredServiceSchema),
});

export const DaemonMessageSchema = Schema.Union([AcquisitionEventSchema, ReadyEventSchema]);

export const DaemonRpcErrorSchema = Schema.Struct({
  name: Schema.String,
  message: Schema.String,
  code: Schema.String,
  service: Schema.NullOr(Schema.String),
  generation: Schema.NullOr(Schema.Number),
  exitCode: Schema.NullOr(Schema.Number),
  signal: Schema.NullOr(Schema.String),
});

export type AcquiredService = typeof AcquiredServiceSchema.Type;
export type DaemonMessage = typeof DaemonMessageSchema.Type;
export type DaemonRpcError = typeof DaemonRpcErrorSchema.Type;

export const PingRpc = Rpc.make("Ping", {
  success: Schema.Struct({ protocol: Schema.Number }),
});

export const OpenSessionRpc = Rpc.make("OpenSession", {
  success: Schema.Boolean,
  stream: true,
});

export const AcquirePlanRpc = Rpc.make("AcquirePlan", {
  payload: { plan: Schema.Unknown },
  success: DaemonMessageSchema,
  error: DaemonRpcErrorSchema,
  stream: true,
});

export const DaemonRpcs = RpcGroup.make(PingRpc, OpenSessionRpc, AcquirePlanRpc);

export function toDaemonRpcError(error: unknown): DaemonRpcError {
  const value = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
    code: typeof value.code === "string" ? value.code : "PUMICE_ERROR",
    service: typeof value.service === "string" ? value.service : null,
    generation: typeof value.generation === "number" ? value.generation : null,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : null,
    signal: typeof value.signal === "string" ? value.signal : null,
  };
}
