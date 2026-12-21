import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { API, RESOURCE, createConnectorClient } from './client.js';

const callback = 'http://127.0.0.1:53683/callback';
export async function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    await promisify(execFile)(command, [url], { timeout: 10000 });
  } catch {
    throw new Error('Could not open your browser. Use a desktop session.');
  }
}

async function profile() {
  const response = await fetch(API + '/profile', { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('RUDI connector login is unavailable.');
  const data = await response.json();
  if (
    !/^https:\/\/[a-z0-9.-]+\/?$/.test(data.issuer) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(data.cliClientId) ||
    !/^org_[A-Za-z0-9]+$/.test(data.organization)
  ) {
    throw new Error('Invalid RUDI sign-in profile.');
  }
  const discovery = await fetch(new URL('/.well-known/openid-configuration', data.issuer), {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  const metadata = await discovery.json();
  if (
    !discovery.ok ||
    new URL(metadata.issuer).href !== new URL(data.issuer).href ||
    !metadata.code_challenge_methods_supported?.includes('S256')
  )
    throw new Error('RUDI sign-in requires PKCE.');
  return data;
}

function receiveCode(state, url) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const query = new URL(req.url, callback);
      if (
        req.method !== 'GET' ||
        req.headers.host !== '127.0.0.1:53683' ||
        query.pathname !== '/callback' ||
        query.searchParams.get('state') !== state
      ) {
        res.writeHead(400).end();
        return;
      }
      const code = query.searchParams.get('code');
      res.writeHead(200, {
        'content-type': 'text/plain',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end('Return to the RUDI CLI to check sign-in.');
      finish(code);
    });
    function finish(code) {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      if (code) resolve(code);
      else reject(new Error('Sign-in cancelled, unavailable or expired.'));
    }
    const timer = setTimeout(() => finish(null), 180000);
    server.on('error', () => finish(null));
    server.listen(53683, '127.0.0.1', () => openBrowser(url).catch(() => finish(null)));
  });
}

export async function login(session) {
  const { issuer, cliClientId, organization } = await profile();
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const url = new URL('/authorize', issuer);
  const common = { client_id: cliClientId, resource: RESOURCE, redirect_uri: callback };
  url.search = new URLSearchParams({
    ...common,
    response_type: 'code',
    organization,
    audience: RESOURCE,
    scope: 'mcp:tools connectors:run connectors:manage',
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const code = await receiveCode(state, url.href);
  const response = await fetch(new URL('/oauth/token', issuer), {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({
      ...common,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('RUDI sign-in failed.');
  const { access_token: access, expires_in: seconds } = await response.json();
  if (typeof access !== 'string' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600)
    throw new Error('Invalid RUDI session.');
  const catalog = await createConnectorClient(() => access).catalog();
  session.save({
    access,
    expires: Date.now() + seconds * 1000,
    reserved: catalog.filter((c) => c.enabled || c.revision > 0).flatMap((c) => c.tools),
  });
}
