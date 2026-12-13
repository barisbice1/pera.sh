const LABELS = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;

/**
 * payDomains matching (D1.8e). `host` is the lower-case punycode host of the URL; entries are
 * normalised by DomainSchema. An entry matches the identical host; `*.example.com` matches strict
 * subdomains (a.example.com, a.b.example.com) but never example.com and never evilexample.com.
 */
export function hostMatchesDomains(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase();
  return domains.some((entry) => {
    const d = entry.toLowerCase();
    if (!d.startsWith("*.")) return h === d;
    const suffix = d.slice(1); // ".example.com"
    return h.endsWith(suffix) && LABELS.test(h.slice(0, h.length - suffix.length));
  });
}
