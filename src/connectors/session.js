import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Store only the short-lived RUDI login and names reserved for remote routing.
// Even when offline, an Admin tool must never run with local credentials.
export function deviceSession(home) {
  const dir = path.join(home, 'state', 'connectors');
  const file = path.join(dir, 'session.json');
  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.mode & 0o077 ||
        stat.uid !== process.getuid?.() ||
        stat.size > 262144 ||
        fs.realpathSync(file) !== file
      )
        throw new Error();
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        !Array.isArray(data.reserved) ||
        typeof data.access !== 'string' ||
        !Number.isSafeInteger(data.expires)
      )
        throw new Error();
      return data;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error('Invalid private connector session. Sign in again.');
    }
  }
  function save(data) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(dir) !== dir || fs.statSync(dir).mode & 0o077)
      throw new Error('Connector directory must be private.');
    const tmp = path.join(dir, randomUUID());
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  }
  return {
    read,
    save,
    logout: () => fs.rmSync(file, { force: true }),
    token() {
      const data = read();
      if (!data || data.expires <= Date.now())
        throw new Error('Use rudi connectors login to renew your session.');
      return data.access;
    },
  };
}
