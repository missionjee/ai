/**
 * Vercel Edge Function — Upstream Lottery Draw Relay
 * Runs at closest Edge POP (e.g. bom1 / sin1) using clean browser headers
 * to provide a low-latency fallback when direct client or Worker POP requests fail.
 */

export const config = {
  runtime: 'edge',
};

const UPSTREAM_URL = 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
};

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  for (const url of [UPSTREAM_URL, `${UPSTREAM_URL}?ts=${Date.now()}`]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const upstream = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
        },
      });
      clearTimeout(timer);
      if (!upstream.ok) continue;
      const text = await upstream.text();
      const parsed = JSON.parse(text);
      if (parsed && (Array.isArray(parsed?.data?.list) || Array.isArray(parsed?.data) || Array.isArray(parsed))) {
        return new Response(text, {
          status: 200,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
    } catch {
      clearTimeout(timer);
    }
  }

  return new Response(JSON.stringify({ error: 'UPSTREAM_UNAVAILABLE' }), {
    status: 502,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}
