import assert from "node:assert/strict";
import { test } from "node:test";
import { GmailService } from "../dist/gmail-service.js";

const ACCOUNT = "alice@example.com";

function createMockGmail({ sendAs = [], sendAsError } = {}) {
	const sent = [];
	const drafts = [];
	const gmail = {
		users: {
			settings: {
				sendAs: {
					list: async () => {
						if (sendAsError) throw sendAsError;
						return { data: { sendAs } };
					},
				},
			},
			messages: {
				send: async (request) => {
					sent.push(request);
					return { data: { id: "msg-1", threadId: "thread-1" } };
				},
				get: async () => {
					throw new Error("unexpected messages.get call");
				},
			},
			drafts: {
				create: async (request) => {
					drafts.push(request);
					return { data: { id: "draft-1", message: { id: "msg-draft" } } };
				},
			},
		},
	};
	return { gmail, sent, drafts };
}

function createService(gmail, account = ACCOUNT) {
	const service = new GmailService();
	service.gmailClients.set(account, gmail);
	return service;
}

function getFromHeader(request) {
	const encodedRaw = request.requestBody.raw ?? request.requestBody.message?.raw;
	const raw = Buffer.from(encodedRaw, "base64url").toString("utf8");
	const headerLine = raw.split("\r\n").find((line) => line.startsWith("From: "));
	return headerLine?.slice("From: ".length);
}

test("primary address picks up configured display name for send and draft", async () => {
	const { gmail, sent, drafts } = createMockGmail({
		sendAs: [
			{
				sendAsEmail: ACCOUNT,
				displayName: "Alice Example",
				isPrimary: true,
				verificationStatus: "accepted",
			},
		],
	});
	const service = createService(gmail);

	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello");
	await service.createDraft(ACCOUNT, ["bob@example.com"], "Hi", "Hello");

	assert.equal(getFromHeader(sent[0]), "Alice Example <alice@example.com>");
	assert.equal(getFromHeader(drafts[0]), "Alice Example <alice@example.com>");
});

test("verified --from alias sets From header with its display name", async () => {
	const { gmail, sent, drafts } = createMockGmail({
		sendAs: [
			{ sendAsEmail: ACCOUNT, displayName: "Alice Example", isPrimary: true, verificationStatus: "accepted" },
			{ sendAsEmail: "alias@work.com", displayName: "Work Alias", verificationStatus: "accepted" },
		],
	});
	const service = createService(gmail);

	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" });
	await service.createDraft(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" });

	assert.equal(getFromHeader(sent[0]), "Work Alias <alias@work.com>");
	assert.equal(getFromHeader(drafts[0]), "Work Alias <alias@work.com>");
});

test("non-ASCII display name is RFC 2047 encoded", async () => {
	const displayName = "José García";
	const { gmail, sent } = createMockGmail({
		sendAs: [
			{ sendAsEmail: ACCOUNT, displayName: "Alice Example", isPrimary: true },
			{ sendAsEmail: "alias@work.com", displayName, verificationStatus: "accepted" },
		],
	});
	const service = createService(gmail);

	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" });

	const from = getFromHeader(sent[0]);
	const encoded = from.match(/^=\?UTF-8\?B\?([^?]+)\?= <alias@work\.com>$/);
	assert.ok(encoded, `unexpected From header: ${from}`);
	assert.match(from, /^[\x20-\x7E]+$/, "From header must be ASCII");
	assert.equal(Buffer.from(encoded[1], "base64").toString("utf8"), displayName);
});

test("unverified and unknown aliases are rejected with clear errors", async () => {
	const { gmail, sent, drafts } = createMockGmail({
		sendAs: [
			{ sendAsEmail: ACCOUNT, displayName: "Alice Example", isPrimary: true },
			{ sendAsEmail: "pending@work.com", displayName: "Pending Alias", verificationStatus: "pending" },
		],
	});
	const service = createService(gmail);

	await assert.rejects(
		() => service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "pending@work.com" }),
		/Send-as alias 'pending@work\.com' is not verified/
	);
	await assert.rejects(
		() => service.createDraft(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "unknown@work.com" }),
		/Unknown send-as alias 'unknown@work\.com'/,
	);
	assert.equal(sent.length, 0);
	assert.equal(drafts.length, 0);
});

test("sendAs lookup failure falls back to bare address safely", async () => {
	const { gmail, sent, drafts } = createMockGmail({ sendAsError: new Error("lookup failed") });
	const service = createService(gmail);

	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello");
	await service.createDraft(ACCOUNT, ["bob@example.com"], "Hi", "Hello");

	assert.equal(getFromHeader(sent[0]), ACCOUNT);
	assert.equal(getFromHeader(drafts[0]), ACCOUNT);

	await assert.rejects(
		() => service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" }),
		/Unable to verify send-as alias 'alias@work\.com'/,
	);
});

test("missing display name falls back to bare address", async () => {
	const { gmail, sent, drafts } = createMockGmail({
		sendAs: [
			{ sendAsEmail: ACCOUNT, isPrimary: true },
			{ sendAsEmail: "alias@work.com", verificationStatus: "accepted" },
		],
	});
	const service = createService(gmail);

	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello");
	await service.sendMessage(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" });
	await service.createDraft(ACCOUNT, ["bob@example.com"], "Hi", "Hello", { from: "alias@work.com" });

	assert.equal(getFromHeader(sent[0]), ACCOUNT);
	assert.equal(getFromHeader(sent[1]), "alias@work.com");
	assert.equal(getFromHeader(drafts[0]), "alias@work.com");
});
