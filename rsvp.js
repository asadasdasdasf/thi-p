const blobSdk = require('@vercel/blob');
const { put, list, del } = blobSdk;
const getBlob = blobSdk.get;
const { randomUUID, timingSafeEqual } = require('node:crypto');

function clean(value, maxLength) {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, maxLength);
}
function getQueryParam(req, key) {
  if (req.query && req.query[key] !== undefined) return String(req.query[key]);
  try {
    const u = new URL(req.url || '', 'http://localhost');
    return u.searchParams.get(key) || '';
  } catch {
    return '';
  }
}
function authorized(req) {
  const expected = process.env.RSVP_ADMIN_TOKEN || '';
  const received = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!expected || !received) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function readJsonBlob(blob) {
  if (typeof getBlob === 'function') {
    try {
      const result = await getBlob(blob.pathname, { access: 'private' });
      if (result && result.statusCode === 200 && result.stream) {
        const raw = await new Response(result.stream).text();
        return JSON.parse(raw);
      }
    } catch (e) {
      // Fallback to public/authenticated fetch below
    }
  }
  const url = blob.downloadUrl || blob.url;
  if (!url) return null;
  const headers = process.env.BLOB_READ_WRITE_TOKEN
    ? { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` }
    : {};
  const res = await fetch(url, { headers, cache: 'no-store' });
  if (!res.ok) return null;
  return await res.json();
}
function isValidRsvpPath(pathname) {
  return typeof pathname === 'string'
    && /^rsvp\/\d{4}-\d{2}-\d{2}\/[0-9a-fA-F-]{8,64}\.json$/.test(pathname);
}
async function listAllRecords() {
  const records = [];
  let cursor;
  do {
    const batch = await list({ prefix: 'rsvp/', limit: 1000, cursor });
    for (const blob of batch.blobs || []) {
      try {
        const entry = await readJsonBlob(blob);
        if (entry) {
          entry.pathname = blob.pathname;
          records.push(entry);
        }
      } catch (error) {
        console.error('RSVP_READ_FAILED', blob.pathname, error && error.message);
      }
    }
    cursor = batch.cursor;
  } while (cursor);
  records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return records;
}
async function saveEntry(pathname, dataStr) {
  try {
    return await put(pathname, dataStr, {
      access: 'private',
      addRandomSuffix: false,
      contentType: 'application/json'
    });
  } catch (err) {
    const msg = String(err && err.message ? err.message : '');
    if (/public/i.test(msg)) {
      return await put(pathname, dataStr, {
        access: 'public',
        addRandomSuffix: false,
        contentType: 'application/json'
      });
    }
    throw err;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
    return res.status(204).end();
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(500).json({ error: 'Chưa cấu hình BLOB_READ_WRITE_TOKEN trên Vercel.' });
  }

  if (req.method === 'POST') {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      if (clean(body.website, 200)) return res.status(200).json({ ok: true });
      const name = clean(body.name, 100);
      const relation = clean(body.relation, 100) || 'Chưa cung cấp';
      const message = clean(body.message, 600);
      const attendance = clean(body.attendance, 50) || (message ? 'Gửi lời chúc' : '');
      const event = clean(body.event, 40) || 'Chưa xác định';
      const allowedAttendance = [
        'Có, tôi sẽ tham dự',
        'Rất tiếc, tôi không thể tham dự',
        'Tôi sẽ xác nhận sau',
        'Gửi lời chúc'
      ];
      if (!name || !allowedAttendance.includes(attendance)) {
        return res.status(400).json({ error: 'Thiếu tên khách hoặc lựa chọn xác nhận không hợp lệ.' });
      }
      if (attendance === 'Gửi lời chúc' && !message) {
        return res.status(400).json({ error: 'Vui lòng nhập lời chúc gửi đến dâu rể.' });
      }
      if (!['Cả hai buổi', 'Tiệc nhà gái', 'Tiệc nhà trai', 'Chưa xác định'].includes(event)) {
        return res.status(400).json({ error: 'Lựa chọn buổi tiệc không hợp lệ.' });
      }
      const entry = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        name,
        relation,
        message,
        attendance,
        event,
        invitedTo: clean(body.invitedTo, 100),
        invitationUrl: clean(body.invitationUrl, 1000)
      };
      const datePath = entry.createdAt.slice(0, 10);
      const pathname = `rsvp/${datePath}/${entry.id}.json`;
      await saveEntry(pathname, JSON.stringify(entry));
      return res.status(201).json({ ok: true, id: entry.id, pathname });
    } catch (error) {
      const detail = error && error.message ? error.message : 'unknown';
      console.error('RSVP_SAVE_FAILED', detail);
      return res.status(500).json({ error: 'Máy chủ chưa lưu được xác nhận (' + detail + ').' });
    }
  }

  if (req.method === 'GET') {
    const mode = clean(getQueryParam(req, 'mode'), 30);
    if (mode === 'wishes') {
      try {
        const records = await listAllRecords();
        const wishes = records
          .filter(r => r.message && String(r.message).trim().length > 0)
          .map(r => ({
            id: r.id,
            createdAt: r.createdAt,
            name: r.name,
            relation: r.relation || 'Khách mời',
            message: r.message
          }));
        return res.status(200).json({ ok: true, count: wishes.length, wishes });
      } catch (error) {
        const detail = error && error.message ? error.message : 'unknown';
        console.error('WISHES_LIST_FAILED', detail);
        return res.status(500).json({ error: 'Chưa tải được sổ lời chúc (' + detail + ').' });
      }
    }

    if (!authorized(req)) return res.status(401).json({ error: 'Mã quản trị không chính xác.' });
    try {
      const records = await listAllRecords();
      return res.status(200).json({ ok: true, count: records.length, records });
    } catch (error) {
      const detail = error && error.message ? error.message : 'unknown';
      console.error('RSVP_LIST_FAILED', detail);
      return res.status(500).json({ error: 'Không đọc được dữ liệu RSVP (' + detail + ').' });
    }
  }

  if (req.method === 'DELETE') {
    if (!authorized(req)) return res.status(401).json({ error: 'Mã quản trị không chính xác.' });
    try {
      const body = typeof req.body === 'string' && req.body ? JSON.parse(req.body) : (req.body || {});
      let targetPath = clean(getQueryParam(req, 'pathname') || body.pathname, 200);
      const targetId = clean(getQueryParam(req, 'id') || body.id, 100);

      if (!targetPath && targetId) {
        let cursor;
        do {
          const batch = await list({ prefix: 'rsvp/', limit: 1000, cursor });
          const found = (batch.blobs || []).find(b => b.pathname.endsWith(`/${targetId}.json`));
          if (found) {
            targetPath = found.pathname;
            break;
          }
          cursor = batch.cursor;
        } while (cursor);
      }

      if (!isValidRsvpPath(targetPath)) {
        return res.status(400).json({ error: 'Không tìm thấy bản ghi hợp lệ để xóa.' });
      }

      await del(targetPath);
      return res.status(200).json({ ok: true, deleted: targetPath });
    } catch (error) {
      const detail = error && error.message ? error.message : 'unknown';
      console.error('RSVP_DELETE_FAILED', detail);
      return res.status(500).json({ error: 'Không thể xóa bản ghi (' + detail + ').' });
    }
  }

  res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
  return res.status(405).json({ error: 'Method not allowed.' });
};
