/**
 * What differs between the client surfaces in the attempt loop (Task 108).
 *
 * `/v1/messages`, `/v1/responses` and `/v1/chat/completions` run the same
 * loop over a route's hops: credential, eligibility, cooldown, budget
 * admission, dispatch, failure handling, settlement. Before, each surface
 * carried its own copy of that loop, and a fix made in one copy was missing
 * from the others. Now the loop exists once (`Gateway.runAttempts`) and a
 * surface supplies only what is its own: how a hop's upstream body is built,
 * how an error is written in its envelope, and how the answer is rendered.
 */

import type { RequestContext } from '../lifecycle/index.js';
import type {
  CanonicalProviderRequest,
  ErrorCategory,
  ProviderAdapter,
  ProviderUsage,
  TransportResponse,
} from '../providers/types.js';
import type { CredentialClass } from '../routing/eligibility.js';
import type { headersForHop } from './credential-policy.js';
import type {
  GatewayResponse,
  HopRefusal,
  RoutingHop,
  StreamFailure,
} from './server.js';
import type { StreamEnd } from './stream-pipeline.js';

/** The headers and credential class one hop is sent with. */
export type HopAuth = ReturnType<typeof headersForHop>;

/** One attempt of a request, as the lifecycle records it. */
export type AttemptRecord = RequestContext['attempts'][number];

/** A hop that answered 2xx, handed to the surface to render. */
export interface WonHop {
  transportResponse: TransportResponse;
  parsedResponse: ReturnType<ProviderAdapter['parseResponse']>;
  attempt: AttemptRecord;
  /** Emit the request's usage event; with `failure` for a stream that died. */
  emitSuccess(usage: ProviderUsage | undefined, failure?: StreamFailure): void;
  /** Record the answer in the local content log, when that is on. */
  captureResponse(response: unknown): void;
  /** Record how the hop ended; already called for a buffered answer. */
  settle(end: StreamEnd): void;
}

/** What a hop sends, and how its answer becomes the client's response. */
export interface HopDispatch {
  /** The protocol spoken to the provider, for the attempt record. */
  upstreamProtocol: string;
  providerRequest: CanonicalProviderRequest;
  serialized: ReturnType<ProviderAdapter['serializeRequest']>;
  /** The body that is sent: the client's own bytes where nothing changed. */
  body: string;
  /** What the hop changed in the request (`x-aipp-transform`). */
  transforms: string[];
  /** Ask the transport for a streamed answer. */
  stream: boolean;
  /**
   * The provider's own error body and headers go back to the client as they
   * are. False where the client could not read them (a translated route, a
   * cloud platform's own error format).
   */
  relayErrors: boolean;
  render(won: WonHop): GatewayResponse;
}

/** A hop the surface refuses before anything is sent. */
export interface HopRejection {
  upstreamProtocol: string;
  reject: {
    terminal: Parameters<AttemptRecord['complete']>[0];
    outcome: string;
    response: GatewayResponse;
  };
}

/** One surface's part of the attempt loop, for one request. */
export interface SurfaceCodec {
  /**
   * A subscription-pinned route (D-012): one hop, no retry, no rotation, no
   * fallback, and never refused for cooling.
   */
  pinned: boolean;
  /** Feed the subscription-window tracker from a subscription hop's answer. */
  observeSubscriptionWindows: boolean;
  /**
   * Is the hop served in the client's own protocol? Decides whether it may
   * carry the client's credential (Task 33).
   */
  nativeFor(hop: RoutingHop): boolean;
  /** May a hop that joins the queue later (another account) serve this? */
  admissible?: (hop: RoutingHop) => boolean;
  /** Build what one hop sends. Called once per dispatched hop. */
  build(
    hop: RoutingHop,
    adapter: ProviderAdapter,
    auth: HopAuth,
  ): HopDispatch | HopRejection;
  /** An error in this surface's envelope, from an error category. */
  failure(category: ErrorCategory, message: string): GatewayResponse;
  /** No hop was eligible (Task 34). */
  notEligible(message: string): GatewayResponse;
  /** The routed provider is not registered. */
  unknownProvider(message: string): GatewayResponse;
  /** The budget refused the hop, or could not be asked (Task 36). */
  notAdmitted(refusal: HopRefusal): GatewayResponse;
  /** The queue ran out without a terminal answer; cannot normally happen. */
  exhausted(): GatewayResponse;
}

/** Narrow a build result to a rejection. */
export function isHopRejection(
  built: HopDispatch | HopRejection,
): built is HopRejection {
  return 'reject' in built;
}

/** Credential class of a hop; re-exported for codec authors. */
export type { CredentialClass };
