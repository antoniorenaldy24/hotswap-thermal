import { invoke } from '@forge/bridge';

window.addEventListener('DOMContentLoaded', async () => {
  const out = document.getElementById('portal-out');
  if (!out) return;
  out.textContent = 'Checking S0-G07 portal request access via portal-resolver.getCutSheet...';
  try {
    const res = await invoke<Record<string, unknown>>('getCutSheet');
    out.textContent = JSON.stringify({ s0G07PortalOk: true, response: res }, null, 2);
  } catch (err) {
    out.textContent = JSON.stringify(
      { s0G07PortalOk: false, error: err instanceof Error ? err.message : String(err) },
      null,
      2,
    );
  }
});
