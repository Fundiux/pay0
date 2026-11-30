const assert = require("node:assert/strict");
const { test } = require("node:test");
const { runEnrolledConnector } = require("../../tools/whatsapp-qr-connector/enrolledConnector.cjs");
const { readVoiceAudio, speaksToHugo } = require("../../tools/whatsapp-qr-connector/voiceNotes.cjs");
const { planInternalReplies } = require("../../functions/lib/modules/whatsappAutoReply/internalChatPlan.js");
const { classifyMessage } = require("../../functions/lib/modules/whatsappAutoReply/domain.js");

test("only an addressed live note from an authorized Hugo group becomes a text turn", async () => {
  const internal = "123@g.us", clients = "456@g.us", unknown = "789@g.us";
  const callbacks = {}, messages = [];
  let allowed = true, downloads = 0, transcriptions = 0;
  const now = 1800000000000;
  const transport = {
    getBinding: () => ({ id: "test" }), synchronize: async () => ({}),
    operate: async (action, data) => {
      if (action === "HEARTBEAT") return { observedChats: [internal, clients], addressedOnlyChats: [internal], voiceNotesAllowed: allowed };
      if (action === "INBOUND_GROUP") messages.push(...data.messages);
      return {};
    },
  };
  const client = {
    info: { wid: "520000000000@c.us" },
    on: (type, fn) => { callbacks[type] = fn; },
    initialize: async () => {}, getChats: async () => [], destroy: async () => {},
  };
  const make = (id, text, overrides = {}) => ({
    id: { _serialized: id }, from: internal, fromMe: false, timestamp: now / 1000, type: "ptt",
    downloadMedia: async () => {
      downloads++;
      return { mimetype: "audio/ogg; codecs=opus", data: Buffer.from(text).toString("base64") };
    }, ...overrides,
  });
  const running = await runEnrolledConnector({
    transport, client, captureGroups: true, now: () => now,
    resetLocalSession: async () => {}, setTimer: fn => fn, clearTimer: () => {},
    transcribeVoice: async audio => { transcriptions++; return audio.toString(); },
  });
  try {
    await callbacks.ready();
    await running.poll();
    const addressed = make("a", "Oye, Húgo, ¿me ayudas?");
    await Promise.all([callbacks.message_create(addressed), callbacks.message_create(addressed)]);
    await callbacks.message_create(make("b", "Hugo dijo que aquí estaría"));
    await callbacks.message_create(make("c", "¿Cómo va mi factura?", { from: clients, mentionedIds: ["520000000000@c.us"] }));
    await callbacks.message_create(make("d", "Hugo, buen día", { from: unknown }));
    await callbacks.message_create(make("e", "Hugo, buen día", { fromMe: true, to: internal }));
    await callbacks.message_create(make("f", "Hugo, buen día", { timestamp: now / 1000 - 121 }));
    await callbacks.message_create(make("g", "Hugo, buen día", { duration: 61 }));
    allowed = false;
    await running.poll();
    await callbacks.message_create(make("h", "Hugo, buen día"));
    await running.flush();
    assert.equal(messages.length, 2);
    assert.deepEqual(messages.map(row => [row.messageId, row.type, row.body]), [
      ["a", "chat", "Oye, Húgo, ¿me ayudas?"], ["c", "chat", "¿Cómo va mi factura?"],
    ]);
    assert.equal(messages[1].mentionsMe, true);
    assert.equal(downloads, 3);
    assert.equal(transcriptions, 3);
    const replies = planInternalReplies({ nowMs: now, messages: [{ ...messages[0], id: "a", waMessageId: "a" }],
      ignoreHashes: new Set(), repliedIds: new Set(), lastReplyAtByChat: {} });
    assert.equal(replies[0].kind, "INTERNAL_LIMITED");
    assert.equal(classifyMessage("Hugo, buen día"), "GREETING");
  } finally { await running.stop(); }
});

test("voice detection rejects references to Hugo, non-audio, and oversized media", () => {
  assert.ok(speaksToHugo("Buen día, Hugo."));
  assert.ok(speaksToHugo("Hola Hugo, ¿me ayudas?"));
  assert.equal(speaksToHugo("Dile a Hugo que venga"), false);
  assert.equal(readVoiceAudio({ mimetype: "application/pdf", data: "YQ==" }), null);
  assert.equal(readVoiceAudio({ mimetype: "audio/ogg", data: "a".repeat(3 * 1024 * 1024) }), null);
});
