/**
 * The provider check of `aipp doctor --check-providers` (Task 115).
 *
 * Each enabled provider is asked one question that costs nothing: its
 * adapter's health check, which lists models with the gateway's own key
 * or, where no free call exists, looks at the credentials on this
 * machine. It is opt-in because it sends the keys to the providers, which
 * a plain `aipp doctor` never does.
 *
 * A provider the gateway has no key of its own for is not asked: the
 * request would be refused, and that says nothing about a client that
 * brings its own credential.
 */

import { redactError } from '../config/index.js';
import type { ProviderAdapter, Transport } from '../providers/types.js';

/** The outcome for one provider. */
export interface ProviderCheck {
  id: string;
  status: 'ok' | 'failed' | 'skipped';
  /** One sentence for the report. Never holds a secret. */
  detail: string;
}

/** What {@link checkProviders} works with. */
export interface ProviderCheckInput {
  providers: ReadonlyArray<{ id: string; disabled: boolean }>;
  /** The adapter for an id, built with the keys in `env`. */
  adapter: (id: string) => ProviderAdapter;
  /** Env var each provider reads its key from (absent: takes no key). */
  keyEnv: Readonly<Record<string, string>>;
  /** The environment with configured credentials resolved into it. */
  env: NodeJS.ProcessEnv;
  /** Providers whose configured credential could not be resolved. */
  unresolved?: ReadonlySet<string>;
  transport: Transport;
  /** How long one provider may take to answer. */
  timeoutMs: number;
}

const TIMED_OUT = Symbol('timed out');

/** Ask every enabled provider, at the same time. Never throws. */
export async function checkProviders(
  input: ProviderCheckInput,
): Promise<ProviderCheck[]> {
  const one = async ({
    id,
    disabled,
  }: {
    id: string;
    disabled: boolean;
  }): Promise<ProviderCheck> => {
    if (disabled) {
      return { id, status: 'skipped', detail: 'disabled' };
    }
    if (input.unresolved?.has(id)) {
      return {
        id,
        status: 'failed',
        detail: 'its configured credential resolves to nothing',
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const adapter = input.adapter(id);
      const keyVar = input.keyEnv[id];
      if (keyVar && !input.env[keyVar] && !adapter.healthCheckIsLocal) {
        return {
          id,
          status: 'skipped',
          detail: `the gateway has no key of its own (${keyVar} unset); clients that bring their own credential are not checked`,
        };
      }
      const answer = await Promise.race([
        adapter.healthCheck(input.transport),
        new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMED_OUT), input.timeoutMs);
        }),
      ]);
      if (answer === TIMED_OUT) {
        return {
          id,
          status: 'failed',
          detail: `no answer within ${input.timeoutMs / 1000} s`,
        };
      }
      if (adapter.healthCheckIsLocal) {
        return answer
          ? { id, status: 'ok', detail: 'credentials are configured' }
          : {
              id,
              status: 'failed',
              detail: 'no usable credentials on this machine',
            };
      }
      return answer
        ? { id, status: 'ok', detail: 'answered' }
        : {
            id,
            status: 'failed',
            detail:
              'did not answer with success (a wrong key, a wrong address, or not reachable)',
          };
    } catch (err) {
      return { id, status: 'failed', detail: redactError(err) };
    } finally {
      clearTimeout(timer);
    }
  };
  return Promise.all(input.providers.map(one));
}
