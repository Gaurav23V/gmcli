import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GmailService } from "../dist/gmail-service.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createFakeGmail(sentMessageId) {
	const calls = [];
	const gmail = {
		users: {
			drafts: {
				send: async (params) => {
					calls.push(params);
					return { data: { id: sentMessageId, threadId: "thread-1" } };
				},
			},
		},
	};
	return { gmail, calls };
}

test("sendDraft returns the sent Message from Gmail's drafts.send response", async () => {
	const { gmail, calls } = createFakeGmail("sent-message-123");
	const service = new GmailService();
	service.getGmailClient = () => gmail;

	const message = await service.sendDraft("user@example.com", "draft-123");

	assert.deepEqual(message, { id: "sent-message-123", threadId: "thread-1" });
	assert.equal(message.id, "sent-message-123");
	assert.deepEqual(calls, [{ userId: "me", requestBody: { id: "draft-123" } }]);
});

test("CLI drafts send prints the sent message id without throwing", () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmcli-drafts-send-"));
	const preloadPath = path.join(tempDir, "fake-gmail.mjs");
	fs.writeFileSync(
		preloadPath,
		`import { GmailService } from ${JSON.stringify(path.join(rootDir, "dist/gmail-service.js"))};
GmailService.prototype.getGmailClient = () => ({
	users: {
		drafts: {
			send: async () => ({ data: { id: "sent-message-123", threadId: "thread-1" } }),
		},
	},
});
`,
	);

	const result = spawnSync(
		process.execPath,
		["--import", preloadPath, path.join(rootDir, "dist/cli.js"), "user@example.com", "drafts", "send", "draft-123"],
		{
			encoding: "utf8",
			env: { ...process.env, HOME: tempDir },
		},
	);

	try {
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		assert.equal(result.stderr, "");
		assert.equal(result.stdout, "Sent: sent-message-123\n");
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});
