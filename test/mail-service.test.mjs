import test from "node:test";
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { handler } from "../netlify/functions/mail-service.js";

const token = "local-test";
const body = { to: "test@example.invalid", subject: "Événement", content: "Bonjour à tous" };
const event = {
  httpMethod: "POST",
  headers: { "x-service-token": token },
  body: JSON.stringify(body),
};

// Each test runs in this file's isolated Node test process. No SMTP connection.
Object.assign(process.env, {
  MAIL_SERVICE_TOKEN: token, SMTP_HOST: "smtp.invalid", SMTP_PORT: "465", SMTP_SECURE: "true",
  SMTP_USER: "local", SMTP_PASS: "dummy", SMTP_FROM: "sender@example.invalid",
});

function intercept(t, send = async () => ({ messageId: "local" })) {
  const mockSend = t.mock.fn(send);
  const create = t.mock.method(nodemailer, "createTransport", () => ({ sendMail: mockSend }));
  return { create, mockSend };
}

test("requires POST and a service token before creating a transport", async t => {
  const { create } = intercept(t);
  assert.equal((await handler({ ...event, httpMethod: "GET" })).statusCode, 405);
  assert.equal((await handler({ ...event, headers: {} })).statusCode, 401);
  assert.equal(create.mock.callCount(), 0);
});

test("rejects malformed or incomplete requests", async t => {
  const { create } = intercept(t);
  for (const raw of ["{", "{}", JSON.stringify({ ...body, subject: "" })]) {
    assert.equal((await handler({ ...event, body: raw })).statusCode, 400);
  }
  assert.equal(create.mock.callCount(), 0);
});

test("passes implicit TLS, auth and HTML to the transport", async t => {
  const { create, mockSend } = intercept(t);
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(create.mock.calls[0].arguments[0], {
    host: "smtp.invalid", port: 465, secure: true, auth: { user: "local", pass: "dummy" },
  });
  assert.equal(mockSend.mock.calls[0].arguments[0].html, body.content);
});

test("passes port 587 for STARTTLS negotiation and preserves plain text", async t => {
  const { create, mockSend } = intercept(t);
  process.env.SMTP_PORT = "587";
  process.env.SMTP_SECURE = "false";
  t.after(() => { process.env.SMTP_PORT = "465"; process.env.SMTP_SECURE = "true"; });
  await handler({ ...event, body: JSON.stringify({ ...body, isHtml: false }) });
  assert.equal(create.mock.calls[0].arguments[0].secure, false);
  assert.equal(create.mock.calls[0].arguments[0].port, 587);
  assert.equal(mockSend.mock.calls[0].arguments[0].text, body.content);
});

test("decodes the supplied bytes and skips incomplete attachments", async t => {
  const { mockSend } = intercept(t);
  const attachments = [{ filename: "billet.pdf", contentType: "application/pdf", contentBase64: "AP8B" }, {}];
  await handler({ ...event, body: JSON.stringify({ ...body, attachments }) });
  assert.deepEqual(mockSend.mock.calls[0].arguments[0].attachments, [
    { filename: "billet.pdf", contentType: "application/pdf", content: Buffer.from([0, 255, 1]) },
  ]);
});

test("returns a generic error when the simulated transport fails", async t => {
  intercept(t, async () => { throw new Error("local fixture"); });
  t.mock.method(console, "error", () => {});
  const result = await handler(event);
  assert.equal(result.statusCode, 502);
  assert.doesNotMatch(result.body, /local fixture/);
});

test("builds UTF-8 MIME with a binary attachment in memory", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const result = await transport.sendMail({
    from: "sender@example.invalid", to: body.to, subject: body.subject, text: body.content,
    attachments: [{ filename: "entrée.pdf", content: Buffer.from([0, 255, 1]) }],
  });
  const mime = result.message.toString();
  assert.match(mime, /Subject: =\?utf-8\?/i);
  assert.match(mime, /multipart\/mixed/i);
  assert.match(mime, /application\/pdf/i);
  assert.match(mime, /AP8B/);
});
