/**
 * Amazon Bedrock OpenAI-compatible adapter (Task 39).
 *
 * Bedrock serves the OpenAI Responses and Chat Completions APIs at
 * `https://bedrock-runtime.{region}.amazonaws.com/openai/v1`. Amazon Ergo
 * (`us.amazon.ergo-1.0`, `global.amazon.ergo-1.0`) is reached only there, and
 * only through those cross-Region inference profiles. This adapter reuses the
 * OpenAI adapter's request paths, response and stream parsing, usage
 * extraction and error classification, and differs in four ways:
 *
 * - Auth is a Bedrock API key sent as a Bearer token, read from
 *   `AWS_BEARER_TOKEN_BEDROCK` (or `providers.bedrock.credential`). SigV4
 *   signing is not implemented (DF7).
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

import { createOpenAIAdapter } from '../openai/index.js';
import type {
  CanonicalProviderRequest,
  ProviderAdapter,
  ProviderAdapterConfig,
  TransportRequest,
  TransportResponse,
} from '../types.js';

/** The env var holding the Bedrock API key (the AWS SDK's own name). */
export const BEDROCK_KEY_ENV = 'AWS_BEARER_TOKEN_BEDROCK';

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

/** Build the Bedrock OpenAI-compatible adapter. */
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

  const serializeRequest = (
    request: CanonicalProviderRequest,
    config?: ProviderAdapterConfig,
  ): TransportRequest => {
    const body =
      request.upstreamProtocol === 'openai_responses'
        ? { ...request.body, store: false }
        : request.body;
    // No client headers reach the OpenAI serializer: never passthrough.
    const out = openai.serializeRequest(
      { ...request, body, headers: {} },
      { baseUrl: config?.baseUrl ?? defaultBaseUrl },
    );
    const key = env[BEDROCK_KEY_ENV];
    return {
      ...out,
      headers: {
        ...out.headers,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
    };
  };

  return {
    ...openai,
    id: 'bedrock',
    displayName: 'Amazon Bedrock',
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
    parseResponse: (response: TransportResponse) => {
      const parsed = openai.parseResponse(response);
      return {
        ...parsed,
        providerRequestId:
          parsed.providerRequestId ??
          headerValue(response.headers, 'x-amzn-requestid'),
      };
    },
    // Reachability only: an unauthenticated GET, so a probe never spends.
    healthCheck: (transport, config) =>
      openai.healthCheck(transport, {
        baseUrl: config?.baseUrl ?? defaultBaseUrl,
      }),
  };
}
