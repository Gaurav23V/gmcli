import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OAuth2Client } from "google-auth-library";
import { google } from "googleapis";
import { AccountStorage } from "./account-storage.js";
import { GmailOAuthFlow } from "./gmail-oauth-flow.js";
const ENCODED_WORD_PATTERN = /^=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=$/;
// 42 bytes -> 56 base64 chars -> 68-char encoded-word, leaving room for "Subject: " within 78 chars.
const MAX_ENCODED_WORD_BYTES = 42;
function isValidEncodedWordSequence(value) {
    const tokens = value.split(/(?:\r\n[ \t]+|[ \t]+)/);
    return tokens.length > 0 && tokens.every((token) => ENCODED_WORD_PATTERN.test(token));
}
export function encodeMimeHeaderValue(value) {
    if (isValidEncodedWordSequence(value)) {
        return value;
    }
    if (!/[^\x00-\x7F]/.test(value)) {
        return value;
    }
    const encodedWords = [];
    let chunk = "";
    let chunkBytes = 0;
    for (const char of value) {
        const charBytes = Buffer.byteLength(char, "utf8");
        if (chunkBytes + charBytes > MAX_ENCODED_WORD_BYTES && chunk.length > 0) {
            encodedWords.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
            chunk = "";
            chunkBytes = 0;
        }
        chunk += char;
        chunkBytes += charBytes;
    }
    if (chunk.length > 0) {
        encodedWords.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
    }
    return encodedWords.join("\r\n ");
}
export class GmailService {
    accountStorage = new AccountStorage();
    gmailClients = new Map();
    async addGmailAccount(email, clientId, clientSecret, manual = false) {
        if (this.accountStorage.hasAccount(email)) {
            throw new Error(`Account '${email}' already exists`);
        }
        const oauthFlow = new GmailOAuthFlow(clientId, clientSecret);
        const refreshToken = await oauthFlow.authorize(manual);
        const account = {
            email,
            oauth2: { clientId, clientSecret, refreshToken },
        };
        this.accountStorage.addAccount(account);
    }
    deleteAccount(email) {
        this.gmailClients.delete(email);
        return this.accountStorage.deleteAccount(email);
    }
    listAccounts() {
        return this.accountStorage.getAllAccounts();
    }
    setCredentials(clientId, clientSecret) {
        this.accountStorage.setCredentials(clientId, clientSecret);
    }
    getCredentials() {
        return this.accountStorage.getCredentials();
    }
    getGmailClient(email) {
        if (!this.gmailClients.has(email)) {
            const account = this.accountStorage.getAccount(email);
            if (!account) {
                throw new Error(`Account '${email}' not found`);
            }
            const oauth2Client = new OAuth2Client(account.oauth2.clientId, account.oauth2.clientSecret, "http://localhost");
            oauth2Client.setCredentials({
                refresh_token: account.oauth2.refreshToken,
                access_token: account.oauth2.accessToken,
            });
            const gmail = google.gmail({ version: "v1", auth: oauth2Client });
            this.gmailClients.set(email, gmail);
        }
        return this.gmailClients.get(email);
    }
    async searchThreads(email, query, maxResults = 10, pageToken) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.threads.list({
            userId: "me",
            q: query,
            maxResults,
            pageToken,
        });
        const threads = response.data.threads || [];
        const detailedThreads = [];
        for (const thread of threads) {
            const detail = (await this.getThread(email, thread.id, false));
            detailedThreads.push(detail);
        }
        return {
            threads: detailedThreads.map((thread) => ({
                id: thread.id || "",
                historyId: thread.historyId || "",
                messages: (thread.messages || []).map((msg) => ({
                    id: msg.id || "",
                    threadId: msg.threadId || "",
                    labelIds: msg.labelIds || [],
                    snippet: msg.snippet || "",
                    historyId: msg.historyId || "",
                    internalDate: msg.internalDate || "",
                    from: this.getHeaderValue(msg, "from"),
                    to: this.getHeaderValue(msg, "to"),
                    subject: this.getHeaderValue(msg, "subject"),
                    date: this.getHeaderValue(msg, "date"),
                    hasAttachments: msg.payload?.parts?.some((part) => part.filename && part.filename.length > 0) || false,
                })),
            })),
            nextPageToken: response.data.nextPageToken,
        };
    }
    async getThread(email, threadId, downloadAttachments = false) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.threads.get({
            userId: "me",
            id: threadId,
        });
        const thread = response.data;
        if (!downloadAttachments) {
            return thread;
        }
        const attachmentsToDownload = [];
        for (const message of thread.messages || []) {
            if (message.payload?.parts) {
                for (const part of message.payload.parts) {
                    if (part.body?.attachmentId && part.filename) {
                        attachmentsToDownload.push({
                            messageId: message.id,
                            attachmentId: part.body.attachmentId,
                            filename: part.filename,
                            size: part.body.size || 0,
                            mimeType: part.mimeType || "application/octet-stream",
                        });
                    }
                }
            }
        }
        const downloadResults = await this.downloadAttachments(email, attachmentsToDownload.map((att) => ({
            messageId: att.messageId,
            attachmentId: att.attachmentId,
            filename: att.filename,
        })));
        const downloadedAttachments = [];
        for (let i = 0; i < attachmentsToDownload.length; i++) {
            const attachment = attachmentsToDownload[i];
            const result = downloadResults[i];
            if (result.success && result.path) {
                downloadedAttachments.push({
                    messageId: attachment.messageId,
                    filename: attachment.filename,
                    path: result.path,
                    size: attachment.size,
                    mimeType: attachment.mimeType,
                    cached: result.cached || false,
                });
            }
        }
        return downloadedAttachments;
    }
    async downloadAttachments(email, attachments) {
        const gmail = this.getGmailClient(email);
        const results = [];
        const attachmentDir = path.join(os.homedir(), ".gmcli", "attachments");
        if (!fs.existsSync(attachmentDir)) {
            fs.mkdirSync(attachmentDir, { recursive: true });
        }
        for (const attachment of attachments) {
            try {
                const shortAttachmentId = attachment.attachmentId.substring(0, 8);
                const filename = `${attachment.messageId}_${shortAttachmentId}_${attachment.filename}`;
                const filePath = path.join(attachmentDir, filename);
                if (fs.existsSync(filePath)) {
                    const existingSize = fs.statSync(filePath).size;
                    const attachmentInfo = await gmail.users.messages.attachments.get({
                        userId: "me",
                        messageId: attachment.messageId,
                        id: attachment.attachmentId,
                    });
                    if (existingSize === attachmentInfo.data.size) {
                        results.push({ success: true, filename: attachment.filename, path: filePath, cached: true });
                        continue;
                    }
                }
                const response = await gmail.users.messages.attachments.get({
                    userId: "me",
                    messageId: attachment.messageId,
                    id: attachment.attachmentId,
                });
                const data = Buffer.from(response.data.data, "base64url");
                fs.writeFileSync(filePath, data);
                results.push({ success: true, filename: attachment.filename, path: filePath, cached: false });
            }
            catch (e) {
                results.push({
                    success: false,
                    filename: attachment.filename,
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }
        return results;
    }
    async modifyLabels(email, threadIds, addLabels = [], removeLabels = []) {
        const gmail = this.getGmailClient(email);
        const results = [];
        for (const threadId of threadIds) {
            try {
                if (addLabels.length > 0) {
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: threadId,
                        requestBody: { addLabelIds: addLabels },
                    });
                }
                if (removeLabels.length > 0) {
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: threadId,
                        requestBody: { removeLabelIds: removeLabels },
                    });
                }
                results.push({ threadId, success: true });
            }
            catch (e) {
                results.push({ threadId, success: false, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return results;
    }
    async listDrafts(email) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.drafts.list({ userId: "me" });
        return response.data.drafts || [];
    }
    async listLabels(email) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.labels.list({ userId: "me" });
        return (response.data.labels || []).map((l) => ({
            id: l.id || "",
            name: l.name || "",
            type: l.type || "",
        }));
    }
    async getLabelMap(email) {
        const labels = await this.listLabels(email);
        const idToName = new Map();
        const nameToId = new Map();
        for (const l of labels) {
            idToName.set(l.id, l.name);
            nameToId.set(l.name.toLowerCase(), l.id);
        }
        return { idToName, nameToId };
    }
    resolveLabelIds(labels, nameToId) {
        return labels.map((l) => nameToId.get(l.toLowerCase()) || l);
    }
    async resolveReplyTarget(gmail, replyTo) {
        let targetMessage;
        let threadId;
        try {
            const msg = await gmail.users.messages.get({
                userId: "me",
                id: replyTo,
                format: "metadata",
                metadataHeaders: ["Message-ID", "References"],
            });
            targetMessage = msg.data;
            threadId = msg.data.threadId || undefined;
        }
        catch {
            try {
                const thread = await gmail.users.threads.get({
                    userId: "me",
                    id: replyTo,
                    format: "metadata",
                    metadataHeaders: ["Message-ID", "References"],
                });
                const messages = thread.data.messages || [];
                if (messages.length === 0) {
                    throw new Error("Thread has no messages");
                }
                targetMessage = messages.reduce((latest, message) => {
                    const latestDate = Number(latest.internalDate || 0);
                    const messageDate = Number(message.internalDate || 0);
                    return messageDate >= latestDate ? message : latest;
                });
                threadId = targetMessage.threadId || thread.data.id || undefined;
            }
            catch (e) {
                throw new Error(`Could not resolve --reply-to '${replyTo}' as a message ID or thread ID` +
                    (e instanceof Error && e.message ? `: ${e.message}` : ""));
            }
        }
        const headers = targetMessage?.payload?.headers || [];
        const messageId = headers.find((h) => h.name === "Message-ID")?.value;
        const existingRefs = headers.find((h) => h.name === "References")?.value;
        return {
            inReplyTo: messageId || undefined,
            references: messageId ? (existingRefs ? `${existingRefs} ${messageId}` : messageId) : undefined,
            threadId,
        };
    }
    async getSendAsList(gmail) {
        try {
            const response = await gmail.users.settings.sendAs.list({ userId: "me" });
            return response?.data?.sendAs || [];
        }
        catch {
            return null;
        }
    }
    formatFromHeader(address, displayName) {
        const name = displayName?.trim();
        if (!name)
            return address;
        const formattedName = /[^\x20-\x7E]/.test(name)
            ? `=?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?=`
            : /^[A-Za-z0-9 _.'-]+$/.test(name)
                ? name
                : `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
        return `${formattedName} <${address}>`;
    }
    async resolveFromHeader(email, gmail, from) {
        const aliases = await this.getSendAsList(gmail);
        if (from) {
            const requestedAlias = from.trim();
            if (aliases === null) {
                throw new Error(`Unable to verify send-as alias '${requestedAlias}' for account '${email}'`);
            }
            const normalizedRequested = requestedAlias.toLowerCase();
            const alias = aliases.find((entry) => (entry.sendAsEmail || "").trim().toLowerCase() === normalizedRequested);
            if (!alias) {
                throw new Error(`Unknown send-as alias '${requestedAlias}' for account '${email}'`);
            }
            if (alias.verificationStatus && alias.verificationStatus !== "accepted") {
                throw new Error(`Send-as alias '${requestedAlias}' is not verified for account '${email}' (status: ${alias.verificationStatus})`);
            }
            return this.formatFromHeader(alias.sendAsEmail || requestedAlias, alias.displayName);
        }
        if (aliases !== null) {
            const normalizedEmail = email.trim().toLowerCase();
            const primary = aliases.find((entry) => (entry.sendAsEmail || "").trim().toLowerCase() === normalizedEmail) ||
                aliases.find((entry) => entry.isPrimary) ||
                aliases.find((entry) => entry.isDefault);
            if (primary) {
                return this.formatFromHeader(primary.sendAsEmail || email, primary.displayName);
            }
        }
        return email;
    }
    async createDraft(email, to, subject, body, options = {}) {
        const gmail = this.getGmailClient(email);
        const fromHeader = await this.resolveFromHeader(email, gmail, options.from);
        let inReplyTo;
        let references;
        let threadId = options.threadId;
        // If replying to a specific message or thread, resolve its headers
        if (options.replyToMessageId) {
            const resolved = await this.resolveReplyTarget(gmail, options.replyToMessageId);
            inReplyTo = resolved.inReplyTo;
            references = resolved.references;
            threadId = threadId || resolved.threadId;
        }
        const hasAttachments = options.attachments && options.attachments.length > 0;
        const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const headers = [
            `From: ${fromHeader}`,
            `To: ${to.join(", ")}`,
            options.cc?.length ? `Cc: ${options.cc.join(", ")}` : "",
            options.bcc?.length ? `Bcc: ${options.bcc.join(", ")}` : "",
            `Subject: ${encodeMimeHeaderValue(subject)}`,
            inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
            references ? `References: ${references}` : "",
            "MIME-Version: 1.0",
            hasAttachments
                ? `Content-Type: multipart/mixed; boundary="${boundary}"`
                : "Content-Type: text/plain; charset=UTF-8",
        ].filter(Boolean);
        let emailContent;
        if (hasAttachments) {
            const parts = [];
            // Text body part
            parts.push(`--${boundary}\r\n` + "Content-Type: text/plain; charset=UTF-8\r\n\r\n" + body);
            // Attachment parts
            for (const filePath of options.attachments) {
                const filename = path.basename(filePath);
                const fileContent = fs.readFileSync(filePath);
                const base64Content = fileContent.toString("base64");
                const mimeType = this.getMimeType(filename);
                parts.push(`--${boundary}\r\n` +
                    `Content-Type: ${mimeType}\r\n` +
                    "Content-Transfer-Encoding: base64\r\n" +
                    `Content-Disposition: attachment; filename="${filename}"\r\n\r\n` +
                    base64Content);
            }
            emailContent = headers.join("\r\n") + "\r\n\r\n" + parts.join("\r\n") + `\r\n--${boundary}--`;
        }
        else {
            emailContent = headers.join("\r\n") + "\r\n\r\n" + body;
        }
        const encodedEmail = Buffer.from(emailContent).toString("base64url");
        const response = await gmail.users.drafts.create({
            userId: "me",
            requestBody: {
                message: { raw: encodedEmail, threadId },
            },
        });
        return response.data;
    }
    getMimeType(filename) {
        const ext = path.extname(filename).toLowerCase();
        const mimeTypes = {
            ".pdf": "application/pdf",
            ".doc": "application/msword",
            ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xls": "application/vnd.ms-excel",
            ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".gif": "image/gif",
            ".txt": "text/plain",
            ".html": "text/html",
            ".zip": "application/zip",
            ".json": "application/json",
        };
        return mimeTypes[ext] || "application/octet-stream";
    }
    async updateDraft(email, draftId, body) {
        const gmail = this.getGmailClient(email);
        const draft = await this.getDraft(email, draftId);
        const message = draft.message;
        if (!message)
            throw new Error("Draft message not found");
        const existingRaw = message.raw ? Buffer.from(message.raw, "base64url").toString() : "";
        const headerEnd = existingRaw.indexOf("\n\n");
        const headers = headerEnd > 0 ? existingRaw.substring(0, headerEnd) : "";
        const updatedEmail = `${headers}\n\n${body}`;
        const encodedEmail = Buffer.from(updatedEmail).toString("base64url");
        const response = await gmail.users.drafts.update({
            userId: "me",
            id: draftId,
            requestBody: {
                message: { raw: encodedEmail, threadId: message.threadId },
            },
        });
        return response.data;
    }
    async getDraft(email, draftId) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.drafts.get({ userId: "me", id: draftId });
        return response.data;
    }
    async deleteDraft(email, draftId) {
        const gmail = this.getGmailClient(email);
        await gmail.users.drafts.delete({ userId: "me", id: draftId });
    }
    async sendDraft(email, draftId) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.drafts.send({
            userId: "me",
            requestBody: { id: draftId },
        });
        return response.data;
    }
    async sendMessage(email, to, subject, body, options = {}) {
        const gmail = this.getGmailClient(email);
        const fromHeader = await this.resolveFromHeader(email, gmail, options.from);
        let inReplyTo;
        let references;
        let threadId;
        // If replying to a specific message or thread, resolve its headers
        if (options.replyToMessageId) {
            const resolved = await this.resolveReplyTarget(gmail, options.replyToMessageId);
            inReplyTo = resolved.inReplyTo;
            references = resolved.references;
            threadId = resolved.threadId;
        }
        const hasAttachments = options.attachments && options.attachments.length > 0;
        const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const headers = [
            `From: ${fromHeader}`,
            `To: ${to.join(", ")}`,
            options.cc?.length ? `Cc: ${options.cc.join(", ")}` : "",
            options.bcc?.length ? `Bcc: ${options.bcc.join(", ")}` : "",
            `Subject: ${encodeMimeHeaderValue(subject)}`,
            inReplyTo ? `In-Reply-To: ${inReplyTo}` : "",
            references ? `References: ${references}` : "",
            "MIME-Version: 1.0",
            hasAttachments
                ? `Content-Type: multipart/mixed; boundary="${boundary}"`
                : "Content-Type: text/plain; charset=UTF-8",
        ].filter(Boolean);
        let emailContent;
        if (hasAttachments) {
            const parts = [];
            // Text body part
            parts.push(`--${boundary}\r\n` + "Content-Type: text/plain; charset=UTF-8\r\n\r\n" + body);
            // Attachment parts
            for (const filePath of options.attachments) {
                const filename = path.basename(filePath);
                const fileContent = fs.readFileSync(filePath);
                const base64Content = fileContent.toString("base64");
                const mimeType = this.getMimeType(filename);
                parts.push(`--${boundary}\r\n` +
                    `Content-Type: ${mimeType}\r\n` +
                    "Content-Transfer-Encoding: base64\r\n" +
                    `Content-Disposition: attachment; filename="${filename}"\r\n\r\n` +
                    base64Content);
            }
            emailContent = headers.join("\r\n") + "\r\n\r\n" + parts.join("\r\n") + `\r\n--${boundary}--`;
        }
        else {
            emailContent = headers.join("\r\n") + "\r\n\r\n" + body;
        }
        const encodedEmail = Buffer.from(emailContent).toString("base64url");
        const response = await gmail.users.messages.send({
            userId: "me",
            requestBody: { raw: encodedEmail, threadId },
        });
        return response.data;
    }
    async downloadMessageAttachments(email, messageId) {
        const gmail = this.getGmailClient(email);
        const response = await gmail.users.messages.get({ userId: "me", id: messageId });
        const message = response.data;
        const attachmentsToDownload = [];
        const collectAttachments = (payload) => {
            if (payload?.parts) {
                for (const part of payload.parts) {
                    if (part.body?.attachmentId && part.filename) {
                        attachmentsToDownload.push({
                            messageId,
                            attachmentId: part.body.attachmentId,
                            filename: part.filename,
                            size: part.body.size || 0,
                            mimeType: part.mimeType || "application/octet-stream",
                        });
                    }
                    collectAttachments(part);
                }
            }
        };
        collectAttachments(message.payload);
        const downloadResults = await this.downloadAttachments(email, attachmentsToDownload.map((att) => ({
            messageId: att.messageId,
            attachmentId: att.attachmentId,
            filename: att.filename,
        })));
        const downloadedAttachments = [];
        for (let i = 0; i < attachmentsToDownload.length; i++) {
            const attachment = attachmentsToDownload[i];
            const result = downloadResults[i];
            if (result.success && result.path) {
                downloadedAttachments.push({
                    messageId: attachment.messageId,
                    filename: attachment.filename,
                    path: result.path,
                    size: attachment.size,
                    mimeType: attachment.mimeType,
                    cached: result.cached || false,
                });
            }
        }
        return downloadedAttachments;
    }
    getHeaderValue(message, headerName) {
        const header = message.payload?.headers?.find((h) => h.name?.toLowerCase() === headerName.toLowerCase());
        return header?.value || undefined;
    }
}
//# sourceMappingURL=gmail-service.js.map