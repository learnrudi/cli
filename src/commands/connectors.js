import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConnectorClient, API } from '../connectors/client.js';
import { deviceSession } from '../connectors/session.js';
import { login, openBrowser } from '../connectors/login.js';

function display(data, json) {
  if (json) console.log(JSON.stringify(data));
  else if (Array.isArray(data))
    console.table(
      data.map(({ id, enabled, ready, account, auth }) => ({
        connector: id,
        location: 'Admin',
        status: !ready ? 'Setup needed' : enabled ? 'Enabled' : 'Disabled',
        account: account || '—',
        auth,
      }))
    );
  else console.log(data);
}

export async function cmdConnectors(args, flags) {
  const [action = 'list', id, account] = args;
  if (
    Object.keys(flags).some((key) => key !== 'json') ||
    args.length > 3 ||
    !['login', 'logout', 'list', 'info', 'enable', 'disable', 'connect', 'disconnect', 'use'].includes(
      action
    ) ||
    (['login', 'logout', 'list'].includes(action) ? id !== undefined : !/^[a-z0-9-]+$/.test(id || '')) ||
    (account !== undefined && !/^[a-zA-Z0-9_-]{1,32}$/.test(account)) ||
    (action === 'use' && !account)
  ) {
    throw new Error('See rudi connectors --help. Never supply credentials as arguments.');
  }
  const home = process.env.RUDI_HOME || path.join(os.homedir(), '.rudi');
  const session = deviceSession(home);
  if (action === 'login' || action === 'logout') {
    if (action === 'login') await login(session);
    else session.logout();
    return display({ signedIn: action === 'login', restartRouter: true }, flags.json);
  }
  const access = session.token();
  const client = createConnectorClient(() => access);
  const catalog = await client.catalog();
  if (action === 'list') {
    display(catalog, flags.json);
    if (!flags.json) {
      try {
        const { stacks } = JSON.parse(fs.readFileSync(path.join(home, 'rudi.json'), 'utf8'));
        const local = Object.keys(stacks ?? {})
          .filter((id) => stacks[id]?.installed)
          .map((id) => id.replace(/^stack:/, ''))
          .sort();
        console.log('Local installations (device only)\n' + (local.join(', ') || 'None'));
      } catch {
        console.log('Check local installations with rudi list stacks.');
      }
    }
    return;
  }
  const entry = catalog.find((c) => c.id === id);
  if (!entry) throw new Error('Connector unavailable for this account.');
  if (action === 'info') return display(entry, flags.json);
  if (action === 'connect') {
    if (entry.auth === 'managed') throw new Error('This connector needs no setup. Use enable.');
    await openBrowser(
      API + '/app?setup=' + encodeURIComponent(id) + '&alias=' + encodeURIComponent(account || 'default')
    );
    return display(
      { action: 'Complete setup in your browser, then check rudi connectors list.' },
      flags.json
    );
  }
  const result = await client.change(action, id, account || entry.account || 'default', {
    revision: entry.revision,
  });
  if (action === 'enable' || action === 'disable') {
    const current = session.read();
    if (current?.access === access)
      session.save({ ...current, reserved: [...new Set([...current.reserved, ...entry.tools])] });
  }
  display(result, flags.json);
}
