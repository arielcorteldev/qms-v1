const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// ─── State ───────────────────────────────────────────────────────────────────

// Counter names are fixed ("Counter <id>") and can't be renamed. The pages add
// the role subtitle themselves (Receiving / Releasing) from releasingCounterId.
// Keeping names fixed also means no admin-typed text ever reaches the pages'
// innerHTML templates.
const DEFAULT_COUNTERS = [
  { id: 1, name: 'Counter 1', enabled: true },
  { id: 2, name: 'Counter 2', enabled: true },
  { id: 3, name: 'Counter 3', enabled: true },
];

// The one place the display name of a counter is built. Used for new log
// entries, the audio call, and to clean up names in restored state files.
function fixedCounterName(id) {
  return `Counter ${id}`;
}

// Counter 3 is the releasing counter (subtitle "Releasing"). It never pulls from the regular/priority
// queue; it only calls back tickets that Counter 1/2 sent to releasing.
// Kept as a constant (not a per-counter field) because the role is fixed, so
// restored state files need no migration. It is also sent to clients in
// publicState() so the pages don't hardcode "3".
const RELEASING_COUNTER_ID = 3;

function freshState() {
  return {
    // Lanes: each has a sequential "next" plus a pool of returned tickets.
    lanes: {
      regular: { next: 1, returned: [] },   // returned: number[]
      priority: { next: 1, returned: [] },  // returned: number[]
    },
    // activeNumbers: { counterId -> { lane: 'regular'|'priority', seq: number, display: string } }
    activeNumbers: {},
    // completedNumbers: string[] of ticket display values (e.g. "1", "P1")
    completedNumbers: [],
    servedCounts: { regular: 0, priority: 0 },
    // forRelease: tickets Counter 1/2 finished processing whose document still
    // has to be handed over at Counter 3. Kept in arrival order.
    // Each item: { lane, seq, display, fromCounterId, queuedAt (ISO string), name }
    // name = name on the requested document (e.g. the child on a Live Birth),
    // typed by Counter 1/2 staff. May be '' (skipped). Items saved before this
    // field existed have no name; every reader falls back to ''.
    forRelease: [],
    counters: DEFAULT_COUNTERS.map(c => ({ ...c })),
    log: [],        // { ticket, lane, counterId, counterName, timestamp, status }
    started: false,
  };
}

// ─── Persistence (survive restarts) ──────────────────────────────────────────
//
// The whole queue state is saved to a JSON file after every change, and loaded
// again when the server starts. That way a power cut, Windows update, or service
// restart in the middle of the day doesn't reset the queue to #1.

// Where the file lives. Defaults to backend/state.json (next to this file, so it
// works no matter which folder the Windows service starts from).
// Can be overridden with the QMS_STATE_FILE environment variable.
const STATE_FILE = process.env.QMS_STATE_FILE || path.join(__dirname, 'state.json');
const STATE_TMP_FILE = STATE_FILE + '.tmp';

// Today's date as YYYY-MM-DD in the server's LOCAL time zone.
// ('en-CA' is just a trick: that locale formats dates as YYYY-MM-DD.)
function todayKey() {
  return new Date().toLocaleDateString('en-CA');
}

// Save the current state to disk.
// We write to a temporary file first, then rename it over the real file.
// A rename is (nearly) instant, so if power dies mid-write we still have the
// previous complete state.json instead of a half-written, corrupted one.
function saveState() {
  try {
    // savedDate = the day of the LAST change. On startup we only restore the
    // file if it was last changed today, so yesterday's queue never comes back.
    const payload = { savedDate: todayKey(), state };
    fs.writeFileSync(STATE_TMP_FILE, JSON.stringify(payload));
    fs.renameSync(STATE_TMP_FILE, STATE_FILE);
  } catch (err) {
    // Never crash the queue just because saving failed (e.g. antivirus briefly
    // locking the file). Log it and carry on; the next change will try again.
    console.error('Could not save queue state:', err.message);
  }
}

// Load the saved state, or fall back to a fresh queue.
function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      console.log('No saved state found. Starting a fresh queue.');
      return freshState();
    }

    const payload = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

    // Saved on a previous day -> new day, new queue.
    if (!payload || payload.savedDate !== todayKey()) {
      console.log('Saved state is from a previous day. Starting a fresh queue.');
      return freshState();
    }

    // Basic shape check, so a damaged file can't break the server later.
    const s = payload.state;
    const looksValid =
      s &&
      s.lanes && s.lanes.regular && s.lanes.priority &&
      Array.isArray(s.lanes.regular.returned) &&
      Array.isArray(s.lanes.priority.returned) &&
      Array.isArray(s.counters) &&
      Array.isArray(s.completedNumbers) &&
      Array.isArray(s.log) &&
      // forRelease is new: files saved before this feature won't have it
      // (freshState() fills it in below), but if present it must be an array.
      (s.forRelease === undefined || Array.isArray(s.forRelease)) &&
      s.activeNumbers && typeof s.activeNumbers === 'object';
    if (!looksValid) {
      console.error('Saved state is damaged. Starting a fresh queue.');
      return freshState();
    }

    // Start from a fresh state and overlay the saved one, so any field added to
    // freshState() in a future version still gets a default value.
    console.log('Restored queue state from', STATE_FILE);
    const restored = { ...freshState(), ...s };

    // Counter names used to be renameable. A file saved earlier today (before
    // this version) may still hold a custom name, or the old "Releasing
    // Window". Force every name back to the fixed one, in the counters list
    // AND in the log, because admin.html renders log names with innerHTML.
    restored.counters = restored.counters.map(c => ({ ...c, name: fixedCounterName(c.id) }));
    restored.log = restored.log.map(e => ({ ...e, counterName: fixedCounterName(e.counterId) }));
    return restored;
  } catch (err) {
    // Unreadable or invalid JSON -> don't crash on boot, just start fresh.
    console.error('Could not load queue state:', err.message);
    return freshState();
  }
}

// Load whatever was saved (or start fresh).
let state = loadState();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getCounter(id) {
  return state.counters.find(c => c.id === id);
}

// True if this counter is Counter 3, the releasing counter (used by the guards below).
function isReleasing(cid) {
  return cid === RELEASING_COUNTER_ID;
}

function ticketDisplay(lane, seq) {
  return lane === 'priority' ? `P${seq}` : String(seq);
}

// Max length of a document name. Long enough for most Filipino full names,
// short enough to fit on one line of the TV display.
const NAME_MAX = 40;

// Clean a staff-typed document name before it is stored and shown on the TV.
// The payload comes from any LAN client, so never trust its type or size:
//   - anything that isn't a string (missing, number, object) becomes ''
//   - trim the ends and collapse runs of spaces/tabs/newlines to one space,
//     so "Juan   Dela\nCruz" can't break the single-line layout
//   - cap the length so a pasted paragraph can't bloat state.json
// HTML escaping is NOT done here: the pages render names with textContent.
function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

function normalizeReturned(arr) {
  // Keep returned pool ordered, so we re-issue oldest/smallest first.
  arr.sort((a, b) => a - b);
}

function takeNextFromLane(lane) {
  const laneState = state.lanes[lane];
  if (!laneState) throw new Error(`invalid lane: ${lane}`);

  if (laneState.returned.length) {
    normalizeReturned(laneState.returned);
    return laneState.returned.shift();
  }
  const seq = laneState.next;
  laneState.next += 1;
  return seq;
}

function returnToLane(lane, seq) {
  const laneState = state.lanes[lane];
  if (!laneState) return;
  if (!Number.isInteger(seq) || seq <= 0) return;
  laneState.returned.push(seq);
}

function broadcastState() {
  // Every handler that changes the queue (start, call, done, reset,
  // toggle) already ends by calling this function. Saving here means one place
  // covers them all, and a future handler can't forget to persist its change.
  saveState();
  io.emit('state', publicState());
}

function publicState() {
  return {
    // Backward-friendly: keep nextNumber as "next regular".
    nextNumber: state.lanes.regular.next,
    nextPriority: state.lanes.priority.next,
    servedCounts: state.servedCounts,
    activeNumbers: state.activeNumbers,
    completedNumbers: state.completedNumbers,
    forRelease: state.forRelease,
    releasingCounterId: RELEASING_COUNTER_ID,
    counters: state.counters,
    log: state.log,
    started: state.started,
  };
}

function logEntry({ ticket, lane, counterId, status }) {
  const counter = getCounter(counterId);
  state.log.unshift({
    ticket,
    lane,
    counterId,
    counterName: counter ? counter.name : fixedCounterName(counterId),
    timestamp: new Date().toISOString(),
    status,
  });
  // Keep log bounded
  if (state.log.length > 200) state.log.length = 200;
}

// ─── Socket Events ───────────────────────────────────────────────────────────

// ─── Admin PIN ───────────────────────────────────────────────────────────────
//
// Admin actions (start, reset, enable/disable counter) require
// a PIN. The check happens HERE on the server, because anyone on the LAN can
// send these socket events without ever opening admin.html. Hiding a button in
// the page would not protect anything.

// The PIN comes from an environment variable so it never lives in the code.
// With NSSM:  nssm set QMS AppEnvironmentExtra PORT=3000 ADMIN_PIN=yourpin
const ADMIN_PIN = process.env.ADMIN_PIN || '';
if (!ADMIN_PIN) {
  console.warn('WARNING: ADMIN_PIN is not set. All admin actions will be refused until it is.');
}

// Brute-force protection: after MAX_FAILS wrong PINs from one IP address,
// that IP is locked out for LOCK_MS. (A 4-digit PIN has only 10,000 options,
// so without this a script on the LAN could guess it in seconds.)
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;
const pinFailures = new Map(); // ip -> { count, lockedUntil }

// Compare PINs without leaking information through timing.
// Hashing both sides first gives equal-length buffers, which timingSafeEqual requires.
function pinMatches(candidate) {
  const a = crypto.createHash('sha256').update(String(candidate ?? '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

// Returns true if this request may proceed. Otherwise it sends the reason back
// through `reply` (the acknowledgement callback) and returns false.
function requireAdmin(socket, pin, reply) {
  if (!ADMIN_PIN) {
    reply({ ok: false, code: 'not-configured', error: 'Admin PIN is not configured on the server.' });
    return false;
  }

  const ip = socket.handshake.address;
  const now = Date.now();
  const record = pinFailures.get(ip) || { count: 0, lockedUntil: 0 };

  if (record.lockedUntil > now) {
    const secs = Math.ceil((record.lockedUntil - now) / 1000);
    reply({ ok: false, code: 'locked', error: `Too many wrong PINs. Try again in ${secs}s.` });
    return false;
  }

  if (!pinMatches(pin)) {
    record.count += 1;
    if (record.count >= MAX_FAILS) {
      record.lockedUntil = now + LOCK_MS;
      record.count = 0;
    }
    pinFailures.set(ip, record);
    reply({ ok: false, code: 'bad-pin', error: 'Wrong PIN.' });
    return false;
  }

  pinFailures.delete(ip); // correct PIN -> clear this IP's failure history
  return true;
}

// Wraps an admin handler so the PIN is checked before it runs.
// The client sends: socket.emit(event, { ...data, pin }, ackCallback)
// and gets back { ok: true } or { ok: false, code, error }.
function adminOnly(socket, handler) {
  return (payload, ack) => {
    // Tolerate old clients that send no payload and/or no callback.
    if (typeof payload === 'function') { ack = payload; payload = {}; }
    payload = payload || {};
    const reply = typeof ack === 'function' ? ack : () => {};

    if (!requireAdmin(socket, payload.pin, reply)) return;

    handler(payload);
    reply({ ok: true });
  };
}

io.on('connection', (socket) => {
  // Send current state on connect
  socket.emit('state', publicState());

  // Start queue (admin only)
  socket.on('queue:start', adminOnly(socket, () => {
    if (!state.started) {
      state.started = true;
      broadcastState();
    }
  }));

  // Reset queue (admin only)
  socket.on('queue:reset', adminOnly(socket, () => {
    state = freshState();
    broadcastState();
  }));

  // kind: 'serve' = called from the queue at Counter 1/2,
  //       'release' = called back to Counter 3. The display uses it
  //       to pick the announcement wording.
  function emitCalled({ lane, seq, counter, kind = 'serve' }) {
    io.emit('number:called', {
      ticket: ticketDisplay(lane, seq),
      lane,
      kind,
      // Keep legacy keys for existing clients, but prefer ticket/lane going forward.
      number: lane === 'regular' ? seq : `P${seq}`,
      counterName: counter.name,
      timestamp: Date.now(),
    });
  }

  function setActive(cid, lane, seq) {
    state.activeNumbers[cid] = { lane, seq, display: ticketDisplay(lane, seq) };
  }

  // Call next REGULAR number for a counter
  // Why `payload || {}` instead of destructuring in the parameter list:
  // any LAN client can emit these events with no data (or null). Destructuring
  // undefined throws a TypeError before our checks run, nothing catches it, and
  // the whole server process exits. With the fallback, a missing payload just
  // gives counterId = undefined, which the checks below reject ("Invalid counter.").
  // Same guard adminOnly() uses for admin events.
  socket.on('counter:callNext', (payload) => {
    const { counterId } = payload || {};
    const cid = parseInt(counterId, 10);
    const counter = getCounter(cid);

    if (!state.started) return socket.emit('error', 'Queue not started.');
    if (!counter) return socket.emit('error', 'Invalid counter.');
    if (!counter.enabled) return socket.emit('error', 'Counter is disabled.');
    // Enforced here, not just by hiding buttons: any LAN client can emit events.
    if (isReleasing(cid)) return socket.emit('error', 'Counter 3 cannot call from the queue.');
    const current = state.activeNumbers[cid];
    if (current !== undefined && current?.lane !== 'priority') {
      return socket.emit('error', 'Finish current number first.');
    }

    // If currently serving a priority ticket and the counter calls regular next,
    // auto-cancel and return the priority ticket to its lane.
    if (current?.lane === 'priority') {
      returnToLane('priority', current.seq);
      logEntry({ ticket: current.display, lane: 'priority', counterId: cid, status: 'Cancelled' });
      delete state.activeNumbers[cid];
    }

    const seq = takeNextFromLane('regular');
    setActive(cid, 'regular', seq);

    emitCalled({ lane: 'regular', seq, counter });

    logEntry({ ticket: ticketDisplay('regular', seq), lane: 'regular', counterId: cid, status: 'Called' });
    broadcastState();
  });

  // Call next PRIORITY number for a counter
  socket.on('counter:callPriority', (payload) => {
    const { counterId } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const counter = getCounter(cid);

    if (!state.started) return socket.emit('error', 'Queue not started.');
    if (!counter) return socket.emit('error', 'Invalid counter.');
    if (!counter.enabled) return socket.emit('error', 'Counter is disabled.');
    if (isReleasing(cid)) return socket.emit('error', 'Counter 3 cannot call from the queue.');
    if (state.activeNumbers[cid] !== undefined) return socket.emit('error', 'Finish current number first.');

    const seq = takeNextFromLane('priority');
    setActive(cid, 'priority', seq);

    emitCalled({ lane: 'priority', seq, counter });

    logEntry({ ticket: ticketDisplay('priority', seq), lane: 'priority', counterId: cid, status: 'Called' });
    broadcastState();
  });

  // Mark current number as done — the END of a client's visit, so it counts as served.
  //   Counter 1/2: "Done (No Release)" — nothing to hand over.
  //   Counter 3: "Mark as Released" — document handed over.
  socket.on('counter:markDone', (payload) => {
    const { counterId } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const current = state.activeNumbers[cid];

    if (current === undefined) return socket.emit('error', 'No active number to complete.');

    const lane = current.lane === 'priority' ? 'priority' : 'regular';
    state.completedNumbers.push(current.display);
    state.servedCounts[lane] = (state.servedCounts[lane] || 0) + 1;
    delete state.activeNumbers[cid];

    logEntry({
      ticket: current.display,
      lane,
      counterId: cid,
      status: isReleasing(cid) ? 'Released' : 'Completed',
    });
    broadcastState();
  });

  // ─── Releasing flow ────────────────────────────────────────────────────────
  //
  //   Counter 1/2 ── Send to Releasing ──► forRelease[] ──► Counter 3 picks
  //                                            ▲                     │
  //                                            └── Return to List ───┤
  //                                                                  └─ Mark as Released (markDone above)

  // Counter 1/2 finished processing; client now waits for their document.
  // NOT counted as served yet — that happens when it's released.
  socket.on('counter:sendToRelease', (payload) => {
    // name is optional (Skip sends ''). The ticket itself is NOT taken from the
    // payload: we look up what this counter actually holds, so a forged event
    // can't attach a name to someone else's ticket.
    const { counterId, name } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const current = state.activeNumbers[cid];

    if (!getCounter(cid)) return socket.emit('error', 'Invalid counter.');
    if (isReleasing(cid)) return socket.emit('error', 'Counter 3 cannot send to releasing.');
    if (current === undefined) return socket.emit('error', 'No active number to send.');

    state.forRelease.push({
      lane: current.lane,
      seq: current.seq,
      display: current.display,
      fromCounterId: cid,
      // queuedAt lets "Return to List" put a ticket back in its original spot.
      queuedAt: new Date().toISOString(),
      name: cleanName(name),
    });
    delete state.activeNumbers[cid];

    logEntry({ ticket: current.display, lane: current.lane, counterId: cid, status: 'For Release' });
    broadcastState();
  });

  // Counter 3 calls a specific waiting ticket (picked from the list,
  // because documents can be ready out of order).
  socket.on('release:call', (payload) => {
    const { counterId, display } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const counter = getCounter(cid);

    if (!state.started) return socket.emit('error', 'Queue not started.');
    if (!counter) return socket.emit('error', 'Invalid counter.');
    if (!isReleasing(cid)) return socket.emit('error', 'Only Counter 3 can call for release.');
    if (!counter.enabled) return socket.emit('error', 'Counter is disabled.');
    if (state.activeNumbers[cid] !== undefined) return socket.emit('error', 'Finish current number first.');

    // Ticket display strings ("12", "P3") are unique within a day, so they
    // work as the identifier the client sends.
    const idx = state.forRelease.findIndex(t => t.display === display);
    if (idx === -1) return socket.emit('error', 'Ticket is not waiting for release.');

    const [ticket] = state.forRelease.splice(idx, 1);
    // Keep queuedAt on the active ticket so Return to List can restore its position.
    // Carry name too: the TV reads it from activeNumbers to show under the number.
    state.activeNumbers[cid] = {
      lane: ticket.lane,
      seq: ticket.seq,
      display: ticket.display,
      fromCounterId: ticket.fromCounterId,
      queuedAt: ticket.queuedAt,
      name: ticket.name || '',
    };

    emitCalled({ lane: ticket.lane, seq: ticket.seq, counter, kind: 'release' });
    logEntry({ ticket: ticket.display, lane: ticket.lane, counterId: cid, status: 'Releasing' });
    broadcastState();
  });

  // Client didn't come up — announce the same ticket again.
  socket.on('release:recall', (payload) => {
    const { counterId } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const counter = getCounter(cid);
    const current = state.activeNumbers[cid];

    if (!counter || !isReleasing(cid)) return socket.emit('error', 'Only Counter 3 can recall.');
    if (current === undefined) return socket.emit('error', 'No active number to recall.');

    emitCalled({ lane: current.lane, seq: current.seq, counter, kind: 'release' });
    logEntry({ ticket: current.display, lane: current.lane, counterId: cid, status: 'Recalled' });
    // Queue state didn't change, but the log did — broadcast so it's saved and shown.
    broadcastState();
  });

  // Client still not here — put the ticket back in the waiting list to call later.
  socket.on('release:return', (payload) => {
    const { counterId } = payload || {}; // see callNext: never crash on a missing payload
    const cid = parseInt(counterId, 10);
    const current = state.activeNumbers[cid];

    if (!getCounter(cid) || !isReleasing(cid)) return socket.emit('error', 'Only Counter 3 can return tickets.');
    if (current === undefined) return socket.emit('error', 'No active number to return.');

    state.forRelease.push({
      lane: current.lane,
      seq: current.seq,
      display: current.display,
      fromCounterId: current.fromCounterId,
      // Fallback for a ticket that somehow has no queuedAt: treat it as newest.
      queuedAt: current.queuedAt || new Date().toISOString(),
      // Keep the name so the ticket still shows it when called again later.
      name: current.name || '',
    });
    // ISO timestamps sort correctly as plain strings, so this restores the
    // ticket to its original position in arrival order.
    state.forRelease.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
    delete state.activeNumbers[cid];

    logEntry({ ticket: current.display, lane: current.lane, counterId: cid, status: 'Returned' });
    broadcastState();
  });

  // Enable / disable a counter (admin only)
  socket.on('admin:toggleCounter', adminOnly(socket, ({ counterId }) => {
    const cid = parseInt(counterId, 10);
    const counter = getCounter(cid);
    if (!counter) return;
    counter.enabled = !counter.enabled;
    broadcastState();
  }));
});

// ─── Static Frontend ─────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, '../frontend')));

// Catch-all: serve index for unknown routes (SPA-style)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ─── Start ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`QMS running on http://0.0.0.0:${PORT}`);
  console.log(`Access from other devices: http://<your-ip>:${PORT}`);
});