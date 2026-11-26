/**
 * Vercel Serverless Function — Upstream Lottery Draw Relay
 * Provides a low-latency regional fallback when client browsers or edge POPs
 * encounter transient upstream connection issues.
 */

const UPSTREAM_URL = 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  for (const url of [UPSTREAM_URL, `${UPSTREAM_URL}?ts=${Date.now()}`]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const upstream = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Origin': 'https://ar-lottery01.com',
          'Referer': 'https://ar-lottery01.com/'
        }
      });
      clearTimeout(timer);
      if (!upstream.ok) continue;
      const text = await upstream.text();
      const parsed = JSON.parse(text);
      if (parsed && (Array.isArray(parsed?.data?.list) || Array.isArray(parsed?.data) || Array.isArray(parsed))) {
        return res.status(200).json(parsed);
      }
    } catch {
      clearTimeout(timer);
    }
  }

  return res.status(502).json({ error: 'UPSTREAM_UNAVAILABLE' });
}
