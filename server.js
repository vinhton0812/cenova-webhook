// CENOVA SYNC SERVER v4 – Multi-endpoint Pancake API → Supabase
const express = require('express');
const app = express();
app.use(express.json());

const SUPA_URL      = process.env.SUPA_URL      || 'https://lheygduxoduwvgwirssj.supabase.co';
const SUPA_KEY      = process.env.SUPA_KEY      || 'sb_publishable_2TylCEOMuAWj--gCKmyZJA_qtpeJJcx';
const PANCAKE_TOKEN = process.env.PANCAKE_TOKEN || '';
// PAGE_IDS: số ID hoặc slug, cách nhau dấu phẩy
// Ví dụ: PAGE_IDS=cenovavietnam,cenova2,123456789
const PAGE_IDS      = (process.env.PAGE_IDS || 'cenovavietnam').split(',').map(s=>s.trim()).filter(Boolean);
const POLL_MINUTES  = parseInt(process.env.POLL_MINUTES || '5');
const PORT          = process.env.PORT || 3000;

let lastSync = new Date(Date.now() - 30*60*1000);
let stats    = { new:0, updated:0, errors:0, lastRun:null, lastResult:null, workingEndpoint:null };
let syncing  = false;

// ── SUPABASE ─────────────────────────────────────────────────────────────────
const supaH = { 'apikey':SUPA_KEY,'Authorization':`Bearer ${SUPA_KEY}`,'Content-Type':'application/json','Prefer':'return=representation' };

async function supaFind(phone) {
  if (!phone) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/customers?phone=eq.${encodeURIComponent(phone)}&select=id,name,status&limit=1`,{headers:supaH});
  const d = await r.json();
  return d?.length>0 ? d[0] : null;
}
async function supaInsert(data) {
  const r = await fetch(`${SUPA_URL}/rest/v1/customers`,{method:'POST',headers:supaH,body:JSON.stringify(data)});
  if(!r.ok){const e=await r.json();throw new Error(e.message||'Insert failed');}
  const t=await r.text(); const p=t?JSON.parse(t):null; return Array.isArray(p)?p[0]:p;
}
async function supaUpdate(id,data) {
  await fetch(`${SUPA_URL}/rest/v1/customers?id=eq.${id}`,{method:'PATCH',headers:supaH,body:JSON.stringify(data)});
}
async function supaLog(cid,type,text) {
  await fetch(`${SUPA_URL}/rest/v1/activities`,{method:'POST',headers:supaH,body:JSON.stringify({customer_id:cid,type,text})}).catch(()=>{});
}

// ── HELPERS ───────────────────────────────────────────────────────────────────
const cleanPhone = p => p?String(p).replace(/[\s\-\.]/g,''):'';
const mapSource  = pl => ({facebook:'Facebook',instagram:'Facebook Ads',zalo:'Zalo',tiktok:'TikTok Ads'}[(pl||'').toLowerCase()]||'Facebook');
const mapStatus  = tags => {
  const t=(tags||[]).map(t=>(t.name||t||'').toLowerCase()).join(' ');
  if(t.includes('chốt')||t.includes('mua'))return'won';
  if(t.includes('báo giá')||t.includes('gửi giá'))return'quoted';
  if(t.includes('hot')||t.includes('sắp mua'))return'closing';
  if(t.includes('tư vấn'))return'consulting';
  if(t.includes('follow')||t.includes('chưa phản hồi'))return'follow';
  if(t.includes('mất')||t.includes('không mua'))return'lost';
  return'new';
};

// ── PANCAKE API: try nhiều endpoint ──────────────────────────────────────────
async function fetchPancakeConversations(pageSlugOrId) {
  // Danh sách endpoint cần thử theo thứ tự
  const endpoints = [
    `https://pages.fm/api/public_api/v1/pages/${pageSlugOrId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=50`,
    `https://pages.fm/api/v1/pages/${pageSlugOrId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=50`,
    `https://pancake.vn/api/v1/${pageSlugOrId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=50`,
    `https://pancake.vn/api/public_api/v1/pages/${pageSlugOrId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=50`,
  ];

  for (const url of endpoints) {
    try {
      const r = await fetch(url, {
        headers: { 'Content-Type':'application/json', 'Accept':'application/json', 'User-Agent':'CenovaCRM/4.0' },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) { console.log(`  ↳ ${url.split('?')[0]} → HTTP ${r.status}`); continue; }
      const txt = await r.text();
      if (!txt || txt.trim().startsWith('<')) { console.log(`  ↳ HTML response, skipping`); continue; }
      const data = JSON.parse(txt);
      const convs = data.conversations || data.data || data.items || [];
      console.log(`  ✅ Works: ${url.split('?')[0]} → ${convs.length} convs`);
      stats.workingEndpoint = url.split('?')[0];
      return convs;
    } catch(e) {
      console.log(`  ↳ ${url.split('?')[0]} → ${e.message}`);
    }
  }
  return null;
}

// ── SYNC LOGIC ────────────────────────────────────────────────────────────────
async function syncPage(pageId) {
  console.log(`\n  📄 Syncing page: ${pageId}`);
  const convs = await fetchPancakeConversations(pageId);

  if (convs === null) {
    console.error(`  ❌ All endpoints failed for page: ${pageId}`);
    console.log(`  💡 Tip: Check PANCAKE_TOKEN and PAGE_IDS in Railway Variables`);
    return { new:0, updated:0, errors:1 };
  }

  let n=0, u=0, e=0;
  for (const conv of convs) {
    try {
      const updAt = new Date(conv.updated_at || conv.last_message_at || 0);
      if (updAt <= lastSync) continue;

      const from  = conv.from || conv.customer || conv.user || {};
      const name  = (from.name||conv.name||'').trim() || 'Khách Pancake';
      const phone = cleanPhone(from.phone||from.phone_number||'');
      const tags  = conv.tags||conv.labels||[];
      const msg   = String(conv.last_message||conv.snippet||'').slice(0,200);

      const custData = {
        name, phone, email: from.email||'',
        zalo: phone,
        source: mapSource(conv.platform||conv.channel),
        status: mapStatus(tags),
        last_contact: new Date().toISOString().split('T')[0],
      };

      if (phone) {
        const existing = await supaFind(phone);
        if (existing) {
          await supaUpdate(existing.id, { last_contact:custData.last_contact, ...(custData.status!=='new'?{status:custData.status}:{}) });
          u++;
        } else {
          const created = await supaInsert(custData);
          if (created && msg) await supaLog(created.id,'message',`[Pancake/${pageId}] ${msg}`);
          n++;
          console.log(`  ✅ New: ${name} (${phone||'no phone'})`);
        }
      } else if (name!=='Khách Pancake') {
        const created = await supaInsert(custData).catch(()=>null);
        if (created) n++;
      }
    } catch(err) { console.error(`  ⚠ Row error: ${err.message}`); e++; }
  }
  return { new:n, updated:u, errors:e };
}

async function runSync() {
  if (syncing) return;
  syncing = true;
  const t0 = new Date();
  console.log(`\n🔄 Sync at ${t0.toLocaleString('vi-VN')} | Pages: ${PAGE_IDS.join(', ')}`);

  let tN=0, tU=0, tE=0;
  for (const pid of PAGE_IDS) {
    const r = await syncPage(pid);
    tN+=r.new; tU+=r.updated; tE+=r.errors;
    await new Promise(res=>setTimeout(res,500));
  }

  lastSync = t0;
  stats = { ...stats, new:stats.new+tN, updated:stats.updated+tU, errors:stats.errors+tE, lastRun:t0.toISOString(), lastResult:{new:tN,updated:tU,errors:tE} };
  console.log(`✅ Done: +${tN} mới, ~${tU} cập nhật, ${tE} lỗi`);
  syncing = false;
}

// ── ROUTES ────────────────────────────────────────────────────────────────────
app.get('/', (req,res) => res.json({
  status:'ok', service:'Cenova Sync Server', version:'4.0',
  pages: PAGE_IDS,
  working_endpoint: stats.workingEndpoint||'not tested yet',
  poll_every: `${POLL_MINUTES} phút`,
  stats,
}));

app.get('/health', async (req,res) => {
  const sr = await fetch(`${SUPA_URL}/rest/v1/customers?select=id&limit=1`,{headers:supaH}).catch(()=>({ok:false}));
  res.json({
    status: sr.ok?'ok':'error',
    supabase: sr.ok?'connected':'error',
    pancake_token: PANCAKE_TOKEN?'✅ set':'❌ missing',
    pages: PAGE_IDS,
    working_endpoint: stats.workingEndpoint||'not tested yet – trigger /sync first',
    stats,
  });
});

// Test endpoint: xem raw response từ Pancake
app.get('/test-pancake', async (req,res) => {
  const pageId = req.query.page || PAGE_IDS[0];
  const results = [];
  const endpoints = [
    `https://pages.fm/api/public_api/v1/pages/${pageId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=3`,
    `https://pages.fm/api/v1/pages/${pageId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=3`,
    `https://pancake.vn/api/v1/${pageId}/conversations?access_token=${PANCAKE_TOKEN}&page=1&page_size=3`,
  ];
  for (const url of endpoints) {
    try {
      const r = await fetch(url,{headers:{'Accept':'application/json'},signal:AbortSignal.timeout(8000)});
      const txt = await r.text();
      results.push({ url:url.split('?')[0], status:r.status, ok:r.ok, isJson:!txt.trim().startsWith('<'), preview:txt.slice(0,200) });
    } catch(e) {
      results.push({ url:url.split('?')[0], error:e.message });
    }
  }
  res.json({ page_tested:pageId, results });
});

app.post('/sync', (req,res) => {
  res.json({status:'started', message:'Sync đang chạy, xem /health sau 30 giây'});
  runSync();
});

// ── START ──────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Cenova Sync Server v4.0 | Port ${PORT}`);
  console.log(`📑 Pages: ${PAGE_IDS.join(', ')}`);
  console.log(`🥞 Token: ${PANCAKE_TOKEN?'✅':'❌ missing'}`);
  console.log(`⏱  Poll: ${POLL_MINUTES} min`);
  setTimeout(runSync, 5000);
  setInterval(runSync, POLL_MINUTES*60*1000);
});
