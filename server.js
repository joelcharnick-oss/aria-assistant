const express = require('express');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');
const twilio = require('twilio');

const app = express();
app.use(express.urlencoded({ extended: false }));
// Generous limit: breakfast data includes small custom-item photos (data URLs).
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Claude model used by /whatsapp and /api/insights. Change it here (or set
// CLAUDE_MODEL on Render) when Anthropic retires this model — see
// docs/known-issues.md #7.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';

// Newer models can return other content blocks (e.g. thinking) before the
// text, so don't assume content[0] is text: join every text block.
function replyText(response) {
  const text = (response.content || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('')
    .trim();
  if (!text) {
    const types = (response.content || []).map(b => b.type).join(', ') || 'none';
    throw new Error(`Claude returned no text (stop_reason: ${response.stop_reason}; blocks: ${types})`);
  }
  return text;
}

// Conversation memory per user (in-memory, resets on restart)
const conversations = {};

const ARIA_SYSTEM = `You are Aria, a warm and intelligent personal AI assistant.
You are texting with your owner via WhatsApp. Keep responses concise and conversational —
this is a chat interface, not an essay. Use natural language, be helpful, friendly, and
occasionally show personality. You can handle any topic: questions, tasks, advice,
creative writing, analysis, and more. Sign messages as Aria when it feels natural.`;

// WhatsApp webhook from Twilio
app.post('/whatsapp', async (req, res) => {
  const incomingMsg = req.body.Body?.trim();
  const from = req.body.From;

  console.log(`[${new Date().toISOString()}] Message from ${from}: ${incomingMsg}`);

  if (!incomingMsg) {
    return res.status(200).send('<Response></Response>');
  }

  // Build conversation history
  if (!conversations[from]) conversations[from] = [];
  conversations[from].push({ role: 'user', content: incomingMsg });

  // Keep last 20 messages
  if (conversations[from].length > 20) {
    conversations[from] = conversations[from].slice(-20);
  }

  try {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      system: ARIA_SYSTEM,
      messages: conversations[from],
    });

    const reply = replyText(response);
    conversations[from].push({ role: 'assistant', content: reply });

    console.log(`[${new Date().toISOString()}] Aria replied: ${reply.substring(0, 100)}...`);

    // Send reply via Twilio TwiML
    const twiml = new twilio.twiml.MessagingResponse();
    twiml.message(reply);
    res.type('text/xml');
    res.send(twiml.toString());

  } catch (err) {
    console.error('Error calling Claude:', err.message);
    const twiml = new twilio.twiml.MessagingResponse();
    twiml.message("Sorry, I'm having a moment. Try again in a sec! — Aria");
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

// Breakfast app data sync
const BREAKFAST_FILE = path.join(__dirname, 'breakfast-data.json');
const REDIS_URL   = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

async function redisCmd(...args) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const { result } = await res.json();
  return result;
}

async function readBreakfastData() {
  if (REDIS_URL && REDIS_TOKEN) {
    const result = await redisCmd('GET', 'breakfast-data');
    return result ? JSON.parse(result) : {};
  }
  return fs.existsSync(BREAKFAST_FILE) ? JSON.parse(fs.readFileSync(BREAKFAST_FILE, 'utf8')) : {};
}

async function writeBreakfastData(data) {
  if (REDIS_URL && REDIS_TOKEN) {
    await redisCmd('SET', 'breakfast-data', JSON.stringify(data));
  } else {
    fs.writeFileSync(BREAKFAST_FILE, JSON.stringify(data, null, 2));
  }
}

// Every write to the shared breakfast state is funneled through this single
// in-process queue. Two devices (or two browser tabs) can save around the
// same moment; without this, each one reads "current" independently and
// writes back a full copy, so whichever write lands second overwrites
// whatever the other one just added. Serializing read-modify-write here
// means each save fully finishes before the next one is even read, so
// nothing gets lost no matter how many devices or tabs are hitting this
// at once. (This only serializes within one server process — fine here
// since this app runs as a single instance.)
let _writeChain = Promise.resolve();
function serialize(fn) {
  const p = _writeChain.then(fn, fn);
  _writeChain = p.catch(() => {});
  return p;
}

// Rolling audit log of every write to the shared breakfast state, so a
// reported "the kids' choices disappeared" can be diagnosed from actual
// evidence (what was sent, by which device, and what choices looked like
// immediately before/after) instead of reconstructed from memory after the
// fact. In-memory only — fine for same-day diagnosis; doesn't need to
// survive a restart. Capped so it can't grow unbounded.
//
// The public log doesn't show IP addresses or full user agents. Each write
// gets an anonymous device label instead (device type + a short hash of
// IP/user agent, salted per process), which is enough to tell devices apart.
// The full details still go to the server console (Render logs, private).
const breakfastWriteLog = [];
const DEVICE_SALT = require('crypto').randomBytes(16).toString('hex');
function deviceLabel(ip, ua) {
  const type = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows' : 'Other';
  const hash = require('crypto').createHash('sha256')
    .update(`${DEVICE_SALT}|${ip}|${ua}`).digest('hex').slice(0, 8);
  return `${type}-${hash}`;
}
function logBreakfastWrite(entry) {
  console.log('[breakfast-write]', JSON.stringify(entry));
  const { ip, ua, ...rest } = entry;
  breakfastWriteLog.push({ ts: Date.now(), iso: new Date().toISOString(), ...rest, device: deviceLabel(ip, ua) });
  if (breakfastWriteLog.length > 300) breakfastWriteLog.shift();
}

app.get('/api/debug-log', (req, res) => {
  res.json({ count: breakfastWriteLog.length, entries: breakfastWriteLog });
});

app.get('/api/breakfast', async (req, res) => {
  try {
    res.json(await readBreakfastData());
  } catch (e) {
    // Don't mask a storage failure as "the server has no data" (200 {}) —
    // that looks identical to a legitimately empty store and would make the
    // client fall back to applying an empty state. Fail loudly so the client
    // falls back to its own local copy instead, which is still correct.
    console.error('Breakfast GET failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Body is a patch describing only what changed, never the whole state:
//   fields:          top-level keys to overwrite as-is — only for genuinely
//                    bulk/explicit actions (restoring all defaults, a
//                    reorder, kids list edits). Anything that changes one
//                    item/kid/entry at a time uses one of the per-key patches
//                    below instead, so two edits landing around the same
//                    moment (one device toggling item A, another editing
//                    item B; a day-rollover reset racing a parent's edit;
//                    a background resync re-reading mid-edit) merge instead
//                    of one overwriting the other's change wholesale.
//   itemsPatch:      { [itemId]: itemData } merged into current.items
//   itemsDelete:     [itemId, ...] removed from current.items
//   activeAdd:       [itemId, ...] added to current.active
//   activeRemove:    [itemId, ...] removed from current.active
//   itemOrderAppend: [itemId, ...] appended to current.itemOrder (if absent)
//   itemOrderRemove: [itemId, ...] removed from current.itemOrder
//   choicesPatch:    { [kidName]: choiceEntry } merged into current.choices
//                    per-kid, so two kids picking around the same time never
//                    stomp each other's choice
//   guestsAdd:       [name, ...] added to current.guests — sleepover-guest
//                    names added "for today", picking works just like a kid
//   guestsRemove:    [name, ...] removed from current.guests
//   patchDate:       "YYYY-MM-DD" the client believes is today. Sent
//                    alongside choicesPatch/guestsAdd — any request that's
//                    sensitive to the calendar day. If the server's stored
//                    choicesDate is still an earlier date, THIS request
//                    rolls the day over (clearing choices/activeSubopts/
//                    guests) atomically before applying itself, so it can't
//                    be recorded under a stale day and then wiped by a
//                    catching-up dayRollover request afterward.
//   dayRollover:     "YYYY-MM-DD" — same rollover, sent standalone (not
//                    attached to a pick/guest) whenever a device's load()
//                    notices a new day. A no-op once someone's already
//                    rolled the day over, since every device notices
//                    independently and would otherwise wipe anything a
//                    pick/guest request already protected via patchDate.
//   historyAppend:   [entry, ...] appended to current.history (never replaces it)
//   historyClear:    true empties current.history
app.post('/api/breakfast', async (req, res) => {
  try {
    await serialize(async () => {
      const current = await readBreakfastData();
      const choicesKidsBefore = Object.keys(current.choices || {});
      const choicesDateBefore = current.choicesDate;
      const {
        fields, itemsPatch, itemsDelete, activeAdd, activeRemove,
        itemOrderAppend, itemOrderRemove, choicesPatch, patchDate, dayRollover,
        guestsAdd, guestsRemove, historyAppend, historyClear,
      } = req.body || {};
      if (fields && typeof fields === 'object') {
        Object.assign(current, fields);
      }
      if (itemsPatch && typeof itemsPatch === 'object') {
        current.items = { ...(current.items || {}), ...itemsPatch };
      }
      if (Array.isArray(itemsDelete) && itemsDelete.length) {
        current.items = { ...(current.items || {}) };
        itemsDelete.forEach(id => delete current.items[id]);
      }
      if (Array.isArray(activeAdd) && activeAdd.length) {
        current.active = [...new Set([...(current.active || []), ...activeAdd])];
      }
      if (Array.isArray(activeRemove) && activeRemove.length) {
        current.active = (current.active || []).filter(id => !activeRemove.includes(id));
      }
      if (Array.isArray(itemOrderAppend) && itemOrderAppend.length) {
        current.itemOrder = [...new Set([...(current.itemOrder || []), ...itemOrderAppend])];
      }
      if (Array.isArray(itemOrderRemove) && itemOrderRemove.length) {
        current.itemOrder = (current.itemOrder || []).filter(id => !itemOrderRemove.includes(id));
      }
      // Any request that's sensitive to "today" (a pick, adding a sleepover
      // guest) carries the date the client believes is current as
      // patchDate. If the server still has yesterday's date — its own
      // dayRollover request hasn't landed yet, a real possibility since
      // that's a separate fire-and-forget request, not guaranteed to arrive
      // first — roll the day over right here, atomically with whatever this
      // request is actually doing. Otherwise a dayRollover request running
      // behind would show up afterward, see the stale date, and wipe
      // whatever this request just added before it ever got protected.
      if (typeof patchDate === 'string' && current.choicesDate !== patchDate) {
        current.choices = {};
        current.activeSubopts = {};
        current.guests = [];
        current.choicesDate = patchDate;
      }
      if (choicesPatch && typeof choicesPatch === 'object') {
        current.choices = { ...(current.choices || {}), ...choicesPatch };
      }
      if (typeof dayRollover === 'string' && current.choicesDate !== dayRollover) {
        current.choices = {};
        current.activeSubopts = {};
        current.guests = [];
        current.choicesDate = dayRollover;
      }
      if (Array.isArray(guestsAdd) && guestsAdd.length) {
        current.guests = [...new Set([...(current.guests || []), ...guestsAdd])];
      }
      if (Array.isArray(guestsRemove) && guestsRemove.length) {
        current.guests = (current.guests || []).filter(name => !guestsRemove.includes(name));
      }
      if (historyClear) {
        current.history = [];
      } else if (Array.isArray(historyAppend) && historyAppend.length) {
        current.history = [...(current.history || []), ...historyAppend];
      }
      await writeBreakfastData(current);
      logBreakfastWrite({
        patchKeys: Object.keys(req.body || {}),
        choicesPatchKids: choicesPatch ? Object.keys(choicesPatch) : undefined,
        hasFieldsChoices: !!(fields && 'choices' in fields),
        patchDate, dayRollover,
        choicesDateBefore, choicesDateAfter: current.choicesDate,
        choicesKidsBefore, choicesKidsAfter: Object.keys(current.choices || {}),
        ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
        ua: (req.headers['user-agent'] || '').slice(0, 80),
      });
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Redis status check
app.get('/api/status', async (req, res) => {
  const status = { redisConfigured: !!(REDIS_URL && REDIS_TOKEN), redisWorking: false, error: null };
  try {
    if (REDIS_URL && REDIS_TOKEN) {
      await redisCmd('SET', 'ping', 'ok');
      const result = await redisCmd('GET', 'ping');
      status.redisWorking = result === 'ok';
    }
  } catch (e) {
    status.error = e.message;
  }
  res.json(status);
});

// Breakfast insights via Claude
app.post('/api/insights', async (req, res) => {
  const { history = [], items = {}, kids = [], kidFilter = 'All', timeRange = 'month' } = req.body;

  const dayMs = 24 * 60 * 60 * 1000;
  const daysBack = { week: 7, month: 30, quarter: 90, all: Infinity }[timeRange] || 30;
  const cutoff = daysBack === Infinity ? 0 : Date.now() - daysBack * dayMs;

  let filtered = history.filter(e => e.ts >= cutoff);
  if (kidFilter !== 'All') filtered = filtered.filter(e => e.kid === kidFilter);

  if (!filtered.length) {
    return res.json({ insight: "Not enough data for the selected range yet — keep logging breakfasts and check back soon! 🌟" });
  }

  const lines = filtered.map(entry => {
    const d = new Date(entry.ts).toLocaleDateString('en-US', { weekday:'short', month:'short', day:'numeric' });
    const foods = (entry.itemIds || []).map(id => {
      const info = items[id] || entry.snapshot?.[id] || { name: id };
      const sub = entry.suboptsByItem?.[id];
      return sub ? `${info.name} (${sub})` : info.name;
    }).join(', ');
    return `${entry.kid} - ${d}: ${foods}`;
  }).join('\n');

  const kidLabel = kidFilter === 'All' ? 'the kids' : kidFilter;
  const rangeLabel = { week: 'the past week', month: 'the past month', quarter: 'the past 3 months', all: 'all recorded time' }[timeRange] || 'the past month';

  const prompt = `You are a warm, practical nutritionist helping a parent understand their kids' breakfast habits. Here are the breakfast logs for ${kidLabel} over ${rangeLabel}:\n\n${lines}\n\nPlease provide:\n1. A brief nutritional balance summary (protein, carbs, fruit/veg, dairy, treats — what's well represented and what's missing)\n2. Any interesting trends or patterns you notice\n3. Two or three specific, encouraging suggestions the parent could act on\n\nTone: warm, supportive, practical. Not preachy. Use a parent-friendly voice. Keep it under 280 words. Light emoji use is fine.`;

  try {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    });
    res.json({ insight: replyText(response) });
  } catch (err) {
    console.error('Insights error:', err.message);
    res.status(500).json({ error: `Error: ${err.message}` });
  }
});

// Health check
app.get('/', (req, res) => {
  res.json({
    status: 'Aria is online',
    time: new Date().toISOString(),
    // Render sets this automatically on every deploy — lets us confirm
    // what's actually live without needing dashboard access, after a
    // month-long gap where auto-deploy silently stopped firing and nobody
    // (including this app's own health check) had any way to notice.
    commit: process.env.RENDER_GIT_COMMIT || null,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Aria server running on port ${PORT}`);
});
