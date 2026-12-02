// Replays a person's past mornings through the current reading engine, one email per queued row in
// human_replays, as each row comes due. Rows are added by hand (SQL). Their saved readings are not touched.
const H = require("../lib/humans");

exports.handler = async () => {
  const now = new Date().toISOString();
  const due = (await H.db(`human_replays?sent_at=is.null&claimed_at=is.null&send_after=lte.${now}&order=send_after.asc&limit=2&select=*`)) || [];
  const tally = { due: due.length, sent: 0, failed: 0 };
  for (const row of due) {
    // claim it first so an overlapping run can't send it twice
    const got = await H.db(`human_replays?id=eq.${row.id}&claimed_at=is.null`, { method: "PATCH", prefer: "return=representation", body: { claimed_at: new Date().toISOString() } });
    if (!got || !got.length) continue;
    try {
      const h = (await H.db(`humans?id=eq.${row.human_id}&select=*`))[0];
      const done = (await H.db(`human_replays?human_id=eq.${row.human_id}&sent_at=not.is.null&order=day.desc&limit=5&select=day,text,approach`)) || [];
      const d = new Date(row.day + "T12:00:00Z");
      const weekday = d.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
      const label = d.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
      const r = await H.writeReading(h, { day: row.day, weekday }, { asOf: row.day, recent: done });
      const subject = `Replay · ${label} · ${r.subject || "your reading"}`;
      await H.sendEmail(h.email, subject, H.replayEmail(r, label));
      await H.db(`human_replays?id=eq.${row.id}`, { method: "PATCH", body: { sent_at: new Date().toISOString(), text: r.text, approach: r.approach, subject, model: r.model } });
      tally.sent++;
    } catch (e) {
      tally.failed++; console.error("replay:", e.message);
      await H.db(`human_replays?id=eq.${row.id}`, { method: "PATCH", body: { claimed_at: null } }).catch(() => {}); // retry next run
    }
  }
  console.log("humans-replay", JSON.stringify(tally));
  return { statusCode: 200, body: JSON.stringify(tally) };
};
