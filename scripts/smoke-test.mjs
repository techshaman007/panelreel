// Smoke test: boots the API surface checks against a running server.
// Usage: npm run dev (in one terminal), then npm run smoke
const base = process.env.PANELREEL_URL || 'http://localhost:3000';
const health = await fetch(`${base}/api/health`).then(r => r.json());
if (!health.ok) throw new Error('health check failed');
const missing = await fetch(`${base}/api/nonexistent`);
const body = await missing.json();
if (missing.status !== 404 || !body.error) throw new Error('JSON 404 contract failed');
console.log('smoke OK', health);
