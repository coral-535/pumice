import { NodeSocketServer } from "@effect/platform-node";
import { Cause, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { deferred, type Deferred } from "./deferred.ts";
import {
  definitionFingerprint,
  normalizePlan,
  type NormalizedServiceDefinition,
} from "./definitions.ts";
import { ServiceConfigurationError, ServiceStartupError } from "./errors.ts";
import type { ProcessResult } from "./process.ts";
import {
  DaemonRpcs,
  toDaemonRpcError,
  type AcquiredService,
  type DaemonMessage,
  type DaemonRpcError,
} from "./protocol.ts";
import { Service } from "./service.ts";

export interface DaemonServerOptions {
  socketPath: string;
  idleTimeout?: number | null;
}

export interface AcquiredPlan {
  services: AcquiredService[];
}

interface SessionLease {
  type: "session";
  released: boolean;
}

interface ServiceLease {
  type: "services";
  queue: Queue.Queue<DaemonMessage, DaemonRpcError>;
  references: Map<string, ServiceRecord>;
  released: boolean;
}

type DaemonLease = SessionLease | ServiceLease;

interface ServiceRecord {
  definition: NormalizedServiceDefinition;
  fingerprint: string;
  generation: number;
  service: Service;
  state: "starting" | "ready" | "stopping";
  leases: Set<ServiceLease>;
  ready: Promise<void>;
}

interface AcquireResult {
  added: boolean;
  record: ServiceRecord;
  publicRecord: AcquiredService;
}

/** Worktree daemon whose socket, connections, and RPC requests are Effect scopes. */
export class DaemonServer {
  readonly socketPath: string;
  readonly idleTimeout: number | null;
  readonly closed: Promise<void>;

  #leases = new Set<DaemonLease>();
  #connections = new Set<SessionLease>();
  #services = new Map<string, ServiceRecord>();
  #nextGeneration = 1;
  #fiber: Fiber.Fiber<never, unknown> | undefined;
  #closing = false;
  #cleaned = false;
  #closePromise: Promise<void> | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #closed: Deferred<void> = deferred<void>();

  constructor(options: DaemonServerOptions) {
    if (!options?.socketPath) throw new TypeError("socketPath is required");
    this.socketPath = options.socketPath;
    this.idleTimeout = options.idleTimeout ?? null;
    this.closed = this.#closed.promise;
  }

  async listen(): Promise<this> {
    if (this.#fiber) throw new Error("daemon is already listening");
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await rm(this.socketPath, { force: true });

    const started = deferred<void>();
    const handlers = DaemonRpcs.toLayer({
      Ping: () =>
        Effect.sync(() => {
          clearTimeout(this.#idleTimer);
          return { protocol: 1 };
        }),
      OpenSession: () => this.#sessionStream(),
      AcquirePlan: ({ plan }) => this.#leaseStream(plan),
    });
    const server = RpcServer.layer(DaemonRpcs).pipe(
      Layer.provide(handlers),
      Layer.provideMerge(RpcServer.layerProtocolSocketServer),
      Layer.provideMerge(NodeSocketServer.layer({ path: this.socketPath })),
      Layer.provide(RpcSerialization.layerNdjson),
    );
    const program = Effect.sync(() => started.resolve(undefined)).pipe(
      Effect.andThen(Effect.never),
      Effect.provide(server),
      Effect.ensuring(Effect.promise(() => this.#cleanup())),
    );

    this.#fiber = Effect.runFork(program);
    void Effect.runPromise(Fiber.await(this.#fiber)).then((exit) => {
      if (Exit.isFailure(exit)) started.reject(causeError(exit.cause));
    });
    await started.promise;
    this.#scheduleIdleShutdown();
    return this;
  }

  get serviceCount(): number {
    return this.#services.size;
  }

  get connectionCount(): number {
    return this.#connections.size;
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#performClose();
    return this.#closePromise;
  }

  async #performClose(): Promise<void> {
    this.#closing = true;
    clearTimeout(this.#idleTimer);
    if (this.#fiber) {
      await Effect.runPromise(Fiber.interrupt(this.#fiber));
    } else {
      await this.#cleanup();
    }
    await this.closed;
  }

  #leaseStream(plan: unknown): Stream.Stream<DaemonMessage, DaemonRpcError> {
    const registerLease = (lease: ServiceLease) => {
      this.#registerLease(lease);
    };
    const releaseLease = (lease: ServiceLease) => this.#releaseLease(lease);
    const acquirePlan = (lease: ServiceLease) => this.#acquirePlan(lease, plan);
    return Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<DaemonMessage, DaemonRpcError>();
        const lease: ServiceLease = {
          type: "services",
          queue,
          references: new Map(),
          released: false,
        };
        registerLease(lease);
        yield* Effect.addFinalizer(() => Effect.sync(() => releaseLease(lease)));
        yield* Effect.forkScoped(
          Effect.tryPromise({
            try: () => acquirePlan(lease),
            catch: (error) => toDaemonRpcError(error),
          }).pipe(
            Effect.flatMap((services) =>
              Queue.offer(queue, { type: "ready", services }).pipe(Effect.asVoid),
            ),
            Effect.catch((error) => Queue.fail(queue, error).pipe(Effect.asVoid)),
          ),
        );
        return Stream.fromQueue(queue);
      }),
    );
  }

  #sessionStream(): Stream.Stream<boolean> {
    const registerLease = (lease: SessionLease) => this.#registerLease(lease);
    const releaseLease = (lease: SessionLease) => this.#releaseLease(lease);
    return Stream.unwrap(
      Effect.gen(function* () {
        const lease: SessionLease = { type: "session", released: false };
        registerLease(lease);
        yield* Effect.addFinalizer(() => Effect.sync(() => releaseLease(lease)));
        return Stream.succeed(true).pipe(Stream.concat(Stream.never));
      }),
    );
  }

  #registerLease(lease: DaemonLease): void {
    this.#leases.add(lease);
    if (lease.type === "session") this.#connections.add(lease);
    clearTimeout(this.#idleTimer);
  }

  async #acquirePlan(lease: ServiceLease, input: unknown): Promise<AcquiredService[]> {
    const plan = normalizePlan(input);
    const added: ServiceRecord[] = [];
    const acquired: AcquiredService[] = [];
    try {
      for (const definition of plan.services) {
        const result = await this.#acquire(lease, definition);
        acquired.push(result.publicRecord);
        if (result.added) added.push(result.record);
      }
      return acquired;
    } catch (error) {
      for (const record of added.reverse()) this.#release(lease, record);
      throw error;
    }
  }

  async #acquire(
    lease: ServiceLease,
    definition: NormalizedServiceDefinition,
  ): Promise<AcquireResult> {
    const fingerprint = definitionFingerprint(definition);
    let record = this.#services.get(definition.name);
    if (record && record.fingerprint !== fingerprint) {
      throw new ServiceConfigurationError(definition.name);
    }

    const action = record ? "reused" : "started";
    if (!record) {
      record = this.#startRecord(definition, fingerprint);
      this.#services.set(definition.name, record);
    }

    const added = !lease.references.has(definition.name);
    if (added) {
      lease.references.set(definition.name, record);
      record.leases.add(lease);
    }
    Queue.offerUnsafe(lease.queue, {
      type: "service-acquisition",
      service: definition.name,
      generation: record.generation,
      action,
    });

    await record.ready;
    if (this.#services.get(definition.name) !== record) {
      throw new ServiceStartupError(definition.name, "generation was released during startup");
    }
    return {
      added,
      record,
      publicRecord: { name: definition.name, generation: record.generation, action },
    };
  }

  #startRecord(definition: NormalizedServiceDefinition, fingerprint: string): ServiceRecord {
    const generation = this.#nextGeneration++;
    const service = Service.start(definition, generation);
    const record: ServiceRecord = {
      definition,
      fingerprint,
      generation,
      service,
      state: "starting",
      leases: new Set(),
      ready: Promise.resolve(),
    };

    void service.exited.then((result) => this.#serviceExited(record, result));
    record.ready = service.waitUntilHealthy().then(
      () => {
        if (this.#services.get(definition.name) === record) record.state = "ready";
      },
      async (error: unknown) => {
        if (this.#services.get(definition.name) === record) this.#services.delete(definition.name);
        for (const lease of record.leases) {
          if (lease.references.get(definition.name) === record) {
            lease.references.delete(definition.name);
          }
        }
        record.leases.clear();
        record.state = "stopping";
        await service[Symbol.asyncDispose]();
        this.#scheduleIdleShutdown();
        throw error;
      },
    );
    return record;
  }

  #serviceExited(record: ServiceRecord, result: ProcessResult): void {
    if (record.state !== "ready") return;
    if (this.#services.get(record.definition.name) !== record) return;

    this.#services.delete(record.definition.name);
    const error = toDaemonRpcError({
      name: "ServiceExitedError",
      message: `service ${JSON.stringify(record.definition.name)} exited`,
      code: "SERVICE_EXITED",
      service: record.definition.name,
      generation: record.generation,
      exitCode: result.code,
      signal: result.signal,
    });
    for (const lease of record.leases) {
      if (lease.references.get(record.definition.name) === record) {
        lease.references.delete(record.definition.name);
        Queue.failCauseUnsafe(lease.queue, Cause.fail(error));
      }
    }
    record.leases.clear();
    this.#scheduleIdleShutdown();
  }

  #releaseLease(lease: DaemonLease): void {
    if (lease.released) return;
    lease.released = true;
    this.#leases.delete(lease);
    if (lease.type === "session") {
      this.#connections.delete(lease);
    } else {
      for (const record of lease.references.values()) this.#release(lease, record);
      lease.references.clear();
    }
    this.#scheduleIdleShutdown();
  }

  #release(lease: ServiceLease, record: ServiceRecord): void {
    if (lease.references.get(record.definition.name) !== record) return;
    lease.references.delete(record.definition.name);
    record.leases.delete(lease);
    if (record.leases.size !== 0) return;
    if (this.#services.get(record.definition.name) !== record) return;

    this.#services.delete(record.definition.name);
    record.state = "stopping";
    void record.service[Symbol.asyncDispose]().finally(() => this.#scheduleIdleShutdown());
  }

  #scheduleIdleShutdown(): void {
    if (this.#closing || this.idleTimeout === null) return;
    clearTimeout(this.#idleTimer);
    if (this.#connections.size !== 0 || this.#services.size !== 0) return;
    this.#idleTimer = setTimeout(() => void this.close(), this.idleTimeout);
    this.#idleTimer.unref?.();
  }

  async #cleanup(): Promise<void> {
    if (this.#cleaned) return;
    this.#cleaned = true;
    this.#closing = true;
    clearTimeout(this.#idleTimer);
    for (const lease of this.#leases) this.#releaseLease(lease);
    const stopping = [...this.#services.values()].map((record) => {
      record.state = "stopping";
      return record.service[Symbol.asyncDispose]();
    });
    this.#services.clear();
    await Promise.allSettled(stopping);
    await rm(this.socketPath, { force: true });
    this.#closed.resolve(undefined);
  }
}

function causeError(cause: Cause.Cause<unknown>): Error {
  const error = Cause.squash(cause);
  return error instanceof Error ? error : new Error(String(error));
}
