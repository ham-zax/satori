/**
 * Lightweight TypeScript compiler-provider identity.
 *
 * This leaf has no imports or side effects so identity aggregates can read the
 * provider-owned facts without loading the compiler implementation.
 */

export const TYPESCRIPT_COMPILER_PROVIDER_ID = 'satori-typescript-compiler';
export const JAVASCRIPT_COMPILER_PROVIDER_ID = 'satori-javascript-compiler';
export const TYPESCRIPT_COMPILER_PROVIDER_VERSION = 'ts-compiler-v14';

export function compilerProviderIdForLanguage(
    language: string,
): typeof TYPESCRIPT_COMPILER_PROVIDER_ID | typeof JAVASCRIPT_COMPILER_PROVIDER_ID {
    return language.trim().toLowerCase() === 'javascript'
        ? JAVASCRIPT_COMPILER_PROVIDER_ID
        : TYPESCRIPT_COMPILER_PROVIDER_ID;
}
