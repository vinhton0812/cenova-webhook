// ═══════════════════════════════════════════════════════════════════════════
// CENOVA WEBHOOK SERVER
// Nhận data từ Pancake → đẩy vào Supabase
// Deploy: Railway.app (miễn phí)
// ═══════════════════════════════════════════════════════════════════════════

const express = require('express');
const app = express();
app.use(express.json());

// ── CONFIG (set as Railway Environment Variables) ──────────────────────────
const SUPA_URL  = process.env.SUPA_URL  || 'https://lheygduxoduwvgwirssj.supabase.co';
const SUPA_KEY  = process.env.SUPA_KEY  || 'sb_publishable_2TylCEOMuAWj--gCKmyZJA_qtpeJJcx';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'cenova2024secret';
const PORT = process.env.PORT || 3000;

// ── SUPABASE HELPER ────────────────────────────────────────────────────────
const supa = {
  headers: {
    'apikey': SUPA_KEY,
    'Authorization': `Bearer ${SUPA_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation',
  },

  async upsertCustomer(data) {
    // Upsert by phone (insert if not exists, update if exists)
    const res = await fetch(
      `${SUPA_URL}/rest/v1/customers?phone=eq.${encodeURIComponent(data.phone)}&select=id`,
      { headers: this.headers }
    );
    const existing = await res.json();

    if (existing && existing.length > 0) {
      // Update existing customer
      const id = existing[0].id;
      const r = await fetch(`${SUPA_URL}/rest/v1/customers?id=eq.${id}`, {
        method: 'PATCH',
        headers: this.headers,
        body: JSON.stringify(data),
      });
      return r.ok;
    } else {
      // Insert new customer
      const r = await fetch(`${SUPA_URL}/rest/v1/customers`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(data),
      });
      return r.ok;
    }
  },

  async logActivity(customerId, type, text) {
    await fetch(`${SUPA_URL}/rest/v1/activities`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ customer_id: customerId, type, text }),
    });
  },

  async findCustomerByPhone(phone) {
    const r = await fetch(
      `${SUPA_URL}/rest/v1/customers?phone=eq.${encodeURIComponent(phone)}&select=id,name,status`,
      { headers: this.headers }
    );
    const data = await r.json();
    return data && data.length > 0 ? data[0] : null;
  },

  async updateCustomerStatus(id, status) {
    await fetch(`${SUPA_URL}/rest/v1/customers?id=eq.${id}`, {
      method: 'PATCH',
      headers: this.headers,
      body: JSON.stringify({ status, last_contact: new Date().toISOString().split('T')[0] }),
    });
  },
};

// ── MAP HELPER ─────────────────────────────────────────────────────────────
function mapPancakeSource(platform) {
  const map = {
    facebook: 'Facebook',
    facebook_ads: 'Facebook Ads',
    instagram: 'Facebook Ads',
    zalo: 'Zalo',
    tiktok: 'TikTok Ads',
    google: 'Google Ads',
  };
  return map[(platform || '').toLowerCase()] || 'Khác';
}

function mapPancakeStatus(tags = [], currentStatus = '') {
  const t = tags.map(t => (t.name || t).toLowerCase()).join(' ');
  if (t.includes('chốt') || t.includes('mua')) return 'won';
  if (t.includes('báo giá') || t.includes('gửi giá')) return 'quoted';
  if (t.includes('hot') || t.includes('sắp mua')) return 'closing';
  if (t.includes('tư vấn')) return 'consulting';
  if (t.includes('follow') || t.includes('chưa phản hồi')) return 'follow';
  if (t.includes('mất') || t.includes('không mua')) return 'lost';
  return currentStatus || 'new';
}

function cleanPhone(phone) {
  if (!phone) return '';
  return String(phone).replace(/[\s\-\.]/g, '');
}

// ── HEALTH CHECK ────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Cenova Webhook Server',
    version: '1.0.0',
    endpoints: [
      'POST /webhook/pancake  — nhận event từ Pancake',
      'GET  /health           — kiểm tra kết nối',
    ],
  });
});

app.get('/health', async (req, res) => {
  try {
    const r = await fetch(`${SUPA_URL}/rest/v1/customers?select=id&limit=1`, {
      headers: supa.headers,
    });
    res.json({
      status: r.ok ? 'ok' : 'supabase_error',
      supabase: r.ok ? 'connected' : 'error',
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// ── MAIN WEBHOOK ENDPOINT ───────────────────────────────────────────────────
// Pancake gửi POST đến: https://your-app.railway.app/webhook/pancake
app.post('/webhook/pancake', async (req, res) => {
  try {
    // Verify secret
    const secret = req.headers['x-webhook-secret'] || req.query.secret;
    if (secret !== WEBHOOK_SECRET) {
      console.warn('⚠ Invalid webhook secret');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const body = req.body;
    const eventType = body.event || body.type || 'unknown';
    console.log(`📥 Pancake event: ${eventType}`, JSON.stringify(body).slice(0, 200));

    // ── Xử lý từng loại event ──────────────────────────────────────────────
    
    // EVENT 1: Tin nhắn mới từ khách
    if (['new_conversation', 'new_message', 'message_received'].includes(eventType)) {
      await handleNewMessage(body);
    }
    
    // EVENT 2: Khách được tag / đổi label
    else if (['tag_added', 'label_changed', 'conversation_tagged'].includes(eventType)) {
      await handleTagChange(body);
    }
    
    // EVENT 3: Khách hàng mới tạo trong Pancake CRM
    else if (['contact_created', 'lead_created', 'customer_created'].includes(eventType)) {
      await handleNewContact(body);
    }
    
    // EVENT 4: Khách hàng cập nhật
    else if (['contact_updated', 'customer_updated'].includes(eventType)) {
      await handleContactUpdate(body);
    }

    // EVENT 5: Đơn hàng / chốt sale
    else if (['order_created', 'deal_won'].includes(eventType)) {
      await handleOrderCreated(body);
    }

    else {
      console.log(`ℹ Unhandled event type: ${eventType}`);
    }

    res.json({ success: true, event: eventType, timestamp: new Date().toISOString() });

  } catch (err) {
    console.error('❌ Webhook error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── EVENT HANDLERS ─────────────────────────────────────────────────────────

async function handleNewMessage(body) {
  // Lấy thông tin từ payload Pancake
  const conv = body.conversation || body;
  const customer = conv.customer || conv.contact || {};
  const message  = body.message || body.last_message || {};
  
  const phone = cleanPhone(customer.phone || customer.phone_number);
  const name  = customer.name || customer.full_name || 'Khách không rõ tên';
  const platform = conv.platform || body.platform || 'facebook';
  const text  = message.text || message.content || '(tin nhắn mới)';

  if (!phone && !name) return;

  // Upsert customer
  const custData = {
    name,
    phone,
    zalo: platform === 'zalo' ? phone : '',
    source: mapPancakeSource(platform),
    status: 'new',
    last_contact: new Date().toISOString().split('T')[0],
    notes: `Từ Pancake ${platform} - ${new Date().toLocaleDateString('vi-VN')}`,
  };
  if (customer.email) custData.email = customer.email;

  await supa.upsertCustomer(custData);

  // Tìm customer để log activity
  if (phone) {
    const found = await supa.findCustomerByPhone(phone);
    if (found) {
      await supa.logActivity(found.id, 'customer_msg', `[${platform.toUpperCase()}] ${text.slice(0, 200)}`);
    }
  }

  console.log(`✅ New message: ${name} (${phone}) via ${platform}`);
}

async function handleTagChange(body) {
  const customer = body.customer || body.contact || {};
  const tags = body.tags || body.labels || [];
  const phone = cleanPhone(customer.phone || customer.phone_number);
  
  if (!phone) return;

  const found = await supa.findCustomerByPhone(phone);
  if (!found) return;

  const newStatus = mapPancakeStatus(tags, found.status);
  
  if (newStatus !== found.status) {
    await supa.updateCustomerStatus(found.id, newStatus);
    const tagNames = tags.map(t => t.name || t).join(', ');
    await supa.logActivity(found.id, 'note', `Pancake tag: [${tagNames}] → status: ${newStatus}`);
    console.log(`✅ Tag change: ${found.name} → ${newStatus}`);
  }
}

async function handleNewContact(body) {
  const contact = body.contact || body.customer || body;
  const phone = cleanPhone(contact.phone || contact.phone_number);
  const name  = contact.name || contact.full_name;
  
  if (!name) return;

  const custData = {
    name,
    phone: phone || '',
    email: contact.email || '',
    address: contact.address || contact.city || '',
    source: mapPancakeSource(contact.source || body.platform),
    status: 'new',
    last_contact: new Date().toISOString().split('T')[0],
    notes: contact.note || contact.description || '',
  };

  await supa.upsertCustomer(custData);
  console.log(`✅ New contact: ${name} (${phone})`);
}

async function handleContactUpdate(body) {
  const contact = body.contact || body.customer || body;
  const phone = cleanPhone(contact.phone || contact.phone_number);
  if (!phone) return;
  
  const found = await supa.findCustomerByPhone(phone);
  if (!found) return;

  const updateData = {};
  if (contact.name)    updateData.name = contact.name;
  if (contact.email)   updateData.email = contact.email;
  if (contact.address) updateData.address = contact.address;
  if (contact.note)    updateData.notes = contact.note;
  updateData.last_contact = new Date().toISOString().split('T')[0];

  if (Object.keys(updateData).length > 1) {
    await fetch(`${SUPA_URL}/rest/v1/customers?id=eq.${found.id}`, {
      method: 'PATCH',
      headers: supa.headers,
      body: JSON.stringify(updateData),
    });
    console.log(`✅ Contact updated: ${found.name}`);
  }
}

async function handleOrderCreated(body) {
  const order = body.order || body;
  const customer = order.customer || body.customer || {};
  const phone = cleanPhone(customer.phone || customer.phone_number);
  if (!phone) return;

  const found = await supa.findCustomerByPhone(phone);
  if (!found) return;

  await supa.updateCustomerStatus(found.id, 'won');
  const amount = order.total_price || order.amount || 0;
  await supa.logActivity(
    found.id,
    'won',
    `🎉 Chốt đơn từ Pancake${amount ? ' – ₫' + Number(amount).toLocaleString('vi-VN') : ''}`
  );
  console.log(`✅ Order won: ${found.name} – ₫${amount}`);
}

// ── TEST ENDPOINT (dev only) ────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'production') {
  app.post('/test', async (req, res) => {
    const testPayload = {
      event: 'new_message',
      platform: 'zalo',
      customer: { name: 'Test Khách', phone: '0900000001' },
      message: { text: 'Tôi muốn hỏi về thiết bị spa' },
    };
    req.body = testPayload;
    req.headers['x-webhook-secret'] = WEBHOOK_SECRET;
    console.log('🧪 Test payload triggered');
    res.json({ test: true, payload: testPayload });
  });
}

app.listen(PORT, () => {
  console.log(`🚀 Cenova Webhook Server running on port ${PORT}`);
  console.log(`📡 Supabase: ${SUPA_URL}`);
  console.log(`🔐 Webhook Secret: ${WEBHOOK_SECRET.slice(0, 8)}...`);
});
