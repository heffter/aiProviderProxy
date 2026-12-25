/**
 * Whether the aipp proxy that listens on a port is the one a settings file is
 * about to name (Task 147). An open port says little: after a rotation the old
 * proxy still runs, and refuses the new token.
 */

import { request } from 'node:http';
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { proxyAuthorization } from './server.js';
import { INTERCEPT_HOSTS } from './state.js';

const PROBE_TIMEOUT_MS = 3000;

/** What {@link probeProxy} checks against. */
export interface ProxyProbe {
  host: string;
  port: number;
  token: string;
  /** The authority's certificate, PEM. */
  caPem: string;
}

/**
 * Sign in with the token and check the certificate the proxy shows for an
 * intercepted host. The proxy answers for those itself, and no request is sent,
 * so nothing leaves the machine. The caller makes sure that `host` is this
 * machine: the token goes there.
 */
export function probeProxy(probe: ProxyProbe): Promise<boolean> {
  const [target] = INTERCEPT_HOSTS;
  return new Promise((resolve) => {
    const req = request({
      host: probe.host,
      port: probe.port,
      method: 'CONNECT',
      path: `${target}:443`,
      headers: { 'proxy-authorization': proxyAuthorization(probe.token) },
      agent: false,
    });
    let tunnel: Socket | undefined;
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      tunnel?.destroy();
      req.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS);
    req.once('error', () => done(false));
    // Any answer but the opening of a tunnel, such as 407.
    req.once('response', () => done(false));
    req.once('connect', (res, socket) => {
      tunnel = socket as Socket;
      socket.once('error', () => done(false));
      if (res.statusCode !== 200) {
        done(false);
        return;
      }
      const secure = tlsConnect({
        socket,
        servername: target,
        ca: probe.caPem,
      });
      const finish = (ok: boolean): void => {
        secure.destroy();
        done(ok);
      };
      secure.once('secureConnect', () => finish(secure.authorized));
      secure.once('error', () => finish(false));
      secure.once('close', () => finish(false));
    });
    req.end();
  });
}
