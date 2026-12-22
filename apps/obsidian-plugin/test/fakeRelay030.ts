import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { cleanups, sha256Text030, type Relay } from "./mixedVersionWorld.js";

/**
 * A 0.3.0 relay with one room, over real HTTP and WebSocket: every answer has the fields of 07a8b00 and no
 * others, and `ifVersion` is ignored. A raw PUT works, because 0.3.0 had that route; only the plugin's
 * negotiation keeps this build from using it.
 */
export async function startRelay030(): Promise<Relay> {
  type Stored = { version: number; bytes: Buffer; sha256: string };
  type Member = { id: string; name: string };
  const roomId = "room_030";
  const files = new Map<string, Stored>();
  const members = new Map<string, Member>();
  const sockets = new Map<WebSocket, Member>();
  const encodingOf = (path: string) => (path.endsWith(".md") ? "utf8" : "base64");
  const listed = () => [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([relativePath, { version, sha256 }]) => ({ relativePath, version, sha256, deleted: false }));
  const error = (status: number, code: string, details?: object) => ({ status, body: { error: { code, message: code, ...(details ? { details } : {}) } } });

  const write = (member: Member, relativePath: string, baseVersion: number, content: string) => {
    const current = files.get(relativePath);
    if (baseVersion === 0 && current) return error(409, "FILE_EXISTS", { serverVersion: current.version });
    if (current && current.version !== baseVersion) {
      return error(409, "VERSION_CONFLICT", { serverVersion: current.version, serverSha256: current.sha256, serverContent: current.bytes.toString(encodingOf(relativePath)) });
    }
    const stored = { version: baseVersion + 1, bytes: Buffer.from(content, encodingOf(relativePath)), sha256: sha256Text030(content) };
    files.set(relativePath, stored);
    for (const [socket, recipient] of sockets) {
      if (recipient.id === member.id) continue;
      socket.send(JSON.stringify({
        type: "remote_file_change", roomId, relativePath, version: stored.version, sha256: stored.sha256, content,
        contentEncoding: encodingOf(relativePath), updatedBy: { userId: member.id, displayName: member.name }, updatedAt: new Date().toISOString()
      }));
    }
    return { status: 200, body: { ok: true, relativePath, version: stored.version, sha256: stored.sha256 } };
  };

  const answer = (request: IncomingMessage, url: URL, body: Buffer): { status: number; body: object | Buffer; headers?: Record<string, string> } => {
    if (url.pathname === "/health") return { status: 200, body: { ok: true, name: "vault-rooms", version: "0.2.8" } };
    const member = members.get(request.headers.authorization?.replace("Bearer ", "") ?? "");
    if (!member) return error(401, "UNAUTHORIZED");
    if (url.pathname === "/api/rooms") {
      return { status: 200, body: { rooms: [{ id: roomId, name: "Room", type: "folder", sourcePath: "Room", mountName: "Room", ownerUserId: "usr_owner",
        conflictPolicy: "keep_both", permissions: ["file:read", "file:create", "file:write", "file:delete", "sync:push"], capabilities: [], crdtEnabled: false, storedBytes: 0 }] } };
    }
    const path = url.searchParams.get("path") ?? "";
    const file = files.get(path);
    const route = `${request.method} ${url.pathname.replace(`/api/rooms/${roomId}`, "")}`;
    switch (route) {
      case "GET /files":
        return { status: 200, body: { files: listed().map(({ relativePath, version, sha256, deleted }) => ({ relativePath, kind: "file", version, sha256, deleted })) } };
      case "GET /files/content":
        if (!file) return error(404, "NOT_FOUND");
        return { status: 200, body: { relativePath: path, version: file.version, sha256: file.sha256, content: file.bytes.toString(encodingOf(path)), contentEncoding: encodingOf(path) } };
      case "PUT /files/content": {
        const input = JSON.parse(body.toString()) as { relativePath: string; baseVersion: number; content: string };
        return write(member, input.relativePath, input.baseVersion, input.content);
      }
      case "GET /files/raw":
        if (!file) return error(404, "NOT_FOUND");
        return { status: 200, body: file.bytes, headers: { "x-vault-rooms-version": String(file.version), "x-vault-rooms-sha256": file.sha256 } };
      case "PUT /files/raw":
        return write(member, path, Number(url.searchParams.get("baseVersion")), body.toString(encodingOf(path)));
      default:
        return error(404, "NOT_FOUND");
    }
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { status, body, headers } = answer(request, new URL(request.url!, "http://relay"), Buffer.concat(chunks));
      const binary = Buffer.isBuffer(body);
      response.writeHead(status, { "content-type": binary ? "application/octet-stream" : "application/json", ...headers });
      response.end(binary ? body : JSON.stringify(body));
    });
  });
  const webSockets = new WebSocketServer({ server, path: "/sync" });
  webSockets.on("connection", (socket) => {
    let member: Member;
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type: string; requestId: string; token: string };
      if (message.type === "hello") {
        member = members.get(message.token)!;
        const { id } = member;
        socket.send(JSON.stringify({ type: "hello_ok", requestId: message.requestId, userId: id, deviceId: id,
          capabilities: { crdtOperationReceipts: true, portablePaths: true, guardedJournalDeletes: true, guardedMarkdownDeletes: true } }));
      } else if (message.type === "subscribe_room") {
        sockets.set(socket, member);
        socket.send(JSON.stringify({ type: "room_snapshot", requestId: message.requestId, roomId, files: listed() }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(async () => {
    for (const socket of webSockets.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    roomId,
    join: async (name) => {
      const member = { id: `id_${members.size + 1}`, name };
      const deviceToken = `token_${member.id}`;
      members.set(deviceToken, member);
      return { user: { id: member.id, displayName: name }, device: { id: member.id, displayName: `${name} laptop` }, deviceToken, isServerOwner: false };
    }
  };
}
