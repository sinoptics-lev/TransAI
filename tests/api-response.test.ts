import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchProjects } from '../src/lib/api';

test('malformed successful responses fail rather than hide the snapshot', async () => {
  const original = globalThis.fetch;
  let payload: unknown = {};
  globalThis.fetch = async url => new Response(JSON.stringify(String(url).includes('ping.php') ? { ok: true } : payload), { status: 200 });
  try {
    for (payload of [{ ok: true }, { ok: true, projects: {} }, { ok: true, projects: [null], count: 1 }, { ok: true, projects: [], count: 2 }, { ok: true, projects: [{ id: 1 }], count: 1 }]) {
      const result = await fetchProjects();
      assert.equal(result.ok, false, JSON.stringify(payload));
    }
    const project = { id: 1, rmId: 42, link: '/issues/42', name: 'Проект', topic: '', department: '', startDate: '', endDate: '', effects: '', effectType: '', mingos: 'Нет', nonMaterialEffect: '', rmStatus: '', dbStatus: '', dbLeader: '', dbResponsible: '', reductionDate: '', createdDate: '', updatedDate: '', aiVerdict: '', aiReasoning: '', effectAmount: '0.00', laborRelease: '0.00', reductionPlan: '0.00', costFOT: '0.00', costDirect: '0.00', costInfra: '0.00', costTotal: '0.00', economicEffect: '0.00', delta: '0.00', laborClaimed: '0.00', reductionActual: '0.00', releaseOther: '0.00' };
    for (payload of [{ ok: true, projects: [project, project], count: 2 }, { ok: true, projects: [project], count: 1, aiData: { '42': 'invalid' } }]) {
      assert.equal((await fetchProjects()).ok, false, JSON.stringify(payload));
    }
    payload = { ok: true, projects: [project], count: 1, aiData: { '42': { 'Анализ': 'текст' } } };
    assert.equal((await fetchProjects()).ok, true);
    payload = { ok: true, projects: [], count: 0, aiData: [] };
    assert.equal((await fetchProjects()).ok, true);
  } finally { globalThis.fetch = original; }
});
