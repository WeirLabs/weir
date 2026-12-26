// Windows path operations used by the branding resolver.
declare module 'node:path' {
  export const win32: { dirname(path: string): string; join(...paths: string[]): string };
}
