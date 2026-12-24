declare module "node:test" {
  export interface TestContext {
    readonly name: string;
    test(name: string, fn: (t: TestContext) => void | Promise<void>): Promise<void>;
  }

  export type TestFn = (t: TestContext) => void | Promise<void>;
  export type HookFn = () => void | Promise<void>;

  export function describe(name: string, fn: () => void | Promise<void>): Promise<void>;
  export function it(name: string, fn: TestFn): Promise<void>;
  export function test(name: string, fn: TestFn): Promise<void>;
  export function before(fn: HookFn): void;
  export function after(fn: HookFn): void;
  export function beforeEach(fn: HookFn): void;
  export function afterEach(fn: HookFn): void;
}

declare module "node:assert/strict" {
  export function ok(value: unknown, message?: string | Error): asserts value;
  export function equal<T>(
    actual: unknown,
    expected: T,
    message?: string | Error,
  ): asserts actual is T;
  export function notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
  export function deepEqual<T>(
    actual: unknown,
    expected: T,
    message?: string | Error,
  ): asserts actual is T;
  export function match(value: string, regExp: RegExp, message?: string | Error): void;
  export function throws(
    block: () => unknown,
    error?: RegExp | ((err: unknown) => boolean) | Record<string, unknown>,
    message?: string | Error,
  ): void;
  export function rejects(
    block: Promise<unknown> | (() => Promise<unknown>),
    error?: RegExp | ((err: unknown) => boolean) | Record<string, unknown>,
    message?: string | Error,
  ): Promise<void>;
  export function fail(message?: string | Error): never;
}

declare module "node:fs" {
  export interface Dirent {
    readonly name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }

  export interface Stats {
    isFile(): boolean;
    isDirectory(): boolean;
  }

  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readFileSync(path: string): Uint8Array;
  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:module" {
  export interface RegisterHooksOptions {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context?: { parentURL?: string }) => { url: string },
    ) => { url: string; shortCircuit?: boolean };
    load?: (
      url: string,
      context: { format?: string },
      nextLoad: (
        url: string,
        context?: { format?: string },
      ) => { format: string; source?: string | Uint8Array },
    ) => { format: string; source?: string | Uint8Array; shortCircuit?: boolean };
  }

  export function registerHooks(hooks: RegisterHooksOptions): { deregister(): void };
}

declare module "node:zlib" {
  export function gzipSync(buf: Uint8Array | string, options?: { level?: number }): Uint8Array;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(p: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}
