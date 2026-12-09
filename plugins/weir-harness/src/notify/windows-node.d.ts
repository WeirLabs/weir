// Binary file and Windows path operations used by the branding resolver.
declare module 'node:fs' {
  export function readFileSync(path: string): Buffer;
  export function writeFileSync(path: string, data: Uint8Array): void;
}
declare module 'node:path' {
  export const win32: { dirname(path: string): string; join(...paths: string[]): string };
}
