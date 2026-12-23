/**
 * Amazon Bedrock OpenAI-compatible provider adapter (Task 39).
 */

export * from './adapter.js';
export * from './claude.js';
export {
  createBedrockCredentialSource,
  homeOf,
  parseSharedCredentials,
  sharedCredentialsFile,
  type BedrockCredential,
} from './credentials.js';
export * from './eventstream.js';
export * from './sigv4.js';
export * from './reasoning.js';
