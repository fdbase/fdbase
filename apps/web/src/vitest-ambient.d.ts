declare module 'vitest' {
  export function describe(name: string, fn: () => void): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;

  export interface Assertion<T = unknown> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toHaveLength(expected: number): void;
    toHaveBeenCalledWith(...args: unknown[]): void;
    toHaveBeenCalledTimes(times: number): void;
    not: Assertion<T>;
  }

  export function expect<T = unknown>(actual: T): Assertion<T>;

  export interface MockFunction<
    TArgs extends unknown[] = unknown[],
    TReturn = unknown,
  > {
    (...args: TArgs): TReturn;
    mockResolvedValue(value: Awaited<TReturn>): MockFunction<TArgs, TReturn>;
    mockRejectedValue(reason: unknown): MockFunction<TArgs, TReturn>;
    mockImplementation(
      fn: (...args: TArgs) => TReturn,
    ): MockFunction<TArgs, TReturn>;
    mockClear(): void;
    mockReset(): void;
  }

  export const vi: {
    fn<TArgs extends unknown[] = unknown[], TReturn = unknown>(
      impl?: (...args: TArgs) => TReturn,
    ): MockFunction<TArgs, TReturn>;
    mock(
      moduleName: string,
      factory?: () =>
        | Record<string, unknown>
        | Promise<Record<string, unknown>>,
    ): void;
    clearAllMocks(): void;
    resetAllMocks(): void;
  };
}
