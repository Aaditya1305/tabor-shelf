// Invented reports for contract, renderer and local screenshot checks. No live data or external image fetches.
import type { WorkerPage } from '../../src/generated/types.ts';
const frame = { provider: 'codex' as const, ticket: 'APP-291' };
export const typedFixtures: WorkerPage[] = [
  { ...frame, type: 'research', title: 'Where the sample reading flow slows down', answer: 'A clear answer at the top helps readers find the decision. Keep the supporting evidence below it.', body: {
    findings: [
      { claim: 'The answer is easier to find when it comes first.', evidence: 'In a synthetic walkthrough, all six readers found the decision before opening a source.', source: 0 },
      { claim: 'The narrow screen needs the same order.', evidence: 'The phone layout keeps the answer, evidence and uncertainty in a single reading path.' },
    ], unknowns: 'This sample does not measure real reader behavior or the quality of future reports.', sources: [{ title: 'Synthetic reading notes', url: 'https://example.com/reading-notes' }],
  } },
  { ...frame, type: 'concept', title: 'A reading path with a clear next step', answer: 'Show the current step and keep the next action close to the answer.', body: {
    figure: { image: 'https://images.example.com/synthetic-concept.png', caption: 'Synthetic concept: the answer stays beside its next step.' },
    steps: [{ state: 'done', text: 'Place the answer before the supporting details.' }, { state: 'done', text: 'Keep the current step visible.' }, { state: 'todo', text: 'Try the next step with another reader.' }],
    setAside: [{ what: 'A separate summary screen.', why: 'It makes readers change screens before they can act.' }], open: ['Does the action stay easy to find on a longer report?'],
  } },
  { ...frame, type: 'comparison', title: 'Two ways to show the same decision', answer: 'Answer first gives readers a shorter path to the decision.', body: {
    verdict: { winner: 'Answer first' }, options: [
      { name: 'Full narrative', provider: 'gemini', rows: { 'Decision found': '4 of 6', 'Phone scroll': '5 screens', 'Sources': 'Available below' } },
      { name: 'Answer first', provider: 'codex', rows: { 'Decision found': '6 of 6', 'Phone scroll': '2 screens', 'Sources': 'Available beside' } },
    ], decides: 'Use the shorter reading path when the report supports one decision. These counts are synthetic fixtures, not measured product results.',
  } },
  { ...frame, type: 'prototype', title: 'Try the next step in place', answer: 'Read the answer, then advance through the sample steps without losing your place.', body: {
    tryThis: ['Press Next to advance to the second step.', 'Switch between Phone and Desk to compare the reading width.'], answers: 'Can one visible step keep a short reading task understandable?',
    bundle: '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;background:var(--kit-surface-canvas);color:var(--kit-text-primary);font:16px/1.6 monospace}h1{font-size:26px}button{padding:12px 20px;background:var(--kit-action-primary);color:var(--kit-text-on-action);border:0;font:inherit}</style></head><body><p>Sample reading flow</p><h1 id="step">Step 1: read the answer</h1><p>The next action stays in this frame.</p><button onclick="document.getElementById(\'step\').textContent=\'Step 2: review the evidence\'">Next</button></body></html>',
  } },
];
