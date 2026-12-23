/**
 * Claude on Google Vertex AI with the Anthropic Messages body (Task 107).
 *
 * Facts used (Anthropic's "Claude models on Google Cloud" page and the
 * official `@anthropic-ai/vertex-sdk`, read 2026-12-23):
 *
 * - `POST https://{host}/v1/projects/{project}/locations/{location}/publishers/anthropic/models/{model}:rawPredict`,
 *   or `:streamRawPredict` for a stream. The host is
 *   `aiplatform.googleapis.com` for the `global` location,
 *   `aiplatform.{us|eu}.rep.googleapis.com` for the `us` and `eu`
 *   multi-regions, and `{region}-aiplatform.googleapis.com` for a region.
 * - The body is the Messages body without `model` and with
 *   `anthropic_version: "vertex-2023-10-16"`. `stream` stays in the body.
 *   Beta flags stay in the `anthropic-beta` header.
 * - The answer, streamed or not, is Anthropic's own: the message JSON, or
 *   server-sent events.
 * - Auth is a Google OAuth access token as a bearer token (credentials.ts).
 *
 * The client's own credential is never sent: it is an Anthropic or gateway
 * credential and must not travel to Google.
 */

import { createAnthropicAdapter } from '../anthropic/adapter.js';
import {
  forwardedBetas,
  headerOf,
  platformMessagesBody,
  VERTEX_ANTHROPIC_VERSION,
} from '../anthropic/platform-body.js';
import { CredentialUnavailableError } from '../errors.js';
import type {
  CanonicalProviderRequest,
  ProviderAdapter,
  ProviderAdapterConfig,
  TransportRequest,
} from '../types.js';
import {
  createGoogleTokenSource,
  type GoogleTokenSource,
} from './credentials.js';

/** The location used when none is configured: Google's global endpoint. */
export const DEFAULT_VERTEX_LOCATION = 'global';

/** A Vertex location: `global`, `us`, `eu`, or a region such as `us-east5`. */
export const VERTEX_LOCATION_PATTERN = /^(global|us|eu|[a-z]+-[a-z]+\d+)$/;

/** A Google Cloud project id. */
export const VERTEX_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The API host of a location. */
export function vertexHost(location: string): string {
  if (!VERTEX_LOCATION_PATTERN.test(location)) {
    throw new Error(`Invalid Vertex AI location "${location}"`);
  }
  if (location === 'global') {
    return 'aiplatform.googleapis.com';
  }
  if (location === 'us' || location === 'eu') {
    return `aiplatform.${location}.rep.googleapis.com`;
  }
  return `${location}-aiplatform.googleapis.com`;
}

/** Dependencies for the Vertex adapter. */
export interface VertexAdapterDeps {
  env?: NodeJS.ProcessEnv;
  /** `providers.vertex.project`; else the env, else the credentials file. */
  project?: string;
  /** `providers.vertex.location`; else `CLOUD_ML_REGION`, else `global`. */
  location?: string;
  /** `providers.vertex.credentialsFile`. */
  credentialsFile?: string;
  /** `providers.vertex.dropBetas`. */
  dropBetas?: readonly string[];
  /** A token source to use instead of the file-based one (tests). */
  tokens?: GoogleTokenSource;
  home?: string;
  now?: () => number;
}

/** The env vars Google's and Anthropic's tools read the project from. */
const PROJECT_ENVS = [
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
] as const;

/** Build the Vertex adapter. Nothing is read or fetched until it is used. */
export function createVertexAdapter(
  deps: VertexAdapterDeps = {},
): ProviderAdapter & { hasCredential(): boolean } {
  const env = deps.env ?? process.env;
  const anthropic = createAnthropicAdapter({ env: {} });
  const tokens =
    deps.tokens ??
    createGoogleTokenSource({
      env,
      credentialsFile: deps.credentialsFile,
      home: deps.home,
      now: deps.now,
    });
  const envLocation = env.CLOUD_ML_REGION;
  const location =
    deps.location ??
    (envLocation && VERTEX_LOCATION_PATTERN.test(envLocation)
      ? envLocation
      : DEFAULT_VERTEX_LOCATION);
  const defaultBaseUrl = `https://${vertexHost(location)}/v1`;

  const project = (): string | undefined => {
    const fromEnv = PROJECT_ENVS.map((name) => env[name]).find(Boolean);
    const id = deps.project ?? fromEnv ?? tokens.projectId();
    return id && VERTEX_PROJECT_PATTERN.test(id) ? id : undefined;
  };

  const serializeRequest = (
    request: CanonicalProviderRequest,
    config?: ProviderAdapterConfig,
  ): TransportRequest => {
    const projectId = project();
    if (!projectId) {
      throw new CredentialUnavailableError(
        'No Google Cloud project for Vertex AI: set providers.vertex.project ' +
          'or GOOGLE_CLOUD_PROJECT, or use a credentials file that names one.',
      );
    }
    const betas = forwardedBetas(
      headerOf(request.headers, 'anthropic-beta'),
      deps.dropBetas,
    );
    const method = request.stream ? 'streamRawPredict' : 'rawPredict';
    return {
      url:
        `${config?.baseUrl ?? defaultBaseUrl}/projects/${projectId}` +
        `/locations/${location}/publishers/anthropic/models/` +
        `${encodeURIComponent(request.model)}:${method}`,
      method: 'POST',
      // No client header but the beta flags travels to Google.
      headers: {
        'content-type': 'application/json',
        ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
      },
      body: JSON.stringify(
        platformMessagesBody(request.body, VERTEX_ANTHROPIC_VERSION),
      ),
    };
  };

  return {
    ...anthropic,
    id: 'vertex',
    displayName: 'Claude on Google Vertex AI',
    upstreamProtocols: ['anthropic'],
    authModes: ['oauth'],
    resolveBaseUrl: (config?: ProviderAdapterConfig) =>
      config?.baseUrl ?? defaultBaseUrl,
    serializeRequest,
    authorize: async (request, context) => ({
      ...request,
      headers: {
        ...request.headers,
        authorization: `Bearer ${await tokens.token(
          context.transport,
          context.signal,
        )}`,
      },
    }),
    // Google wraps its own refusals (quota, permission) in its own error
    // JSON; the status is what classifies them.
    classifyError: (input) =>
      anthropic.classifyError(
        input.cause === undefined ? { status: input.status } : input,
      ),
    // No call that costs nothing exists without a token; "configured" is
    // the honest answer a probe can give.
    healthCheckIsLocal: true,
    healthCheck: () =>
      Promise.resolve(tokens.available() && project() !== undefined),
    hasCredential: () => tokens.available() && project() !== undefined,
  };
}
