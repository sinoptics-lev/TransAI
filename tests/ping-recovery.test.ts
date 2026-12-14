import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchProjects, isApiAvailable, uploadProjects } from '../src/lib/api';

test('a transient ping failure does not prevent readback after a successful upload', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  let pings = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(`${init?.method} ${url}`);
    if (url.includes('ping.php')) {
      if (++pings === 1) throw new Error('offline');
      return new Response(JSON.stringify({ ok: true }));
    }
    if (url.includes('capabilities=1')) return new Response(JSON.stringify({ ok: true, capabilities: { snapshotImport: 'safe-v1' } }));
    if (init?.method === 'POST') return new Response(JSON.stringify({ ok: true, message: 'saved' }));
    if (url.includes('projects.php')) return new Response(JSON.stringify({ ok: true, projects: [], count: 0, aiData: {} }));
    throw new Error(`unexpected request: ${url}`);
  };
  try {
    assert.equal(await isApiAvailable(), false);
    assert.equal((await uploadProjects([{ link: '/issues/42' }], {})).ok, true);
    assert.equal((await fetchProjects()).ok, true);
    assert.ok(calls.includes('GET ./api/projects.php'));
  } finally { globalThis.fetch = original; }
});
