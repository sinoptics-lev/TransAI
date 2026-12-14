import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import { ProjectEfficiency } from '../src/sections/ProjectEfficiency';
import { TooltipProvider } from '../src/components/TooltipContext';
import { computeEfficiencyData } from '../src/hooks/useDashboardData';
import type { Project } from '../src/types/project';

const base: Project = {
  id: 11, link: '/issues/41', name: 'Одинаковое название', topic: '', department: 'Ведомство А',
  startDate: '', endDate: '', effects: '', effectType: '', effectAmount: 0, laborRelease: 5,
  reductionPlan: 0, mingos: 'Нет', costFOT: 0, costDirect: 0, costInfra: 0, costTotal: 1000,
  economicEffect: 131, delta: 130, dbStatus: 'В работе',
};
const initial: Project[] = [base, { ...base, id: 22, link: '/issues/42', department: 'Ведомство Б', laborRelease: 9, costTotal: 3000, economicEffect: 0, delta: -40, dbStatus: 'Реализовано' }];

function Fixture() {
  const [projects, setProjects] = useState(initial);
  return <TooltipProvider>
    <button onClick={() => setProjects(previous => previous.slice().reverse().map(p => ({ ...p })))}>Пересчитать</button>
    <ProjectEfficiency efficiencyData={computeEfficiencyData(projects)} allProjects={projects} verdictFilter="all" onVerdictFilter={() => {}} />
  </TooltipProvider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
