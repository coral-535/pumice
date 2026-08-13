import { NodeServices, NodeSocket } from "@effect/platform-node";
import { Effect, Exit, Fiber, Layer, Schedule, Scope, Stream } from "effect";
import { ChildProcess } from "effect/unstable/process";
import { RpcClient, RpcSerialization, type RpcGroup } from "effect/unstable/rpc";
import { RpcClientError } from "effect/unstable/rpc/RpcClientError";
import { fileURLToPath } from "node:url";
import { deferred, type Deferred } from "./deferred.ts";
import { normalizePlan, type Plan, type ServiceDefinition } from "./definitions.ts";
import type { AcquiredPlan } from "./daemon.ts";
import { DaemonDisconnectedError, ServiceExitedError, deserializeError } from "./errors.ts";
import { DaemonRpcs, type DaemonMessage, type DaemonRpcError } from "./protocol.ts";
import { resolveRuntime, type RuntimePaths } from "./runtime.ts";

const DAEMON_ENTRY = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts") ? "../daemon-cli.ts" : "./daemon-cli.mjs",
    import.meta.url,
  ),
);

export const TASK_SCOPED_ENVIRONMENT_VARIABLES = [
  "VP_RUN_IPC_NAME",
  "VP_RUN_NODE_CLIENT_PATH",
  "FSPY_PAYLOAD",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
] as const;

export type DaemonEvent =
  | {
      type: "service-exited";
      service: string;
      generation: number;
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | { type: "daemon-disconnected" };

export interface ServiceGuardOptions {
  socketPath?: string;
  lockPath?: string;
  connectTimeout?: number;
  startDaemon?: boolean;
  daemonEntry?: string;
  output?: (message: string) => void;
}

type DaemonFailure = DaemonDisconnectedError | ServiceExitedError;
type DaemonRuntime = Pick<RuntimePaths, "worktree" | "socketPath" | "lockPath">;
type DaemonClient = RpcClient.RpcClient<RpcGroup.Rpcs<typeof DaemonRpcs>, RpcClientError>;

interface RpcConnection {
  client: DaemonClient;
  scope: Scope.Closeable;
  disconnected: Promise<void>;
}

export class ServiceGuard implements AsyncDisposable {
  readonly failure: Promise<DaemonFailure>;

  #client: DaemonClient;
  #scope: Scope.Closeable;
  #failure: Deferred<DaemonFailure> = deferred<DaemonFailure>();
  #failureSettled = false;
  #listeners = new Set<(event: DaemonEvent) => void>();
  #requests = new Set<Fiber.Fiber<void, never>>();
  #pendingReady = new Set<Deferred<AcquiredPlan>>();
  #disposing = false;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  #output: (message: string) => void;

  private constructor(connection: RpcConnection, output = defaultOutput) {
    this.#client = connection.client;
    this.#scope = connection.scope;
    this.#output = output;
    this.failure = this.#failure.promise;
    void connection.disconnected.then(() => this.#disconnected());
  }

  static async connect(
    worktreePath = process.cwd(),
    options: ServiceGuardOptions = {},
  ): Promise<ServiceGuard> {
    const runtime: DaemonRuntime = options.socketPath
      ? {
          worktree: worktreePath,
          socketPath: options.socketPath,
          lockPath: options.lockPath ?? `${options.socketPath}.lock`,
        }
      : await resolveRuntime(worktreePath);
    const connection = await connectOrStart(runtime, options);
    const guard = new ServiceGuard(connection, options.output);
    try {
      await guard.#openSession();
      return guard;
    } catch (error) {
      await guard[Symbol.asyncDispose]();
      throw error;
    }
  }

  static create(
    worktreePath = process.cwd(),
    options: ServiceGuardOptions = {},
  ): Promise<ServiceGuard> {
    return ServiceGuard.connect(worktreePath, options);
  }

  run(plan: Plan | ServiceDefinition[]): Promise<AcquiredPlan> {
    if (this.#disposed || this.#disposing) throw new Error("ServiceGuard is disposed");
    const ready = deferred<AcquiredPlan>();
    this.#pendingReady.add(ready);
    let fiber!: Fiber.Fiber<void, never>;
    const consume = this.#client.AcquirePlan({ plan: normalizePlan(plan) }).pipe(
      Stream.runForEach((message) => Effect.sync(() => this.#receive(message, ready))),
      Effect.catch((error) => Effect.sync(() => this.#requestFailed(error, ready))),
      Effect.ensuring(
        Effect.sync(() => {
          this.#requests.delete(fiber);
        }),
      ),
    );
    fiber = Effect.runFork(consume);
    this.#requests.add(fiber);
    return ready.promise;
  }

  onEvent(listener: (event: DaemonEvent) => void): Disposable {
    if (this.#disposed || this.#disposing) throw new Error("ServiceGuard is disposed");
    this.#listeners.add(listener);
    let disposed = false;
    return {
      [Symbol.dispose]: () => {
        if (disposed) return;
        disposed = true;
        this.#listeners.delete(listener);
      },
    };
  }

  async #openSession(): Promise<void> {
    const ready = deferred<void>();
    let fiber!: Fiber.Fiber<void, never>;
    const consume = this.#client.OpenSession().pipe(
      Stream.runForEach(() => Effect.sync(() => ready.resolve(undefined))),
      Effect.catch((error) =>
        Effect.sync(() => {
          const disconnected = new DaemonDisconnectedError(undefined, { cause: error });
          ready.reject(disconnected);
          this.#disconnected(disconnected);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          this.#requests.delete(fiber);
        }),
      ),
    );
    fiber = Effect.runFork(consume);
    this.#requests.add(fiber);
    await ready.promise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#disposing = true;
    await Promise.all(
      [...this.#requests].map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))),
    );
    await Effect.runPromise(Scope.close(this.#scope, Exit.void));
    this.#requests.clear();
    this.#pendingReady.clear();
    this.#disposed = true;
    this.#disposing = false;
    this.#listeners.clear();
  }

  #receive(message: DaemonMessage, ready: Deferred<AcquiredPlan>): void {
    if (message.type === "service-acquisition") {
      this.#output(
        message.action === "started"
          ? `Starting ${message.service}...`
          : `Using existing ${message.service} service.`,
      );
      return;
    }
    this.#pendingReady.delete(ready);
    ready.resolve({ services: [...message.services] });
  }

  #requestFailed(error: DaemonRpcError | RpcClientError, ready: Deferred<AcquiredPlan>): void {
    if (this.#disposing || this.#disposed) return;
    this.#pendingReady.delete(ready);
    if (error instanceof RpcClientError) {
      const disconnected = new DaemonDisconnectedError(undefined, { cause: error });
      ready.reject(disconnected);
      if (this.#failureSettled) return;
      this.#emit({ type: "daemon-disconnected" });
      this.#fail(disconnected);
      return;
    }

    const failure = deserializeError(error);
    ready.reject(failure);
    if (!(failure instanceof ServiceExitedError)) return;
    this.#emit({
      type: "service-exited",
      service: failure.service,
      generation: failure.generation,
      code: failure.exitCode,
      signal: failure.signal,
    });
    this.#fail(failure);
  }

  #emit(event: DaemonEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  #fail(error: DaemonFailure): void {
    if (this.#failureSettled) return;
    this.#failureSettled = true;
    this.#failure.resolve(error);
  }

  #disconnected(error = new DaemonDisconnectedError()): void {
    if (this.#disposing || this.#disposed) return;
    if (this.#failureSettled) return;
    for (const ready of this.#pendingReady) ready.reject(error);
    this.#pendingReady.clear();
    this.#emit({ type: "daemon-disconnected" });
    this.#fail(error);
  }
}

function defaultOutput(message: string): void {
  console.error(message);
}

async function connectOrStart(
  runtime: DaemonRuntime,
  options: ServiceGuardOptions,
): Promise<RpcConnection> {
  const timeout = options.connectTimeout ?? 5_000;
  const deadline = Date.now() + timeout;
  let launched = false;
  let lastError: unknown;
  do {
    try {
      return await connectRpc(runtime.socketPath, Math.max(1, deadline - Date.now()));
    } catch (error) {
      lastError = error;
      if (options.startDaemon === false) throw error;
      if (!launched) {
        launchDaemon(runtime, options);
        launched = true;
      }
      await Effect.runPromise(Effect.sleep(25));
    }
  } while (Date.now() < deadline);
  throw new DaemonDisconnectedError(
    `could not connect to the Pumice daemon at ${runtime.socketPath}`,
    { cause: lastError },
  );
}

async function connectRpc(socketPath: string, timeout: number): Promise<RpcConnection> {
  const scope = Effect.runSync(Scope.make());
  const disconnected = deferred<void>();
  try {
    const protocol = Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }).pipe(
        Effect.provideService(
          RpcClient.ConnectionHooks,
          RpcClient.ConnectionHooks.of({
            onConnect: Effect.void,
            onDisconnect: Effect.sync(() => disconnected.resolve(undefined)),
          }),
        ),
      ),
    ).pipe(
      Layer.provide(NodeSocket.layerNet({ path: socketPath })),
      Layer.provide(RpcSerialization.layerNdjson),
    );
    const context = await Effect.runPromise(Layer.build(protocol).pipe(Scope.provide(scope)));
    const client = await Effect.runPromise(
      RpcClient.make(DaemonRpcs).pipe(Effect.provide(context), Scope.provide(scope)),
    );
    await Effect.runPromise(client.Ping().pipe(Effect.timeout(timeout)));
    return { client, scope, disconnected: disconnected.promise };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}

function launchDaemon(runtime: DaemonRuntime, options: ServiceGuardOptions): void {
  const command = ChildProcess.make(
    process.execPath,
    [
      options.daemonEntry ?? DAEMON_ENTRY,
      "--socket",
      runtime.socketPath,
      "--lock",
      runtime.lockPath,
    ],
    {
      cwd: runtime.worktree,
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: definedEnvironment(daemonEnvironment(process.env)),
    },
  );
  const launch = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* command;
      yield* child.unref;
    }),
  ).pipe(
    Effect.provide(NodeServices.layer),
    Effect.catchCause(() => Effect.void),
  );
  Effect.runFork(launch);
}

export function daemonEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...source };
  for (const name of TASK_SCOPED_ENVIRONMENT_VARIABLES) delete environment[name];
  return environment;
}

function definedEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
