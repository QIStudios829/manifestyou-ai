// Shared pieces for ManifestYOU for Humans: database, links, local time, writing and sending readings.
const crypto = require("crypto");
const { compose, SIGNATURE } = require("./souls");
const voice = require("./voice");

const SITE = process.env.URL || "https://manifestyou.ai";
const Anthropic = require("@anthropic-ai/sdk");
const MODEL = process.env.HUMANS_MODEL || "claude-opus-5-5";
// Spend guard: at most this many AI readings across everyone per 24 hours; the rest get the free template.
const AI_DAILY_MAX = Number(process.env.HUMANS_AI_DAILY_MAX || 40);
let client = null;

// Each morning takes a different way in, so the readings don't settle into one formula.
const APPROACHES = {
  reframe: "Take the story they keep telling themselves and look at it from one honest new angle.",
  question: "Hand them one real question to carry through the day, and why it matters today.",
  experiment: "Set one tiny experiment for today, with one thing to notice by tonight.",
  body: "Start in the body: breath, shoulders, feet, what they can feel right now. Build from there.",
  pattern: "Point out a thread running through their recent check-ins, gently and specifically.",
  permission: "Name one thing they are allowed not to do or not to fix today.",
  courage: "Find the one slightly brave thing that would point toward what they want.",
  noticing: "Name one concrete good thing that is already here in their life, from their own words. Not generic gratitude.",
  letter: "A few lines from themselves one year on, looking back at today kindly and plainly. No promises about outcomes.",
};
const BUCKET = "human-voice";

// ── Supabase (service key, server only) ──
function sb() {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error("Supabase not configured");
  return { url, key };
}
async function db(path, { method = "GET", body, prefer } = {}) {
  const { url, key } = sb();
  const r = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`db ${method} ${path.split("?")[0]} ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
async function storagePut(path, buf, type) {
  const { url, key } = sb();
  const r = await fetch(`${url}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": type, "x-upsert": "true" }, body: buf,
  });
  if (!r.ok) throw new Error(`storage put ${r.status}`);
  return path;
}
async function storageSign(path, seconds = 3600) {
  const { url, key } = sb();
  const r = await fetch(`${url}/storage/v1/object/sign/${BUCKET}/${path}`, {
    method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: seconds }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j.signedURL ? `${url}/storage/v1${j.signedURL}` : null;
}
async function storageRemovePrefix(prefix) {
  const { url, key } = sb();
  const h = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  try {
    const list = await (await fetch(`${url}/storage/v1/object/list/${BUCKET}`, { method: "POST", headers: h, body: JSON.stringify({ prefix, limit: 1000 }) })).json();
    const names = (Array.isArray(list) ? list : []).map((o) => `${prefix}/${o.name}`);
    if (names.length) await fetch(`${url}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: h, body: JSON.stringify({ prefixes: names }) });
  } catch {}
}

// ── links: "<id>.<hmac(id:version)>", so the server can rebuild a person's link for the morning email
// and revoke all of them by bumping token_version. Nothing secret is stored in the table.
const SECRET = () => crypto.createHash("sha256").update("humans-links:" + (process.env.HUMANS_SECRET || process.env.SUPABASE_SERVICE_KEY || "")).digest();
const sig = (id, v) => crypto.createHmac("sha256", SECRET()).update(`${id}:${v}`).digest("base64url").slice(0, 32);
const tokenFor = (h) => `${h.id}.${sig(h.id, h.token_version || 1)}`;
const todayLink = (h) => `${SITE}/humans/today#t=${tokenFor(h)}`;

async function byToken(token) {
  if (!token || typeof token !== "string") return null;
  const m = token.match(/^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/);
  if (!m) return null;
  const rows = await db(`humans?id=eq.${m[1]}&select=*`);
  const h = rows && rows[0];
  if (!h) return null;
  const want = Buffer.from(sig(h.id, h.token_version || 1)), got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? h : null;
}

// ── local time ──
function validTz(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}
function local(tz, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "long" })
      .formatToParts(now).map((p) => [p.type, p.value])
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), weekday: parts.weekday };
}

// ── writing a reading ──
const TONES = {
  gentle: "Speak gently and warmly, but do not flatter.",
  blunt: "Be direct and plain. Kind, but no cushioning.",
  playful: "Let a little dry humour in. Never at their expense.",
  quiet: "Use very few words. Leave space.",
};

function buildPrompt(human, checkins, recent, when, allowed) {
  const p = human.profile || {};
  const lines = [
    `Today is ${when.weekday}.`,
    p.carrying && `What I am carrying right now: "${p.carrying}"`,
    p.story && `What I keep telling myself: "${p.story}"`,
    p.want && `What I want, if nobody was grading it: "${p.want}"`,
    p.good_day && `A good ordinary day for me: "${p.good_day}"`,
    human.sign && `My sign (just colour, never the point): ${human.sign}`,
  ].filter(Boolean);
  const ci = checkins.map((c) => `${c.day}: "${c.text}"`).join("\n");
  const past = recent.map((r) => `${r.day}${r.approach ? ` (${r.approach})` : ""}: ${r.text.slice(0, 280)}`).join("\n---\n");
  const ways = (allowed || Object.keys(APPROACHES)).map((k) => `- ${k}: ${APPROACHES[k]}`).join("\n");
  return [
    "Write this morning's reading for one person. They will hear it in their own voice, so write it in the first person, as them talking to themselves (\"I\", never \"you\").",
    "",
    "What they told me:",
    lines.join("\n"),
    ci ? `\nTheir recent evening check-ins (newest last):\n${ci}` : "",
    past ? `\nRecent readings, do not repeat their images, advice or opening:\n${past}` : "",
    "",
    "Pick the ONE approach below that fits where they are today (their latest check-in matters most). These are the ones not used recently:",
    ways,
    "",
    "Rules:",
    "- 110 to 160 words. Plain spoken English that sounds natural read aloud. No lists, headers, emoji or em dashes.",
    "- Start from where they actually are (the latest check-in if there is one), not where they think they should be.",
    "- Tell the truth gently. No promises about outcomes, money, love or the universe delivering things.",
    "- Name one small, concrete thing to do today.",
    "- If anything suggests they might hurt themselves or are in danger, set the reading aside and gently say that today the one thing is to tell someone they trust, or call or text a local crisis line.",
    `- ${TONES[p.tone] || TONES.gentle}`,
    `- End with one short line on its own. Do not sign it; "${SIGNATURE}" is added after.`,
    "",
    "Also write the email that brings them to it:",
    "- subject: under 8 words, specific to them today, lowercase is fine, no clickbait, no emoji, never their name.",
    "- preview: one sentence (under 25 words) that makes them want to open it. In the same first-person voice. Don't give the whole thing away.",
  ].join("\n");
}

// Free fallback when the model is unavailable: their own words handed back, plainly.
// Free reading built from the person's own words (used when the model is unavailable).
// Their answers are quoted, not spliced into a sentence, so any phrasing reads naturally.
// Lines rotate by date so consecutive mornings don't repeat.
const TPL = {
  open: [
    "I'm starting from where I actually am, not where I think I should be.",
    "Before the day asks anything of me, I check where I really am.",
    "This morning doesn't need me finished. It needs me here.",
    "I don't have to earn this day before I start it.",
  ],
  checkin: [
    (t) => `Last night I wrote: "${t}." That's where today starts.`,
    (t) => `Last night's line was "${t}." I'll take it seriously, and I'll take it lightly.`,
  ],
  carrying: [
    (t) => `What I'm carrying: "${t}." I don't have to put it down today. I only have to admit how heavy it is.`,
    (t) => `I'm still carrying "${t}." Naming it out loud makes it a little lighter to hold.`,
  ],
  story: [
    (t) => `The story I keep repeating: "${t}." Today I hold it a little more loosely and look at what's under it.`,
    (t) => `I notice the old line, "${t}." It's a story, not a law.`,
  ],
  want: [
    (t) => `What I want, when nobody's grading: "${t}." One move today can point that way, even a small one.`,
    (t) => `Underneath the noise, I want "${t}." I'm allowed to want it plainly.`,
  ],
  good_day: [
    (t) => `A good ordinary day, in my own words: "${t}." I can give myself one piece of that before noon.`,
    (t) => `I already know what a good day looks like: "${t}." Today I only need one part of it.`,
  ],
  close: {
    gentle: ["One breath before I start. Then one small true step.", "Slowly is still forward."],
    blunt: ["Enough thinking about it. One real step, now.", "No speech needed. Do the first thing."],
    playful: ["Coffee first. Then one small, slightly brave thing.", "Today gets a rough draft, not a masterpiece."],
    quiet: ["Breathe. Begin.", "Small and true is enough."],
  },
};
const clean = (t) => String(t || "").replace(/\s+/g, " ").trim().replace(/[.!?,;:\s]+$/, "").replace(/^["'“]+|["'”]+$/g, "");

function templateReading(human, checkins, when) {
  const p = human.profile || {};
  const seed = Number(String((when && when.day) || new Date().toISOString().slice(0, 10)).replace(/-/g, "")) || 0;
  const pick = (arr, k = 0) => arr[(seed + k) % arr.length];
  const latest = checkins.length ? clean(checkins[checkins.length - 1].text) : "";
  const s = [latest ? pick(TPL.checkin)(latest) : pick(TPL.open)];
  // up to three of their four answers, rotating which one rests each day
  const keys = ["carrying", "story", "want", "good_day"].filter((k) => clean(p[k]));
  const use = keys.length > 3 ? keys.filter((_, i) => i !== seed % keys.length) : keys;
  use.forEach((k, i) => s.push(pick(TPL[k], i)(clean(p[k]))));
  s.push(pick(TPL.close[p.tone] || TPL.close.gentle));
  return s.join(" ");
}

const SCHEMA = {
  type: "object",
  properties: {
    approach: { type: "string", enum: Object.keys(APPROACHES) },
    subject: { type: "string" },
    preview: { type: "string" },
    reading: { type: "string" },
  },
  required: ["approach", "subject", "preview", "reading"],
  additionalProperties: false,
};

async function aiAllowed() {
  if (!process.env.ANTHROPIC_API_KEY || AI_DAILY_MAX <= 0) return false;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const rows = await db(`human_readings?model=neq.template&created_at=gte.${since}&select=id&limit=${AI_DAILY_MAX}`);
  return (rows || []).length < AI_DAILY_MAX;
}

// opts.asOf (YYYY-MM-DD): write the reading as it would have been that morning (replays).
// opts.recent: earlier readings to avoid repeating, newest first (defaults to their saved readings).
async function writeReading(human, when, opts = {}) {
  const before = opts.asOf ? `&day=lt.${opts.asOf}` : "";
  const [checkins, recent] = await Promise.all([
    db(`human_checkins?human_id=eq.${human.id}${before}&order=day.desc&limit=5&select=day,text`).then((r) => (r || []).reverse()),
    opts.recent || db(`human_readings?human_id=eq.${human.id}&order=day.desc&limit=5&select=day,text,approach`),
  ]);
  const used = (recent || []).slice(0, 4).map((r) => r.approach).filter(Boolean);
  let allowed = Object.keys(APPROACHES).filter((k) => !used.includes(k));
  if (checkins.length < 2) allowed = allowed.filter((k) => k !== "pattern");
  if (!allowed.length) allowed = Object.keys(APPROACHES);
  try {
    if (await aiAllowed()) {
      const soul = compose({
        session_type: "general",
        agent: "the morning voice of one person, speaking to themselves",
        intent: "help this person meet today honestly, from where they actually are",
      }).text;
      client ??= new Anthropic();
      const r = await client.messages.create({
        model: MODEL,
        max_tokens: 3000,
        output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
        system: soul,
        messages: [{ role: "user", content: buildPrompt(human, checkins, (recent || []).slice().reverse(), when, allowed) }],
      });
      if (r.stop_reason !== "refusal") {
        const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
        const o = JSON.parse(text);
        const tidy = (v, n) => String(v || "").replace(/\s*—\s*/g, ", ").trim().slice(0, n);
        const reading = tidy(o.reading, 1600);
        if (reading.split(/\s+/).length >= 60) {
          return {
            text: reading, model: MODEL,
            approach: APPROACHES[o.approach] ? o.approach : null,
            subject: tidy(o.subject, 80) || null,
            preview: tidy(o.preview, 200) || null,
          };
        }
      }
      console.error("humans: model gave no usable reading", r.stop_reason);
    }
  } catch (e) { console.error("humans: model error", e.status || "", e.message); }
  return { text: templateReading(human, checkins, when), model: "template", approach: null, subject: null, preview: null };
}

// Get today's reading, writing (and voicing) it if it doesn't exist yet.
async function ensureReading(human, now = new Date()) {
  const when = local(human.tz, now);
  const have = await db(`human_readings?human_id=eq.${human.id}&day=eq.${when.day}&select=*`);
  if (have && have[0]) return { reading: have[0], when };
  const { text, model, approach, subject, preview } = await writeReading(human, when);
  let audio_path = null;
  if (voice.enabled() && human.voice_status === "ready" && human.voice_id) {
    try {
      const buf = await voice.speak({ voice_id: human.voice_id, text: `${text} ${SIGNATURE}` }, human.voice_provider);
      audio_path = await storagePut(`${human.id}/readings/${when.day}.mp3`, buf, "audio/mpeg");
    } catch (e) { console.error("humans: voice failed", e.message); }
  }
  // on_conflict keeps the first one if two requests race
  const rows = await db(`human_readings?on_conflict=human_id,day`, {
    method: "POST", prefer: "resolution=ignore-duplicates,return=representation",
    body: { human_id: human.id, day: when.day, text, model, audio_path, approach, subject, preview },
  });
  if (rows && rows[0]) return { reading: rows[0], when };
  const again = await db(`human_readings?human_id=eq.${human.id}&day=eq.${when.day}&select=*`);
  return { reading: again[0], when };
}

// ── email (Resend) ──
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function shell(inner) {
  return `<div style="background:#06070a;padding:32px 16px;font-family:Georgia,serif"><div style="max-width:520px;margin:0 auto;background:#0d1110;border:1px solid #2a3a2c;border-radius:20px;padding:32px 28px;color:#e8e2d4;font-size:16px;line-height:1.7">${inner}<p style="margin:28px 0 0;font:11px/1.6 monospace;letter-spacing:.12em;color:#7d8a7a">MANIFESTYOU · FOR HUMANS</p></div></div>`;
}
const button = (href, label) =>
  `<p style="margin:26px 0 0"><a href="${href}" style="display:inline-block;padding:13px 24px;border-radius:999px;border:1px solid #a8d38d;color:#a8d38d;text-decoration:none;font:12px monospace;letter-spacing:.2em;text-transform:uppercase">${label}</a></p>`;

async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY missing");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "ManifestYOU <noreply@send.manifestyou.ai>", reply_to: process.env.HUMANS_REPLY_TO || undefined, to, subject, html }),
  });
  if (!r.ok) throw new Error(`resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

function linkEmail(human, isNew) {
  const href = todayLink(human);
  return shell(
    (isNew
      ? `<p style="margin:0 0 14px">You asked for a morning voice that tells you the truth. Tap below to confirm it's you, and your first reading will be waiting.</p>`
      : `<p style="margin:0 0 14px">Here is your link back in. It replaces any older link.</p>`) +
    button(href, isNew ? "Confirm and read" : "Open today") +
    `<p style="margin:22px 0 0;font-size:13px;color:#8d978a">If you didn't ask for this, ignore it and nothing happens.</p>`
  );
}

const readingSubject = (reading, when) => reading.subject || `Your ${when.weekday} reading`;

function readingEmail(human, reading, when) {
  const first = reading.preview || reading.text.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
  return shell(
    `<p style="margin:0 0 6px;font:11px monospace;letter-spacing:.2em;color:#a8d38d">${esc(when.weekday.toUpperCase())}</p>` +
    `<p style="margin:0">${esc(first)} …</p>` +
    button(todayLink(human), "Breathe, then read") +
    `<p style="margin:22px 0 0;font-size:13px;color:#8d978a">Pause, change the time, or delete everything from the same page.</p>`
  );
}

// A replayed reading, sent in full (the link in normal emails opens today's reading, not this one).
function replayEmail(reading, label) {
  const paras = reading.text.split(/\n+/).filter(Boolean).map((t) => `<p style="margin:0 0 14px">${esc(t)}</p>`).join("");
  return shell(
    `<p style="margin:0 0 6px;font:11px monospace;letter-spacing:.2em;color:#a8d38d">REPLAY · ${esc(label.toUpperCase())}${reading.approach ? " · " + esc(reading.approach.toUpperCase()) : ""}</p>` +
    (reading.preview ? `<p style="margin:0 0 18px;font-style:italic;color:#b9b3a4">${esc(reading.preview)}</p>` : "") +
    paras + `<p style="margin:6px 0 0;color:#a8d38d">${esc(SIGNATURE)}</p>`
  );
}

module.exports = {
  writeReading, replayEmail,
  db, storagePut, storageSign, storageRemovePrefix, tokenFor, byToken, todayLink,
  validTz, local, ensureReading, sendEmail, linkEmail, readingEmail, readingSubject, APPROACHES, buildPrompt, templateReading, SIGNATURE,
};
