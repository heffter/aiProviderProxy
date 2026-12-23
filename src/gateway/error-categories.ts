/**
 * How an error category is recorded and how each client surface names it
 * (moved out of server.ts unchanged, Task 108).
 */

import { type AnthropicErrorType } from '../protocols/anthropic/index.js';
import { type ChatErrorType } from '../protocols/openai-chat/index.js';
import { type ErrorCategory } from '../providers/types.js';
import { type ResponsesErrorType } from '../protocols/openai-responses/index.js';
import { type TerminalState } from '../lifecycle/index.js';

export function categoryToTerminalState(
  category: ErrorCategory,
): TerminalState {
  switch (category) {
    case 'provider_timeout':
      return 'timeout';
    case 'client_cancelled':
      return 'client_cancelled';
    case 'client_validation_error':
    case 'provider_validation_error':
      return 'validation_error';
    case 'policy_rejected':
      return 'policy_rejected';
    default:
      return 'upstream_error';
  }
}

/** Map a canonical error category to an Anthropic client error type. */
export function categoryToAnthropicError(
  category: ErrorCategory,
): AnthropicErrorType {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return 'authentication_error';
    case 'policy_rejected':
      return 'permission_error';
    case 'provider_rate_limited':
      return 'rate_limit_error';
    case 'provider_overloaded':
      return 'overloaded_error';
    case 'provider_validation_error':
    case 'client_validation_error':
      return 'invalid_request_error';
    default:
      return 'api_error';
  }
}

/** Map a canonical error category to an OpenAI Responses client error. */
export function categoryToResponsesError(category: ErrorCategory): {
  type: ResponsesErrorType;
  status: number;
} {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return { type: 'authentication_error', status: 401 };
    case 'policy_rejected':
      return { type: 'permission_error', status: 403 };
    case 'provider_rate_limited':
    case 'provider_overloaded':
      return { type: 'rate_limit_error', status: 429 };
    case 'provider_validation_error':
    case 'client_validation_error':
    case 'capability_unsupported':
      return { type: 'invalid_request_error', status: 400 };
    default:
      return { type: 'server_error', status: 500 };
  }
}

/** Map a canonical error category to an OpenAI Chat client error. */
export function categoryToChatError(category: ErrorCategory): {
  type: ChatErrorType;
  status: number;
} {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return { type: 'authentication_error', status: 401 };
    case 'policy_rejected':
      return { type: 'permission_error', status: 403 };
    case 'provider_rate_limited':
    case 'provider_overloaded':
      return { type: 'rate_limit_error', status: 429 };
    case 'provider_validation_error':
    case 'client_validation_error':
    case 'capability_unsupported':
      return { type: 'invalid_request_error', status: 400 };
    default:
      return { type: 'server_error', status: 500 };
  }
}
