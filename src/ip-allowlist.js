/** Exact IP and CIDR matching for IPv4 and IPv6. Fail closed on invalid rules. */
function ipv4ToBigInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((n, p) => (n << 8n) | BigInt(Number(p)), 0n);
}
function ipv6ToBigInt(input) {
  let ip = input.toLowerCase().split('%')[0];
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    const v4 = ipv4ToBigInt(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    ip = `${ip.slice(0, lastColon)}:${((v4 >> 16n) & 0xffffn).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  if ((ip.match(/::/g) || []).length > 1) return null;
  const halves = ip.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (left.concat(right).some(x => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  let words;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    words = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    words = left;
  }
  return words.reduce((n, w) => (n << 16n) | BigInt(parseInt(w, 16)), 0n);
}
function parseIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const v4 = ipv4ToBigInt(ip);
  if (v4 !== null) return { value: v4, bits: 32, family: 4 };
  const v6 = ipv6ToBigInt(ip);
  if (v6 === null) return null;
  // Treat IPv4-mapped IPv6 addresses as IPv4 for matching.
  if ((v6 >> 32n) === 0xffffn) return { value: v6 & 0xffffffffn, bits: 32, family: 4 };
  return { value: v6, bits: 128, family: 6 };
}
export function ipAllowed(ip, rules) {
  const client = parseIp(ip);
  if (!client || !Array.isArray(rules) || rules.length === 0) return false;
  for (const raw of rules) {
    const rule = String(raw).trim();
    if (!rule) continue;
    const [address, prefixText, extra] = rule.split('/');
    if (extra !== undefined) continue;
    const network = parseIp(address);
    if (!network || network.family !== client.family) continue;
    const prefix = prefixText === undefined ? network.bits : Number(prefixText);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > network.bits) continue;
    const shift = BigInt(network.bits - prefix);
    if ((client.value >> shift) === (network.value >> shift)) return true;
  }
  return false;
}
export function parseAllowlist(value) {
  const rules = String(value || '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
  // Bound configuration parsing and reject the entire setting if any entry is malformed.
  if (rules.length === 0 || rules.length > 128) return [];
  for (const rule of rules) {
    const [address, prefixText, extra] = rule.split('/');
    const parsed = parseIp(address);
    if (!parsed || extra !== undefined) return [];
    if (prefixText !== undefined) {
      const prefix = Number(prefixText);
      if (!/^\d+$/.test(prefixText) || !Number.isInteger(prefix) || prefix < 0 || prefix > parsed.bits) return [];
    }
  }
  return rules;
}
