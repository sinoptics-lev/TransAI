import React from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import { ProjectsTable } from '../src/sections/ProjectsTable';
import { ProjectEfficiency } from '../src/sections/ProjectEfficiency';
import { TooltipProvider } from '../src/components/TooltipContext';
import { computeEfficiencyData, loadDashboardSnapshot } from '../src/hooks/useDashboardData';
import { fetchProjects } from '../src/lib/api';

const params = new URLSearchParams(location.search);
const longStatus = 'ДлинныйСтатусБезПробелов'.repeat(20);
const dbStatus = params.get('status') === 'missing' ? undefined : params.get('status') === 'blank' ? '  \t  ' : params.get('status') === 'empty' ? '' : params.get('status') === 'padded' ? '  В работе  ' : params.get('status') === 'long' ? longStatus : params.get('entry') === 'loss' ? 'Реализовано' : 'В работе';
const base = { id: 1, rmId: 42, link: '/issues/42', name: 'Тестовый проект', topic: '', department: 'Тестовое ведомство', startDate: '', endDate: '', effects: '', effectType: '', effectAmount: 0, laborRelease: 0, reductionPlan: 0, mingos: 'Нет', costFOT: 0, costDirect: 0, costInfra: 0, costTotal: 0, economicEffect: 0, delta: params.get('entry') === 'loss' ? -10 : 10, nonMaterialEffect: '', rmStatus: 'RM_SENTINEL', dbStatus: dbStatus ?? '', dbLeader: '', dbResponsible: '', laborClaimed: 0, reductionActual: 0, releaseOther: 0, reductionDate: '', aiVerdict: '', aiReasoning: '', createdAt: '', createdDate: '', updatedDate: '' };

async function main() {
  let project = { ...base, dbStatus };
  if (params.get('reload') === '1') {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('ping.php')) return new Response(JSON.stringify({ ok: true }));
      if (url.includes('projects.php')) return new Response(JSON.stringify({ ok: true, projects: [base], count: 1, aiData: {} }));
      return originalFetch(input, init);
    };
    const loaded = await loadDashboardSnapshot(fetchProjects, null, async () => { throw new Error('unexpected fallback'); });
    if (loaded.source !== 'server') throw new Error('snapshot did not load from server');
    project = { ...base, ...loaded.projects[0] };
    window.fetch = originalFetch;
  }
  const projects = [project];
  createRoot(document.getElementById('root')!).render(<TooltipProvider>
    {params.get('entry') === 'table' ? <ProjectsTable projects={projects} /> : <ProjectEfficiency efficiencyData={computeEfficiencyData(projects)} allProjects={projects} verdictFilter="all" onVerdictFilter={() => {}} />}
  </TooltipProvider>);
  document.body.dataset.fixtureReady = crypto.randomUUID();
}
main().catch(error => { document.body.dataset.error = String(error); });
