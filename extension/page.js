// Use the top-level movie page only. Never forward player sources or iframe URLs.
export function shareable(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/\.$/, '');
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
        !/^[a-z0-9.-]+\.[a-z][a-z0-9-]+$/i.test(host) ||
        /\.(localhost|lan|internal|home|local|arpa)$/i.test(host) ||
        u.href.length > 3072) return '';
    const sensitive = /(?:^|[_-])(token|key|auth|password|pass|sig|signature|session|secret|code|jwt|access|credential)(?:$|[_-])/i;
    for (const key of u.searchParams.keys()) if (sensitive.test(key)) return '';
    if (/(token|password|session|signature|secret|auth|jwt|code)=/i.test(u.hash)) return '';
    return u.href;
  } catch {
    return '';
  }
}
