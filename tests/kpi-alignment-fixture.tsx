import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import { KPICards } from '../src/sections/KPICards';
import { computeDashboardData } from '../src/hooks/useDashboardData';
import type { Project } from '../src/types/project';

const project: Project = {
  id: 1, link: '', name: 'Проект', topic: '', department: '', startDate: '', endDate: '', effects: '',
  effectType: 'Экономия', effectAmount: 7.5, laborRelease: 0, laborClaimed: 20.25, reductionPlan: 12.3,
  mingos: '', costFOT: 0, costDirect: 0, costInfra: 0, costTotal: 0, economicEffect: 0, delta: 0,
};
const projects: Project[] = [project, { ...project, id: 2, effectType: 'Доход', effectAmount: 2 }];

function Fixture() {
  const [filtered, setFiltered] = useState(false);
  return <main style={{ padding: '24px' }}>
    <button id="filter" onClick={() => setFiltered(!filtered)}>Фильтр</button>
    <KPICards data={computeDashboardData(filtered ? projects.slice(0, 1) : projects)} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
