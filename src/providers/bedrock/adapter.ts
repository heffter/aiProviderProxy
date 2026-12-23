/**
 * Amazon Bedrock adapter: the OpenAI-compatible endpoint (Task 39) and
 * Claude with the Anthropic Messages body (Task 107).
 *
 * Which of the two a request uses is the caller's choice
 * (`upstreamProtocol`): `anthropic` for a Claude model, sent to
 * `InvokeModel` (see claude.ts); anything else as described below.
 *
 * The credential is added by {@link ProviderAdapter.authorize}, after the
 * gateway has fixed the body: a Bedrock API key as a bearer token, or AWS
 * keys from the environment or a shared profile as a SigV4 signature (see
 * credentials.ts). The client's own credential is never sent.
 *
 * Bedrock serves the OpenAI Responses and Chat Completions APIs at
 * `https://bedrock-runtime.{region}.amazonaws.com/openai/v1`. Amazon Ergo
 * (`us.amazon.ergo-1.0`, `global.amazon.ergo-1.0`) is reached only there, and
 * only through those cross-Region inference profiles. This adapter reuses the
 * OpenAI adapter's request paths, response and stream parsing, usage
 * extraction and error classification, and differs in four ways:
 *
 * - Auth is a Bedrock API key sent as a Bearer token, read from
 *   `AWS_BEARER_TOKEN_BEDROCK` (or `providers.bedrock.credential`), or a
 *   SigV4 signature when there is no such key.
 * - The client's own credential is never sent: it is an OpenAI or gateway
 *   credential, and must not travel to AWS.
 * - Responses requests are sent with `store: false`. Bedrock's default is
 *   `true`, which keeps input and output for 30 days in whichever Region
 *   served the request (any Region a global profile routes to). The change
 *   is declared in `x-aipp-transform`.
 * - The request id comes from `x-amzn-requestid` when `x-request-id` is
 *   absent.
 *
 * Usage follows the OpenAI convention: cached tokens are a subset of the
 * input count, and pricing subtracts them (`priceUsage`).
 */

import { createAnthropicAdapter } from '../anthropic/adapter.js';
import { createOpenAIAdapter } from '../openai/index.js';
import {
  AWS_EVENT_STREAM,
  bedrockClaudeSse,
  serializeBedrockClaude,
} from './claude.js';
import {
  BEDROCK_KEY_ENV,
  createBedrockCredentialSource,
} from './credentials.js';
import { signSigV4 } from './sigv4.js';
import type {
  CanonicalProviderRequest,
  ProviderAdapter,
  ProviderAdapterConfig,
  TransportRequest,
  TransportResponse,
} from '../types.js';

export { BEDROCK_KEY_ENV };

/** Fallback Region when neither config nor the AWS env vars name one. */
export const DEFAULT_BEDROCK_REGION = 'us-east-1';

/** An AWS Region name, for example `us-east-1` or `us-gov-west-1`. */
const REGION_PATTERN = /^[a-z]{2}(-gov)?-[a-z]+-\d+$/;

/** The OpenAI-compatible base URL of a Bedrock Runtime Region. */
export function bedrockBaseUrl(region: string): string {
  if (!REGION_PATTERN.test(region)) {
    throw new Error(`Invalid AWS Region "${region}" for Amazon Bedrock`);
  }
  return `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`;
}

/** Dependencies for the Bedrock adapter. */
export interface BedrockAdapterDeps {
  env?: NodeJS.ProcessEnv;
  /** `providers.bedrock.region`; else AWS_REGION, AWS_DEFAULT_REGION. */
  region?: string;
  /** `providers.bedrock.profile`: the shared-credentials profile to sign with. */
  profile?: string;
  /** `providers.bedrock.dropBetas`: beta-flag prefixes not sent to Bedrock. */
  dropBetas?: readonly string[];
  /** The user's home directory; injectable for tests. */
  home?: string;
  now?: () => number;
}

/** The Region in a Bedrock Runtime host name, if it is one. */
function regionOfHost(url: string): string | undefined {
  return /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\./.exec(
    new URL(url).host,
  )?.[1];
}

function headerValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * Whether a response body is an Anthropic message: its top level says so.
 * (A Responses answer has `"type":"message"` too, but on its output items.)
 */
function isAnthropicMessage(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { type?: unknown; role?: unknown };
    return parsed.type === 'message' && parsed.role === 'assistant';
  } catch {
    return false;
  }
}

/** Build the Bedrock adapter. */
export function createBedrockAdapter(
  deps: BedrockAdapterDeps = {},
): ProviderAdapter {
  const env = deps.env ?? process.env;
  // A configured Region is schema-validated and wins. An env Region that is
  // not a Region name is ignored rather than failing gateway startup.
  const envRegion = env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  const region =
    deps.region ??
    (envRegion && REGION_PATTERN.test(envRegion)
      ? envRegion
      : DEFAULT_BEDROCK_REGION);
  const defaultBaseUrl = bedrockBaseUrl(region);
  // The OpenAI adapter does the protocol work; it reads no key here, because
  // the Authorization header is replaced below.
  const openai = createOpenAIAdapter({ env: {} });
  // Parses Claude's answers; it never serializes, so it reads no key.
  const anthropic = createAnthropicAdapter({ env: {} });
  const credentials = createBedrockCredentialSource({
    env,
    profile: deps.profile,
    home: deps.home,
  });

  const serializeRequest = (
    request: CanonicalProviderRequest,
    config?: ProviderAdapterConfig,
  ): TransportRequest => {
    if (request.upstreamProtocol === 'anthropic') {
      return serializeBedrockClaude(
        request,
        config?.baseUrl ?? defaultBaseUrl,
        deps.dropBetas,
      );
    }
    const body =
      request.upstreamProtocol === 'openai_responses'
        ? { ...request.body, store: false }
        : request.body;
    // No client headers reach the OpenAI serializer: never passthrough.
    const out = openai.serializeRequest(
      { ...request, body, headers: {} },
      { baseUrl: config?.baseUrl ?? defaultBaseUrl },
    );
    // The OpenAI serializer writes no credential here (it was given no
    // key); authorize() adds the Bedrock one.
    const { authorization: _none, ...headers } = out.headers;
    return { ...out, headers };
  };

  const authorize = (request: TransportRequest): Promise<TransportRequest> => {
    // Synchronous work in a promise: a missing credential rejects.
    return Promise.resolve().then(() => {
      const credential = credentials.resolve();
      if (credential.kind === 'bearer') {
        return {
          ...request,
          headers: {
            ...request.headers,
            authorization: `Bearer ${credential.token}`,
          },
        };
      }
      return {
        ...request,
        headers: signSigV4(request, credential.credentials, {
          region: regionOfHost(request.url) ?? region,
          service: 'bedrock',
          now: deps.now?.(),
        }),
      };
    });
  };

  return {
    ...openai,
    id: 'bedrock',
    displayName: 'Amazon Bedrock',
    upstreamProtocols: [...openai.upstreamProtocols, 'anthropic'],
    authModes: ['env'],
    capabilities: {
      streaming: true,
      tools: true,
      vision: false,
      promptCaching: true,
      reasoning: true,
    },
    resolveBaseUrl: (config?: ProviderAdapterConfig) =>
      config?.baseUrl ?? defaultBaseUrl,
    serializeRequest,
    authorize,
    byteStreamType: AWS_EVENT_STREAM,
    decodeByteStream: bedrockClaudeSse,
    parseResponse: (response: TransportResponse) => {
      // A Claude answer is an Anthropic message; its usage and stop reason
      // are read the Anthropic way. Everything else is OpenAI-shaped.
      const parsed = isAnthropicMessage(response.body)
        ? anthropic.parseResponse(response)
        : openai.parseResponse(response);
      return {
        ...parsed,
        providerRequestId:
          parsed.providerRequestId ??
          headerValue(response.headers, 'x-amzn-requestid'),
      };
    },
    // 424: the model failed while answering (ModelErrorException), which
    // AWS documents as retryable; it is a server error, not the caller's.
    classifyError: (input) =>
      openai.classifyError(
        input.status === 424 ? { ...input, status: 500 } : input,
      ),
    // Reachability only: an unauthenticated GET, so a probe never spends.
    healthCheck: (transport, config) =>
      openai.healthCheck(transport, {
        baseUrl: config?.baseUrl ?? defaultBaseUrl,
      }),
  };
}
