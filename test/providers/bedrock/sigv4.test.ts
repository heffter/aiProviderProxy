/**
 * SigV4 signer (Task 107), checked against the worked example in the AWS
 * documentation ("Signature Version 4 signing process", IAM ListUsers,
 * 2015-08-30) and the signing key example of the same guide.
 */

import { describe, it, expect } from 'vitest';
import {
  awsUriEncode,
  signingKey,
  signSigV4,
} from '../../../src/providers/bedrock/sigv4.js';

// AWS's documentation credentials; not a real key.
const DOC_KEY = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
};
const DOC_TIME = Date.UTC(2015, 7, 30, 12, 36, 0);

describe('signingKey', () => {
  it('derives the key of the AWS example', () => {
    expect(
      signingKey(
        DOC_KEY.secretAccessKey,
        '20150830',
        'us-east-1',
        'iam',
      ).toString('hex'),
    ).toBe('c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9');
  });
});

describe('signSigV4', () => {
  it('produces the signature of the AWS example request', () => {
    const headers = signSigV4(
      {
        method: 'GET',
        url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
      },
      DOC_KEY,
      { region: 'us-east-1', service: 'iam', now: DOC_TIME },
    );
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 ' +
        'Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date, ' +
        'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
    expect(headers['x-amz-date']).toBe('20150830T123600Z');
    // The hash of an empty body.
    expect(headers['x-amz-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(headers.host).toBeUndefined();
  });

  it('signs the session token of temporary credentials', () => {
    const headers = signSigV4(
      { method: 'POST', url: 'https://example.amazonaws.com/x', headers: {} },
      { ...DOC_KEY, sessionToken: 'TOKEN' },
      { region: 'eu-west-1', service: 'bedrock', now: DOC_TIME },
    );
    expect(headers['x-amz-security-token']).toBe('TOKEN');
    expect(headers.authorization).toContain(
      'SignedHeaders=host;x-amz-date;x-amz-security-token',
    );
    expect(headers.authorization).toContain(
      'Credential=AKIDEXAMPLE/20150830/eu-west-1/bedrock/aws4_request',
    );
  });

  it('changes the signature when the body changes', () => {
    const sign = (body: string) =>
      signSigV4(
        {
          method: 'POST',
          url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/m/invoke',
          headers: { 'content-type': 'application/json' },
          body,
        },
        DOC_KEY,
        { region: 'us-east-1', service: 'bedrock', now: DOC_TIME },
      ).authorization;
    expect(sign('{"a":1}')).not.toBe(sign('{"a":2}'));
    expect(sign('{"a":1}')).toBe(sign('{"a":1}'));
  });

  it('signs the path encoded twice, as every service but S3 requires', () => {
    // A model id with ":" is sent as %3A; the canonical path has %253A.
    const url =
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/' +
      'us.anthropic.claude-x-v1%3A0/invoke';
    const options = { region: 'us-east-1', service: 'bedrock', now: DOC_TIME };
    const request = { method: 'POST', url, headers: {}, body: '{}' };
    const twice = signSigV4(request, DOC_KEY, options).authorization;
    const once = signSigV4(request, DOC_KEY, {
      ...options,
      doubleEncodePath: false,
    }).authorization;
    expect(twice).not.toBe(once);
  });

  it('drops a stale authorization header instead of signing it', () => {
    const headers = signSigV4(
      {
        method: 'POST',
        url: 'https://example.amazonaws.com/',
        headers: { Authorization: 'Bearer client-key', Host: 'evil.example' },
      },
      DOC_KEY,
      { region: 'us-east-1', service: 'bedrock', now: DOC_TIME },
    );
    expect(headers.authorization.startsWith('AWS4-HMAC-SHA256 ')).toBe(true);
    const all = Object.entries(headers).flat().join(' ');
    expect(all).not.toContain('client-key');
    expect(all).not.toContain('evil.example');
    expect(headers.authorization).toContain('SignedHeaders=host;x-amz-date,');
  });

  it('sorts query parameters and collapses header whitespace', () => {
    const a = signSigV4(
      {
        method: 'GET',
        url: 'https://example.amazonaws.com/?b=2&a=1',
        headers: { 'x-custom': 'a   b' },
      },
      DOC_KEY,
      { region: 'us-east-1', service: 'bedrock', now: DOC_TIME },
    ).authorization;
    const b = signSigV4(
      {
        method: 'GET',
        url: 'https://example.amazonaws.com/?a=1&b=2',
        headers: { 'x-custom': 'a b' },
      },
      DOC_KEY,
      { region: 'us-east-1', service: 'bedrock', now: DOC_TIME },
    ).authorization;
    expect(a).toBe(b);
  });
});

describe('awsUriEncode', () => {
  it('encodes everything outside the unreserved set', () => {
    expect(awsUriEncode("a b:c/d*e'f(g)h!i~j-k_l.m")).toBe(
      'a%20b%3Ac%2Fd%2Ae%27f%28g%29h%21i~j-k_l.m',
    );
  });
});
