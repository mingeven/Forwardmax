export const phase02ZoneId = "1".repeat(32);
export const phase02Domain = "cc.fixture.example";
export const phase02Token = "dummy_phase02_isolated_token_only";
export const phase02SmtpDomain = "mail.fixture.example";

// Called in the isolated IPv4 DNS container. No test hooks are exposed by the panel.
export function cloudflareFixture(address, proxy, zoneId, token) {
  const https = require("node:https");
  const tls = require("node:tls");
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const records = new Map();
  const zonePath = "/client/v4/zones/" + zoneId;
  const recordsPath = zonePath + "/dns_records";
  const credentials = { cert: fs.readFileSync("/fixture/services.crt"), key: fs.readFileSync("/fixture/services.key") };
  const taken = { id: "a".repeat(32), name: "taken.cc.fixture.example", type: "A", content: proxy, proxied: false, comment: "external-owner" };
  records.set(taken.id, taken);
  const mail = { messages: 0, renewal: 0, traffic: 0, tests: 0 };
  https.createServer(credentials, async (req, res) => {
    const url = new URL(req.url, "https://api.cloudflare.com");
    const write = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const ok = result => write(200, { success: true, result, result_info: { total_pages: 1 } });
    if (url.pathname === "/fixture/mail-count") return ok(mail);
    if (req.headers.authorization !== "Bearer " + token) return write(403, { success: false });
    if (url.pathname === zonePath && req.method === "GET") return ok({ id: zoneId, name: "fixture.example", status: "active" });
    if (url.pathname === recordsPath && req.method === "GET") {
      const name = url.searchParams.get("name.exact");
      return ok([...records.values()].filter(record => !name || record.name === name));
    }
    if (url.pathname === recordsPath && req.method === "POST") {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      if (body.type !== "A" || body.proxied !== false || body.content !== proxy || !body.name.endsWith(".cc.fixture.example") ||
        !/^forwardmax-(https-proxy|hysteria):[a-f0-9]{32}$/.test(body.comment) || [...records.values()].some(r => r.name === body.name)) {
        return write(400, { success: false });
      }
      const newRecord = { id: crypto.randomBytes(16).toString("hex"), ...body };
      records.set(newRecord.id, newRecord);
      return ok(newRecord);
    }
    if (url.pathname.startsWith(recordsPath + "/") && req.method === "DELETE") {
      const id = url.pathname.slice(recordsPath.length + 1);
      if (!records.has(id)) return write(404, { success: false, errors: [{ code: 81044 }] });
      if (id === taken.id) return write(409, { success: false });
      records.delete(id);
      return ok({ id });
    }
    return write(405, { success: false });
  }).listen(443, address);
  tls.createServer(credentials, socket => {
    let pending = "", message = "", inData = false;
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    socket.write("220 mail.fixture.example ESMTP\r\n");
    socket.on("data", text => {
      pending += text;
      for (let i; (i = pending.indexOf("\r\n")) >= 0;) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            mail.messages++;
            const subjectLine = message.replace(/\n[ \t]+/g, " ").split("\n").find(item => item.startsWith("Subject:")) ?? "";
            const subject = subjectLine.replace(/\?=\s+(?==\?UTF-8\?)/gi, "?=").replace(/=\?UTF-8\?([BQ])\?([^?]+)\?=/gi, (_, encoding, word) => {
              if (encoding.toUpperCase() === "B") return Buffer.from(word, "base64").toString("utf8");
              const bytes = word.replaceAll("_", " ").replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
              return Buffer.from(bytes, "latin1").toString("utf8");
            });
            if (subject.includes("服务器即将到期")) mail.renewal++;
            else if (subject.includes("服务器剩余流量不足")) mail.traffic++;
            else mail.tests++;
            message = "";
            socket.write("250 queued\r\n");
          } else message += line + "\n";
        } else if (/^(EHLO|HELO) /i.test(line)) socket.write("250 mail.fixture.example\r\n");
        else if (/^(MAIL FROM|RCPT TO):/i.test(line)) socket.write("250 OK\r\n");
        else if (line === "DATA") { inData = true; socket.write("354 End with dot\r\n"); }
        else if (line === "QUIT") socket.end("221 Bye\r\n");
        else socket.write("502 Unsupported\r\n");
      }
    });
  }).listen(2465, address);
  return records;
}
