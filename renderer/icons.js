// Small monochrome line symbols for the editor chrome.
const paths = {
  library:'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  develop:'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h5m4 0h9M11 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  import:'M4 14v4q0 2 2 2h12q2 0 2-2v-4M12 3v12m-5-5 5 5 5-5',
  export:'M5 10H4v9q0 2 2 2h12q2 0 2-2v-9h-1M12 15V2M7 7l5-5 5 5',
  folder:'M2 7q0-2 2-2h5l2 2h9q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20',
  help:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4.5 2.6Q12 12.4 12 14m0 3h.01',
  panels:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM8 4v16M16 4v16',
  loupe:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 17l6-6 5 5 3-3 4 4M16 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  film:'M3 6h18v12H3zM8 6v12m8 0V6',
  flag:'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
  unflagged:'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0M2 2l20 20',
  rejected:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 9l6 6m0-6-6 6',
  star:'m12 2 3 6.5 7 1-5 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5-5 7-1Z',
  clock:'M3 11a9 9 0 1 1 2.5 7M3 5v6h6m3-4v5l3 2',
  presets:'M14 9a6 6 0 1 1-12 0 6 6 0 1 1 12 0M22 9a6 6 0 1 1-12 0 6 6 0 1 1 12 0M18 16a6 6 0 1 1-12 0 6 6 0 1 1 12 0',
  hist:'M3 20V4m0 16h18M7 16V9m4 7V4m4 12v-5m4 5v-3',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M10 11h2v6m-2 0h4M12 7h.01',
  undo:'M9 5 3 11l6 6M4 11h10q6 0 6 6v2',
  redo:'M15 5l6 6-6 6m5-6H10q-6 0-6 6v2',
  crop:'M6 2v14q0 2 2 2h14M2 6h14q2 0 2 2v14',
  split:'M5 5h14q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM12 2v20M6 9v6m3-6v6',
  before:'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  wb:'m12 8 5 5M11 7l6 6m-3-3 6-6a2 2 0 0 0-3-3l-6 6M11 8l-8 8-1 5 5-1 8-8',
  sparkle:'M10 4Q11 12 19 13 11 14 10 22 9 14 1 13 9 12 10 4ZM19 2v6m-3-3h6',
  prev:'m14 5-7 7 7 7', next:'m10 5 7 7-7 7', plus:'M12 4v16M4 12h16',
  curve:'M3 3v18h18M3 18C16 18 8 5 21 5', detail:'m12 3 10 17H2ZM12 3v17',
  effects:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 3v18m3-17v16m3-14v12',
  filter:'M3 6h18M6 12h12m-9 6h6',
};
export function icon(name, size = 17) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24',width:size,height:size,fill:'none',stroke:'currentColor','stroke-width':1.7,'stroke-linejoin':'round','stroke-linecap':'round','aria-hidden':true})) svg.setAttribute(k,v);
  path.setAttribute('d', paths[name]); svg.append(path); return svg;
}
