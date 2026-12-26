import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';

export async function localServer() {
  const path = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  const python = existsSync(path) ? path : 'python';
  const child = spawn(python, ['server/playsync.py'], {
    env: {...process.env, PORT: '0'}, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true
  });
  const data = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
  const port = data[0]?.toString().match(/listening on (\d+)/)?.[1];
  if (!port) throw Error('Could not start local server');
  return {url: 'ws://127.0.0.1:' + port + '/playsync/ws', stop: () => child.kill()};
}
