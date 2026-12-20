// Where this library lives, as a URL. It is its own file because `import.meta` cannot appear in the
// TypeScript sources, which their tests compile to CommonJS; the build bundles this one untouched, as it
// does `src/register/preload.mjs`. Under jest the import is mapped to `library-url.jest.ts`.
export const LIBRARY_URL = import.meta.url
