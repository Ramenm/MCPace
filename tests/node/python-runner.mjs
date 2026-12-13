import { spawnSync } from 'node:child_process';

export function runPython(args, options = {}) {
  const candidates = process.platform === 'win32'
    ? [['python'], ['py', '-3'], ['python3']]
    : [['python3'], ['python'], ['py', '-3']];
  const childOptions = {
    ...options,
    env: {
      ...process.env,
      ...(options.env || {}),
      PYTHONDONTWRITEBYTECODE: '1',
    },
  };

  for (const [command, ...prefixArgs] of candidates) {
    const probe = spawnSync(command, [...prefixArgs, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
      ...childOptions,
    });
    if (probe.error || probe.status !== 0) continue;
    return spawnSync(command, [...prefixArgs, ...args], childOptions);
  }
  throw new Error('no usable Python interpreter found');
}
