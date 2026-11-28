// Test helpers other storage adapters reuse (AD-18): import from
// `@taleart/server-storage/testing`, never from the production entry point.
export { describeStoragePortContract } from './lib/storage-contract';
