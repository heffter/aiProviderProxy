/**
 * Certificates for the Claude Code proxy (Task 82, D-022).
 *
 * The proxy opens Claude Code's HTTPS connections to `api.anthropic.com`, so
 * it needs a certificate for that host signed by an authority Claude Code
 * trusts. This module makes both with Node's own crypto and a small DER
 * encoder, so aipp takes on no certificate library.
 *
 * The authority carries a critical X.509 name constraint that permits only
 * the hosts it is created for. A TLS client that checks name constraints
 * (OpenSSL, BoringSSL, Node) rejects any certificate it signs for another
 * name, so a stolen key cannot impersonate other sites. Keys are ECDSA
 * P-256, signatures ECDSA with SHA-256.
 */

import { isIP } from 'node:net';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';

// ------------------------------------------------------------ DER encoding

function derLength(n: number): Buffer {
  if (n < 0x80) {
    return Buffer.from([n]);
  }
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) {
    bytes.unshift(v & 0xff);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One DER element: tag, length, content. */
function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const set = (...c: Buffer[]) => tlv(0x31, ...c);
const octets = (b: Buffer) => tlv(0x04, b);
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
/** `[n]` explicit, constructed. */
const explicit = (n: number, ...c: Buffer[]) => tlv(0xa0 | n, ...c);

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = p >> 7; v > 0; v >>= 7) {
      chunk.unshift((v & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** A non-negative INTEGER from big-endian bytes. */
function integer(bytes: Buffer): Buffer {
  let b = bytes;
  while (b.length > 1 && b[0] === 0 && b[1] < 0x80) {
    b = b.subarray(1);
  }
  return tlv(0x02, b[0] >= 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}

/** BIT STRING with no unused bits. */
const bits = (b: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));

/** UTCTime, valid for years 1950-2049 (RFC 5280 4.1.2.5). */
function utcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s =
    p(d.getUTCFullYear() % 100) +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) +
    'Z';
  return tlv(0x17, Buffer.from(s, 'ascii'));
}

/** KeyUsage bits as a DER BIT STRING (bit 0 is the high bit). */
function keyUsage(bitNumbers: number[]): Buffer {
  let value = 0;
  for (const n of bitNumbers) {
    value |= 0x80 >> n;
  }
  // Trailing zero bits are dropped per DER (X.690 11.2.2).
  let unused = 0;
  while (unused < 7 && ((value >> unused) & 1) === 0) {
    unused += 1;
  }
  return tlv(0x03, Buffer.from([unused, value]));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
}

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  nameConstraints: '2.5.29.30',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1',
} as const;

const KU = { digitalSignature: 0, keyCertSign: 5, cRLSign: 6 } as const;

/** A dNSName GeneralName, `[2]` implicit IA5String. */
const dnsName = (host: string) => tlv(0x82, Buffer.from(host, 'ascii'));
/** GeneralName iPAddress [7] for one IPv4 literal (tests of the constraint). */
const ipAddressName = (ip: string) =>
  tlv(0x87, Buffer.from(ip.split('.').map((part) => Number(part))));
/** GeneralName iPAddress [7] covering every address: address 0, mask 0. */
const ipRange = (bytes: 4 | 16) => tlv(0x87, Buffer.alloc(bytes * 2));

function name(cn: string): Buffer {
  return seq(set(seq(oid(OID.commonName), utf8(cn))));
}

function spki(key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' });
}

/** SHA-1 of the public key bits, the usual key identifier (RFC 5280 4.2.1.2). */
function keyId(key: KeyObject): Buffer {
  // The SPKI's last element is the BIT STRING of the key; for P-256 it is the
  // final 65 bytes (uncompressed point).
  const der = spki(key);
  return createHash('sha1')
    .update(der.subarray(der.length - 65))
    .digest();
}

function toPem(der: Buffer, label: string): string {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN ${label}-----\n${b64.trimEnd()}\n-----END ${label}-----\n`;
}

interface CertSpec {
  subject: string;
  issuer: string;
  subjectKey: KeyObject;
  signingKey: KeyObject;
  notBefore: Date;
  notAfter: Date;
  extensions: Buffer[];
}

function buildCert(spec: CertSpec): Buffer {
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  // A random positive 128-bit serial (RFC 5280 4.1.2.2 allows up to 20 bytes).
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name(spec.issuer),
    seq(utcTime(spec.notBefore), utcTime(spec.notAfter)),
    name(spec.subject),
    spki(spec.subjectKey),
    explicit(3, seq(...spec.extensions)),
  );
  const signature = sign('sha256', tbs, spec.signingKey);
  return seq(tbs, algorithm, bits(signature));
}

// ------------------------------------------------------------ public API

/** A certificate and its private key, both PEM. */
export interface IssuedCert {
  certPem: string;
  keyPem: string;
}

const DAY = 86_400_000;

/**
 * Create the proxy's certificate authority, limited to `hosts`.
 *
 * @param hosts DNS names the authority may sign for (exact names).
 * @param days Validity; the authority is replaced by `aipp proxy init --rotate`.
 */
export function createAuthority(
  hosts: readonly string[],
  days = 3650,
  now = new Date(),
): IssuedCert {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const id = keyId(publicKey);
  const der = buildCert({
    subject: `aipp local proxy CA (${hosts.join(', ')} only)`,
    issuer: `aipp local proxy CA (${hosts.join(', ')} only)`,
    subjectKey: publicKey,
    signingKey: privateKey,
    notBefore: new Date(now.getTime() - DAY),
    notAfter: new Date(now.getTime() + days * DAY),
    extensions: [
      // CA, and it may not sign further authorities (pathLen 0).
      extension(
        OID.basicConstraints,
        true,
        seq(bool(true), integer(Buffer.from([0]))),
      ),
      extension(OID.keyUsage, true, keyUsage([KU.keyCertSign, KU.cRLSign])),
      // permittedSubtrees [0] { GeneralSubtree { dNSName } ... }
      // excludedSubtrees [1] { every IPv4 and IPv6 address }: a name type
      // with no constraint is unconstrained (RFC 5280 4.2.1.10), so without
      // this a stolen key could sign a certificate for an IP address.
      extension(
        OID.nameConstraints,
        true,
        seq(
          tlv(0xa0, ...hosts.map((h) => seq(dnsName(h)))),
          tlv(0xa1, seq(ipRange(4)), seq(ipRange(16))),
        ),
      ),
      extension(OID.subjectKeyId, false, octets(id)),
    ],
  });
  return {
    certPem: toPem(der, 'CERTIFICATE'),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

/**
 * Issue a server certificate for `host`, signed by the authority.
 *
 * @param days Validity; short, because the proxy issues a fresh one at start.
 */
export function issueServerCert(
  authority: IssuedCert,
  host: string,
  days = 30,
  now = new Date(),
): IssuedCert {
  const caCert = new X509Certificate(authority.certPem);
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const der = buildCert({
    subject: host,
    issuer: caCert.subject.replace(/^CN=/, ''),
    subjectKey: publicKey,
    signingKey: createPrivateKey(authority.keyPem),
    notBefore: new Date(now.getTime() - DAY),
    notAfter: new Date(now.getTime() + days * DAY),
    extensions: [
      extension(OID.basicConstraints, true, seq()),
      extension(OID.keyUsage, true, keyUsage([KU.digitalSignature])),
      extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
      extension(
        OID.subjectAltName,
        false,
        seq(isIP(host) ? ipAddressName(host) : dnsName(host)),
      ),
      // keyIdentifier [0] implicit OCTET STRING
      extension(
        OID.authorityKeyId,
        false,
        seq(tlv(0x80, keyId(caCert.publicKey))),
      ),
    ],
  });
  return {
    certPem: toPem(der, 'CERTIFICATE'),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}
