import { NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Fiber } from "effect";
import { ChildProcess } from "effect/unstable/process";
import type { ChildProcessHandle } from "effect/unstable/process/ChildProcessSpawner";
import type { StdioOptions } from "node:child_process";
import { deferred } from "./deferred.ts";

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
}

export interface ManagedProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  additionalArgs?: readonly string[];
  stdio?: StdioOptions;
  terminationGracePeriod?: number;
}

/** Promise-compatible facade over Effect's scoped Node child-process service. */
export class ManagedProcess implements AsyncDisposable {
  readonly command: string;
  readonly terminationGracePeriod: number;
  readonly spawned: Promise<void>;
  readonly exited: Promise<ProcessResult>;

  #handle: ChildProcessHandle | undefined;
  #fiber: Fiber.Fiber<ProcessResult>;
  #termination: Promise<ProcessResult> | undefined;
  #terminationSignal: NodeJS.Signals | null = null;

  constructor(command: string, options: ManagedProcessOptions = {}) {
    this.command = command;
    this.terminationGracePeriod = options.terminationGracePeriod ?? 5_000;
    const spawned = deferred<void>();
    this.spawned = spawned.promise;
    void this.spawned.catch(() => {});

    const invocation = shellInvocation(command, options.additionalArgs ?? []);
    const stdio = normalizeStdio(options.stdio ?? "inherit");
    const child = ChildProcess.make(invocation.file, invocation.arguments, {
      shell: invocation.shell,
      cwd: options.cwd,
      env: processEnvironment(options.env),
      stdin: stdio.stdin,
      stdout: stdio.stdout,
      stderr: stdio.stderr,
      detached: process.platform !== "win32",
      forceKillAfter: this.terminationGracePeriod,
    });

    const setHandle = (handle: ChildProcessHandle) => {
      this.#handle = handle;
    };
    const terminationSignal = () => this.#terminationSignal;
    const program = Effect.scoped(
      Effect.gen(function* () {
        const acquired = yield* Effect.exit(child);
        if (Exit.isFailure(acquired)) {
          const error = causeError(acquired.cause);
          spawned.reject(error);
          return { code: null, signal: null, error } satisfies ProcessResult;
        }

        setHandle(acquired.value);
        spawned.resolve(undefined);
        const exit = yield* Effect.exit(acquired.value.exitCode);
        if (Exit.isSuccess(exit)) {
          return { code: exit.value, signal: null, error: null } satisfies ProcessResult;
        }
        return {
          code: null,
          signal: terminationSignal(),
          error: terminationSignal() ? null : causeError(exit.cause),
        } satisfies ProcessResult;
      }),
    ).pipe(Effect.provide(NodeServices.layer));

    this.#fiber = Effect.runFork(program);
    this.exited = Effect.runPromise(Fiber.join(this.#fiber));
  }

  get pid(): number | undefined {
    return this.#handle?.pid;
  }

  get finished(): boolean {
    return this.#fiber.pollUnsafe() !== undefined;
  }

  terminate(signal: NodeJS.Signals = "SIGTERM"): Promise<ProcessResult> {
    this.#termination ??= this.#terminate(signal);
    return this.#termination;
  }

  async #terminate(signal: NodeJS.Signals): Promise<ProcessResult> {
    this.#terminationSignal = signal;
    try {
      await this.spawned;
    } catch {
      await Effect.runPromise(Fiber.interrupt(this.#fiber));
      return this.exited;
    }

    const handle = this.#handle;
    if (!handle) return this.exited;
    if (!this.finished || groupIsAlive(handle.pid)) {
      await Effect.runPromise(
        handle
          .kill({ killSignal: signal, forceKillAfter: this.terminationGracePeriod })
          .pipe(Effect.catch(() => Effect.void)),
      );
      const stopped = await waitForProcessGroup(handle.pid, this.terminationGracePeriod);
      if (!stopped) {
        signalProcessGroup(handle.pid, "SIGKILL");
        await waitForProcessGroup(handle.pid, 1_000);
      }
    }
    return this.exited;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.terminate();
  }
}

function normalizeStdio(stdio: StdioOptions): {
  stdin: ChildProcess.CommandInput;
  stdout: ChildProcess.CommandOutput;
  stderr: ChildProcess.CommandOutput;
} {
  const normalized = typeof stdio === "string" ? [stdio, stdio, stdio] : stdio;
  return {
    stdin: normalizeStdioEntry(normalized[0], "stdin") as ChildProcess.CommandInput,
    stdout: normalizeStdioEntry(normalized[1], "stdout") as ChildProcess.CommandOutput,
    stderr: normalizeStdioEntry(normalized[2], "stderr") as ChildProcess.CommandOutput,
  };
}

function normalizeStdioEntry(
  entry: NonNullable<StdioOptions>[number] | undefined,
  stream: "stdin" | "stdout" | "stderr",
): "pipe" | "inherit" | "ignore" | "overlapped" {
  if (entry === undefined || entry === null) return "pipe";
  if (entry === "pipe" || entry === "inherit" || entry === "ignore" || entry === "overlapped") {
    return entry;
  }
  throw new TypeError(`Pumice received an unsupported child ${stream} configuration`);
}

function processEnvironment(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function causeError(cause: Cause.Cause<unknown>): Error {
  const error = Cause.squash(cause);
  return error instanceof Error ? error : new Error(String(error));
}

function shellInvocation(
  command: string,
  additionalArgs: readonly string[],
): { file: string; arguments: string[]; shell: boolean } {
  if (additionalArgs.length === 0) return { file: command, arguments: [], shell: true };
  if (process.platform === "win32") {
    return { file: command, arguments: [...additionalArgs], shell: true };
  }
  return {
    file: process.env.SHELL || "/bin/sh",
    arguments: ["-c", `${command} "$@"`, "pumice-command", ...additionalArgs],
    shell: false,
  };
}

export function sleep(milliseconds: number): Promise<void> {
  return Effect.runPromise(Effect.sleep(milliseconds));
}

function groupIsAlive(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitForProcessGroup(pid: number, milliseconds: number): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while (groupIsAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await Effect.runPromise(Effect.sleep(Math.min(10, deadline - Date.now())));
  }
  return true;
}
