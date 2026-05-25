// ═══════════════════════════════════════════════════════════════════════════
// CENOVA SYNC SERVER – Pancake API Polling → Supabase
// Thay vì Webhook, dùng API polling mỗi 5 phút
// Deploy: Railway.app (miễn phí)
// ═══════════════════════════════════════════════════════════════════════════

const express = require('express');
const app = express();
app.use(express.json());

// ── CONFIG ──────────────────────────────────────────────────────────────────
const SUPA_URL       = process.env.SUPA_URL       || 'https://lheygduxoduwvgwirssj.supabase.co';
const SUPA_KEY       = process.env.SUPA_KEY       || 'sb_publishable_2TylCEOMuAWj--gCKmyZJA_qtpeJJcx';
const PANCAKE_TOKEN  = process.env.PANCAKE_TOKEN  || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IjkwNDAyODgyNjEzMzU2MSIsInRpbWVzdGFtcCI6MTc3OTcwMTUxM30.Em9cp3rPGJuNa1i4v8wcrZ3qnlOG8IYpTFuEC2E_Ibg';
const PANCAKE_URL    = 'https://pages.fm/api/v1';
const POLL_INTERVAL  = parseInt(process.env.POLL_MINUTES || '5') * 60 * 1000;
const PORT           = process.env.PORT || 3000;

// ── STATE ───────────────────────────────────────────────────────────────────
let lastSyncTime  = new Date(Date.now() - 10 * 60 * 1000); // bắt đầu từ 10 phút trước
let syncStats     = { total: 0, new: 0, updated: 0, errors: 0, lastRun: null };
let isSyncing     = false;

// ── SUPABASE ────────────────────────────────────────────────────────────────
const supa = {
  h: {
    'apikey': SUPA_KEY,
    'Authorization': `Bearer ${SUPA_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation',
  },

  async findByPhone(phone) {
    if (!phone) return null;
    const r = await fetch(
      `${SUPA_URL}/rest/v1/customers?phone=eq.${encodeURIComponent(phone)}&select=id,name,status&limit=1`,
      { headers: this.h }
    );
    const d = await r.json();
    return d && d.length > 0 ? d[0] : null;
  },

  async insert(data) {
    const r = await fetch(`${SUPA_URL}/rest/v1/customers`, {
      method: 'POST',
      headers: this.h,
      body: JSON.stringify(data),
    });
    if (!r.ok) {
      const e = await r.json();
      throw new Error(e.message || 'Insert failed');
    }
    const t = await r.text();
    const p = t ? JSON.parse(t) : null;
    return Array.isArray(p) ? p[0] : p;
  },

  async update(id, data) {
    await fetch(`${SUPA_URL}/rest/v1/customers?id=eq.${id}`, {
      method: 'PATCH',
      headers: this.h,
      body: JSON.stringify(data),
    });
  },

  async logActivity(customerId, type, text) {
    await fetch(`${SUPA_URL}/rest/v1/activities`, {
      method: 'POST',
      headers: this.h,
      body: JSON.stringify({ customer_id: customerId, type, text }),
    }).catch(() => {});
  },
};

// ── PANCAKE API ─────────────────────────────────────────────────────────────
const pancake = {
  async getConversations(page = 1) {
    const r = await fetch(
      `${PANCAKE_URL}/conversations?access_token=${PANCAKE_TOKEN}&page=${page}&page_size=50`,
      { headers: { 'Content-Type': 'application/json' } }
    );
    if (!r.ok) throw new Error(`Pancake API error: ${r.status}`);
    return r.json();
  },

  async getContacts(page = 1) {
    const r = await fetch(
      `${PANCAKE_URL}/contacts?access_token=${PANCAKE_TOKEN}&page=${page}&page_size=50`,
      { headers: { 'Content-Type': 'application/json' } }
    );
    if (!r.ok) throw new Error(`Pancake contacts API error: ${r.status}`);
    return r.json();
  },
};

// ── HELPERS ─────────────────────────────────────────────────────────────────
function cleanPhone(phone) {
  if (!phone) return '';
  return String(phone).replace(/[\s\-\.]/g, '');
}

function mapSource(platform) {
  const map = {
    facebook: 'Facebook',
    fb: 'Facebook Ads',
    instagram: 'Facebook Ads',
    zalo: 'Zalo',
    tiktok: 'TikTok Ads',
    google: 'Google Ads',
  };
  return map[(platform || '').toLowerCase()] || 'Facebook';
}

function mapStatus(tags = []) {
  const t = tags.map(t => (t.name || t || '').toLowerCase()).join(' ');
  if (t.includes('chốt') || t.includes('mua')) return 'won';
  if (t.includes('báo giá') || t.includes('gửi giá')) return 'quoted';
  if (t.includes('hot') || t.includes('sắp mua')) return 'closing';
  if (t.includes('tư vấn')) return 'consulting';
  if (t.includes('follow') || t.includes('chưa phản hồi')) return 'follow';
  if (t.includes('mất') || t.includes('không mua')) return 'lost';
  return 'new';
}

// ── MAIN SYNC LOGIC ─────────────────────────────────────────────────────────
async function syncFromPancake() {
  if (isSyncing) {
    console.log('⏳ Sync already running, skipping...');
    return;
  }
  isSyncing = true;
  const startTime = new Date();
  console.log(`\n🔄 Starting sync at ${startTime.toLocaleString('vi-VN')}`);

  let newCount = 0, updatedCount = 0, errorCount = 0;

  try {
    // ── Sync Conversations (khách đang nhắn tin) ──────────────────────────
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      let data;
      try {
        data = await pancake.getConversations(page);
      } catch (e) {
        console.error(`❌ Pancake conversations API error: ${e.message}`);
        // Try contacts API instead
        break;
      }

      const conversations = data.conversations || data.data || [];
      if (!conversations.length) { hasMore = false; break; }

      for (const conv of conversations) {
        try {
          const from = conv.from || conv.customer || conv.contact || {};
          const name  = from.name || from.full_name || conv.name || 'Khách';
          const phone = cleanPhone(from.phone || from.phone_number || '');
          const email = from.email || '';
          const platform = conv.platform || conv.channel || 'facebook';
          const tags  = conv.tags || conv.labels || [];

          if (!name || name === 'Khách') continue;

          // Check updated_at để chỉ sync mới
          const updatedAt = new Date(conv.updated_at || conv.last_message_at || 0);
          const isRecent = updatedAt > lastSyncTime;

          const custData = {
            name,
            phone: phone || '',
            email,
            zalo: platform === 'zalo' ? phone : '',
            source: mapSource(platform),
            status: mapStatus(tags),
            last_contact: new Date().toISOString().split('T')[0],
          };

          if (phone) {
            const existing = await supa.findByPhone(phone);
            if (existing) {
              if (isRecent) {
                await supa.update(existing.id, {
                  last_contact: custData.last_contact,
                  status: custData.status !== 'new' ? custData.status : existing.status,
                });
                updatedCount++;
              }
            } else if (isRecent) {
              const created = await supa.insert(custData);
              if (created && conv.last_message) {
                await supa.logActivity(
                  created.id, 'message',
                  `[${platform.toUpperCase()}] ${String(conv.last_message || '').slice(0, 200)}`
                );
              }
              newCount++;
              console.log(`  ✅ New: ${name} (${phone})`);
            }
          } else if (isRecent) {
            // Khách không có SĐT - thêm mới nếu có tên
            const created = await supa.insert(custData).catch(() => null);
            if (created) newCount++;
          }
        } catch (e) {
          console.error(`  ❌ Error processing conversation: ${e.message}`);
          errorCount++;
        }
      }

      // Nếu trang này toàn cũ → dừng
      const allOld = conversations.every(c => {
        const upd = new Date(c.updated_at || c.last_message_at || 0);
        return upd <= lastSyncTime;
      });
      if (allOld || conversations.length < 50) {
        hasMore = false;
      } else {
        page++;
        // Rate limit protection
        await new Promise(r => setTimeout(r, 300));
      }
    }

    // ── Cũng thử sync Contacts ─────────────────────────────────────────────
    try {
      const contactsData = await pancake.getContacts(1);
      const contacts = contactsData.contacts || contactsData.data || [];

      for (const contact of contacts.slice(0, 50)) {
        try {
          const name  = contact.name || contact.full_name || '';
          const phone = cleanPhone(contact.phone || contact.phone_number || '');
          if (!name || !phone) continue;

          const createdAt = new Date(contact.created_at || 0);
          if (createdAt <= lastSyncTime) continue;

          const existing = await supa.findByPhone(phone);
          if (!existing) {
            await supa.insert({
              name, phone, email: contact.email || '',
              zalo: phone,
              source: 'Facebook',
              status: 'new',
              notes: contact.note || contact.description || '',
              last_contact: new Date().toISOString().split('T')[0],
            });
            newCount++;
            console.log(`  ✅ New contact: ${name} (${phone})`);
          }
        } catch (e) {
          errorCount++;
        }
      }
    } catch (e) {
      console.log(`  ℹ Contacts API not available: ${e.message}`);
    }

  } catch (e) {
    console.error(`❌ Sync error: ${e.message}`);
    errorCount++;
  }

  lastSyncTime = startTime;
  syncStats = {
    total: syncStats.total + newCount + updatedCount,
    new: syncStats.new + newCount,
    updated: syncStats.updated + updatedCount,
    errors: syncStats.errors + errorCount,
    lastRun: startTime.toISOString(),
    lastResult: { new: newCount, updated: updatedCount, errors: errorCount },
  };

  console.log(`✅ Sync done: +${newCount} mới, ~${updatedCount} cập nhật, ${errorCount} lỗi`);
  isSyncing = false;
}

// ── ENDPOINTS ────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Cenova Sync Server',
    version: '2.0.0',
    mode: 'API Polling (mỗi ' + (POLL_INTERVAL / 60000) + ' phút)',
    stats: syncStats,
    next_sync: new Date(Date.now() + POLL_INTERVAL - (Date.now() % POLL_INTERVAL)).toLocaleString('vi-VN'),
  });
});

app.get('/health', async (req, res) => {
  try {
    const r = await fetch(`${SUPA_URL}/rest/v1/customers?select=id&limit=1`, { headers: supa.h });
    res.json({
      status: r.ok ? 'ok' : 'supabase_error',
      supabase: r.ok ? 'connected' : 'error',
      pancake_token: PANCAKE_TOKEN ? 'configured' : 'missing',
      sync_stats: syncStats,
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// Manual sync trigger
app.post('/sync', async (req, res) => {
  if (isSyncing) {
    return res.json({ status: 'already_running', message: 'Sync đang chạy, chờ xíu...' });
  }
  res.json({ status: 'started', message: 'Sync bắt đầu, kiểm tra /health sau 30 giây' });
  syncFromPancake();
});

app.get('/sync', async (req, res) => {
  res.json({ status: 'use_POST', message: 'Dùng POST /sync để trigger sync thủ công' });
});

// ── START ────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`🚀 Cenova Sync Server v2.0 running on port ${PORT}`);
  console.log(`📡 Supabase: ${SUPA_URL}`);
  console.log(`🥞 Pancake: API Polling mode`);
  console.log(`⏱  Interval: ${POLL_INTERVAL / 60000} phút`);

  // Chạy sync lần đầu sau 5 giây khi server khởi động
  setTimeout(() => {
    console.log('🔄 Running initial sync...');
    syncFromPancake();
  }, 5000);

  // Sau đó chạy định kỳ
  setInterval(syncFromPancake, POLL_INTERVAL);
});
