/** Faux module `electron`, injecté par esbuild pour tester BinaryManager hors d'Electron. */
export const app = { getPath: () => globalThis.__fakeUserData }
