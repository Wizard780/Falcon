// Each check has its own browser. Serve this job's build on a free port and wait for all four results.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { preview } from 'vite';

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
try {
  const env = { ...process.env, FALCON_URL: server.resolvedUrls.local[0] };
  const checks = [['mouse', 'falcon'], ['paste-word'], ['ime-link'], ['probe', 'falcon']];
  await Promise.all(checks.map(async ([name, ...args]) => {
    const child = spawn(process.execPath, [`scripts/${name}.mjs`, ...args], { env, stdio: 'inherit' });
    const [code, signal] = await once(child, 'exit');
    if (code !== 0) {
      console.error(`${name} failed (${signal || code})`);
      process.exitCode = 1;
    }
  }));
} finally {
  await server.close();
}
