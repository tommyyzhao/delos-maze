// Pages maps functions/api/runs.js to /api/runs only; this catch-all serves /api/runs/<name>/replay (the fastest run under that name).
export { onRequestGet, onRequestPost } from '../runs.js';
