import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);
const API_BASE = (process.env.XMD_API_BASE || 'https://mdfromx.com').replace(/\/$/, '');

const cache = new Map();
const requests = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(body));
}

function safeHandle(raw) {
  const handle = String(raw || '').trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle : null;
}

function collectMedia(value, out = [], seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) collectMedia(item, out, seen);
    return out;
  }

  const type = String(value.type || value.media_type || value.kind || '').toLowerCase();
  const url = value.media_url_https || value.media_url || value.image_url || value.url || value.src;
  const variants = value.video_info?.variants || value.variants || value.video?.variants || [];
  const isVideo = type.includes('video') || type.includes('animated_gif') || variants.length > 0 || Boolean(value.video_url);
  const isImage = type.includes('photo') || type.includes('image') || Boolean(value.media_url_https || value.image_url);

  if (isVideo) {
    const choices = variants
      .filter(v => v?.url && (!v.content_type || String(v.content_type).includes('mp4')))
      .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));

    const videoUrl = choices[0]?.url || value.video_url || value.playback_url ||
      (typeof url === 'string' && /\.mp4(?:\?|$)/i.test(url) ? url : null);

    const thumb = value.media_url_https || value.thumbnail_url || value.preview_image_url || value.poster || null;

    if (videoUrl) out.push({
      type: 'video',
      url: videoUrl,
      thumbnail: thumb,
      alt: value.alt_text || value.alt || ''
    });
  } else if (isImage && typeof url === 'string') {
    out.push({
      type: 'photo',
      url,
      thumbnail: url,
      alt: value.alt_text || value.alt || ''
    });
  }

  for (const [key, child] of Object.entries(value)) {
    if (['user', 'author', 'profile', 'entities', 'extended_entities'].includes(key) || key === 'reposted_by') {
      if (key === 'extended_entities' || key === 'entities') {
        collectMedia(child, out, seen);
      }
      continue;
    }
    if (child && typeof child === 'object') collectMedia(child, out, seen);
  }

  return out;
}

function normalize(data, handle) {
  const profile = data?.profile || data?.user || data?.data?.profile || {};
  const posts = data?.posts || data?.data?.posts || data?.timeline || [];
  const items = [];
  const seen = new Set();

  for (const post of Array.isArray(posts) ? posts : []) {
    const media = collectMedia(post);

    for (const item of media) {
      if (!item.url || seen.has(item.url)) continue;
      seen.add(item.url);

      items.push({
        ...item,
        id: post.id || post.id_str || '',
        date: post.created_at || post.date || '',
        postUrl: post.url || (post.id
          ? `https://x.com/${handle}/status/${post.id}`
          : `https://x.com/${handle}`),
        isRepost: Boolean(post.reposted_by || post.retweeted_status || post.repost),
        repostedBy: post.reposted_by?.username || post.reposted_by?.screen_name || null
      });
    }
  }

  return {
    profile: {
      handle: profile.username || profile.screen_name || profile.handle || handle,
      name: profile.name || profile.display_name || handle,
      avatar: profile.avatar_url || profile.profile_image_url_https || profile.avatar || '',
      description: profile.description || profile.bio || '',
      followers: profile.followers_count ?? profile.followers ?? null,
      verified: Boolean(profile.verified || profile.is_verified)
    },
    items,
    nextCursor: data?.nextCursor || data?.next_cursor || data?.meta?.nextCursor || null,
    count: items.length
  };
}

async function serveStatic(req, res, pathname) {
  let decoded;

  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: 'مسار غير صالح.' });
  }

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');

  if (relative.split('/').includes('..')) {
    return json(res, 400, { error: 'طلب غير صالح.' });
  }

  const fullPath = path.resolve(PUBLIC_DIR, relative);

  if (fullPath !== PUBLIC_DIR && !fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    return json(res, 403, { error: 'غير مسموح.' });
  }

  try {
    const content = await readFile(fullPath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(fullPath).toLowerCase()] || 'application/octet-stream',
      'x-content-type-options': 'nosniff'
    });
    res.end(content);
  } catch {
    json(res, 404, { error: 'الصفحة غير موجودة.' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/api/profile' && req.method === 'GET') {
    const handle = safeHandle(url.searchParams.get('handle'));

    if (!handle) {
      return json(res, 400, { error: 'اكتب معرف X صحيحاً بدون مسافات.' });
    }

    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (requests.get(ip) || []).filter(t => now - t < 60_000);

    if (recent.length >= 20) {
      return json(res, 429, { error: 'طلبات كثيرة خلال دقيقة. انتظر قليلاً ثم حاول مجدداً.' });
    }

    recent.push(now);
    requests.set(ip, recent);

    const cursor = url.searchParams.get('cursor') || '';
    const key = `${handle}:${cursor}`;
    const cached = cache.get(key);

    if (cached && now - cached.time < 45_000) {
      return json(res, 200, cached.data);
    }

    try {
      const endpoint = new URL(`${API_BASE}/api/v1/profiles/${encodeURIComponent(handle)}`);

      endpoint.searchParams.set('format', 'json');
      endpoint.searchParams.set('full', 'true');
      endpoint.searchParams.set('with_reposts', 'true');
      endpoint.searchParams.set('with_replies', 'false');
      endpoint.searchParams.set('limit', '100');

      if (cursor) endpoint.searchParams.set('cursor', cursor);

      const upstream = await fetch(endpoint, {
        headers: {
          accept: 'application/json',
          'user-agent': 'BIBO-X-Viewer/1.0'
        },
        signal: AbortSignal.timeout(18_000)
      });

      const raw = await upstream.text();
      let payload;

      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }

      if (!upstream.ok) {
        const detail = payload?.detail || payload?.error ||
          `مصدر البيانات أعاد الحالة ${upstream.status}.`;

        return json(res, upstream.status === 404 ? 404 : 502, {
          error: String(detail).slice(0, 240)
        });
      }

      if (!payload || typeof payload !== 'object') {
        return json(res, 502, {
          error: 'تعذر فهم استجابة مصدر البيانات.'
        });
      }

      const normalized = normalize(payload, handle);

      if (!normalized.profile.name && !normalized.items.length) {
        return json(res, 404, {
          error: 'لم يتم العثور على حساب عام أو وسائط متاحة.'
        });
      }

      cache.set(key, { time: now, data: normalized });
      return json(res, 200, normalized);

    } catch (error) {
      return json(res, 502, {
        error: error.name === 'TimeoutError'
          ? 'استغرق مصدر البيانات وقتاً طويلاً. حاول لاحقاً.'
          : 'تعذر الاتصال بمصدر البيانات حالياً.'
      });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { error: 'طريقة الطلب غير مدعومة.' });
  }

  await serveStatic(req, res, url.pathname);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BIBO X Viewer running on port ${PORT}`);
  console.log(`Static directory: ${PUBLIC_DIR}`);
});
