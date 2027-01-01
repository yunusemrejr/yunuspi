import { spawn } from 'node:child_process';

/** One bounded stdio exchange. The server owns workspace confinement. */
export function callReadyUse(launcher: string, cwd: string, args: unknown, signal?: AbortSignal): Promise<any> {
  if (signal?.aborted) return Promise.reject(Error('yunreadyuse: cancelled'));
  if (Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024) return Promise.reject(Error('yunreadyuse: request too large'));
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, ['mcp'], { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' } });
    let buffer = '', done = false, step = 0;
    const finish = (error?: Error, result?: unknown) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      // The MCP server can spawn a bounded script worker; stop its group on all exits.
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
      if (error) reject(error); else resolve(result);
    };
    const abort = () => finish(Error('yunreadyuse: cancelled'));
    const timer = setTimeout(() => finish(Error('yunreadyuse: timed out')), 15000);
    signal?.addEventListener('abort', abort, { once: true });
    child.stderr.resume();
    child.stdin.on('error', () => finish(Error('yunreadyuse: connection failed')));
    child.on('error', () => finish(Error('yunreadyuse: launch failed')));
    child.on('exit', () => finish(Error('yunreadyuse: server stopped')));
    const send = (id: number, method: string, params: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) return finish(Error('yunreadyuse: response too large'));
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let msg: any;
        try { msg = JSON.parse(line); } catch { return finish(Error('yunreadyuse: invalid response')); }
        if (msg.id !== step + 1) continue;
        if (msg.error) return finish(Error('yunreadyuse: protocol error'));
        if (step === 0) {
          if (msg.result?.serverInfo?.name !== 'yunreadyuse') return finish(Error('yunreadyuse: unexpected server'));
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          step++; send(2, 'tools/list', {});
        } else if (step === 1) {
          if (!Array.isArray(msg.result?.tools) || msg.result.tools.length !== 1 || msg.result.tools[0]?.name !== 'yunreadyuse') return finish(Error('yunreadyuse: unexpected tool catalog'));
          step++; send(3, 'tools/call', { name: 'yunreadyuse', arguments: args });
        } else {
          if (!Array.isArray(msg.result?.content)) return finish(Error('yunreadyuse: invalid tool response'));
          return finish(undefined, msg.result);
        }
      }
    });
    send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'yunuspi', version: '1' } });
    if (signal?.aborted) abort();
  });
}
