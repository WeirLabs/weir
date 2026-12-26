/// <reference lib="es2024.promise" />
// Host-side additions to the bundle's narrow Node contracts (types: []).
declare function setImmediate(callback: () => void): unknown;
declare namespace Buffer { function allocUnsafe(size: number): Buffer }
interface Buffer { copy(target: Uint8Array, offset: number, start: number, end: number): number }
declare module 'node:path' { export function normalize(path: string): string }
declare module 'node:child_process' {
  interface BackgroundPipe {
    on(event: 'error' | 'close' | 'end', listener: () => void): this;
    destroy(): void;
    unref(): void;
  }
  interface BackgroundChild extends ChildProcess {
    readonly stdin: BackgroundPipe & { write(bytes: Uint8Array): boolean };
    readonly stdout: BackgroundPipe;
    readonly stdio: [BackgroundPipe, BackgroundPipe, null, BackgroundPipe];
    on(event: 'error' | 'exit', listener: (...args: any[]) => void): this;
    once(event: 'exit' | 'close', listener: () => void): this;
  }
  export function spawn(file: string, args: string[], options: {
    env: Record<string, string>; stdio: ['pipe', 'pipe', 'ignore', 'pipe']; windowsHide: boolean;
  }): BackgroundChild;
}
