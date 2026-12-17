import type { AddressInfo } from 'node:net';
import { createApp, type AppDeps } from '../src/server.ts';

export async function startApp(deps: AppDeps) {
  const app = createApp(deps);
  await new Promise<void>(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  async function call(method: string, path: string, o: { key?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...o.headers };
    if (o.key) headers['X-Api-Key'] = o.key;
    let body: string | undefined;
    if (o.raw !== undefined) body = o.raw;
    else if (o.body !== undefined) { body = JSON.stringify(o.body); headers['Content-Type'] ??= 'application/json'; }
    const r = await fetch(base + path, { method, headers, body });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  }
  return { app, base, call, close: () => new Promise<void>(r => app.server.close(() => r())) };
}
